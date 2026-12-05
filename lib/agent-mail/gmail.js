'use strict';
// A small Gmail REST client for one agent's mailbox: search, read, thread, save an attachment, create a draft.
// The access token is refreshed 60 s early; a refusal of the refresh (or a 401 that a refresh does not cure) marks the mailbox
// needs_signin. Nothing here logs a token, a secret or the text of a mail.
const fs = require('fs');
const path = require('path');
const compose = require('./compose');

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_TOKEN = 'https://oauth2.googleapis.com/token';
const DEFAULT_BASE = 'https://gmail.googleapis.com/gmail/v1';

class MailError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const NEEDS_SIGNIN = 'This mailbox needs to be signed in again. Ask the owner to press "Sign in again" under Settings, Mail for agents.';

function b64urlDecode(s) { return Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
function b64urlEncode(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

/** A file name that cannot leave its folder: no path, no control characters, no leading dot, a bounded length. */
function safeFileName(name) {
  let s = String(name === undefined || name === null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.split(/[\\/]/).pop();                       // the last piece of any path
  s = s.replace(/[<>:"|?*\u0000]/g, '_').replace(/^\.+/, '').replace(/\s+/g, ' ').trim();
  if (s.length > 120) { const ext = path.extname(s).slice(0, 16); s = s.slice(0, 120 - ext.length) + ext; }
  return s && s !== '.' && s !== '..' ? s : 'attachment';
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A Gmail message resource (format=full) -> { id, threadId, headers, text, attachments }. */
function parseMessage(m) {
  const headers = {};
  for (const h of (m.payload && m.payload.headers) || []) { const k = String(h.name || '').toLowerCase(); if (k && !(k in headers)) headers[k] = String(h.value || ''); }
  let plain = ''; let html = '';
  const attachments = [];
  (function walk(part) {
    if (!part) return;
    const mt = String(part.mimeType || '').toLowerCase();
    if (part.filename && part.body && part.body.attachmentId) attachments.push({ attachmentId: part.body.attachmentId, filename: String(part.filename), mimeType: mt, size: Number(part.body.size) || 0 });
    else if (part.body && part.body.data && !part.filename) {
      if (mt === 'text/plain') plain += b64urlDecode(part.body.data).toString('utf8');
      else if (mt === 'text/html') html += b64urlDecode(part.body.data).toString('utf8');
    }
    for (const c of part.parts || []) walk(c);
  })(m.payload);
  return {
    id: m.id, threadId: m.threadId,
    labelIds: Array.isArray(m.labelIds) ? m.labelIds.map(String) : [],
    internalDate: Number(m.internalDate) || 0,
    rawHeaders: (((m.payload && m.payload.headers) || [])).map((h) => ({ name: String(h.name || ''), value: String(h.value || '') })),   // the full list, in order (the watcher reads Authentication-Results from it)
    headers: { from: headers.from || '', to: headers.to || '', cc: headers.cc || '', subject: headers.subject || '', date: headers.date || '', messageId: headers['message-id'] || '', inReplyTo: headers['in-reply-to'] || '', references: headers.references || '' },
    text: plain.trim() || stripHtml(html),
    attachments,
  };
}

function createGmail({
  store,
  baseUrl = () => process.env.AGENT_MAIL_GMAIL_BASE || DEFAULT_BASE,
  tokenUrl = () => process.env.AGENT_MAIL_GOOGLE_TOKEN || DEFAULT_TOKEN,
  // The agent's own Files folder, resolved as the hand-off files are (lib/files rootForAgent); null when it has none.
  filesFolderFor = (agent) => {
    try {
      const rec = (require('../agents').getAgentsSync() || []).find((a) => a && a.name === agent);
      if (!rec) return null;
      const memberOwned = !!rec.owner && !require('../auth').getAuth().admins().some((u) => String(u.id) === String(rec.owner));
      return require('../files').getFiles().rootForAgent(rec, { memberOwned }) || null;
    } catch { return null; }
  },
  ownerName = () => { try { const o = require('../auth').getAuth().ownerUser(); return (o && (o.name || o.login)) || 'the owner'; } catch { return 'the owner'; } },
  agentDisplay = (agent) => { try { const a = require('../agents').getAgentsSync().find((x) => x.name === agent); return (a && (a.display || a.name)) || agent; } catch { return agent; } },
  fetchImpl = (...a) => fetch(...a),
  now = Date.now,
} = {}) {
  const val = (v) => (typeof v === 'function' ? v() : v);

  async function refresh(agent, tok) {
    const client = store.clientSecretValue();
    if (!client || !tok.refresh_token) { store.markNeedsSignin(agent); throw new MailError('needs_signin', NEEDS_SIGNIN); }
    let r; let json = null;
    try {
      r = await fetchImpl(val(tokenUrl), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, refresh_token: tok.refresh_token, grant_type: 'refresh_token' }).toString() });
      try { json = await r.json(); } catch { json = null; }
    } catch { throw new MailError('network', 'Could not reach Google just now. Try again in a moment.'); }
    if (r.status === 400 || r.status === 401 || r.status === 403) { store.markNeedsSignin(agent); throw new MailError('needs_signin', NEEDS_SIGNIN); }
    if (r.status !== 200 || !json || !json.access_token) throw new MailError('google', 'Google could not refresh the sign-in just now. Try again in a moment.');
    const next = { ...tok, access_token: json.access_token, refresh_token: json.refresh_token || tok.refresh_token, expiry_date: now() + (Number(json.expires_in) || 3600) * 1000, scope: json.scope || tok.scope };
    store.writeToken(agent, next);
    return next;
  }

  /** A valid access token for the agent's mailbox (refreshed 60 s early). Throws MailError 'needs_signin' when Google refuses. */
  async function getAccessToken(agent, { force = false } = {}) {
    if (store.statusOf(agent) === 'needs_signin') throw new MailError('needs_signin', NEEDS_SIGNIN);
    const tok = store.readToken(agent);
    if (!tok) throw new MailError('no_mailbox', 'This agent has no mailbox connected.');
    if (!force && tok.access_token && tok.expiry_date && now() < tok.expiry_date - 60000) return tok.access_token;
    return (await refresh(agent, tok)).access_token;
  }

  async function api(agent, method, pathAndQuery, body) {
    const call = async (token) => {
      let r;
      try { r = await fetchImpl(`${val(baseUrl)}${pathAndQuery}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
      catch { throw new MailError('network', 'Could not reach Gmail just now. Try again in a moment.'); }
      let json = null;
      try { json = await r.json(); } catch { json = null; }
      return { status: r.status, json };
    };
    let r = await call(await getAccessToken(agent));
    if (r.status === 401) r = await call(await getAccessToken(agent, { force: true }));
    if (r.status === 401) { store.markNeedsSignin(agent); throw new MailError('needs_signin', NEEDS_SIGNIN); }
    if (r.status === 404) throw new MailError('not_found', 'Gmail has no such message, thread or attachment.');
    if (r.status < 200 || r.status >= 300) throw new MailError('gmail', `Gmail answered with an error (${r.status}).`);
    return r.json || {};
  }

  const enc = encodeURIComponent;

  async function search(agent, q, max = 10) {
    const n = Math.max(1, Math.min(25, Math.floor(Number(max)) || 10));
    const list = await api(agent, 'GET', `/users/me/messages?q=${enc(String(q || ''))}&maxResults=${n}`);
    const out = [];
    for (const m of (list.messages || []).slice(0, n)) {
      const g = await api(agent, 'GET', `/users/me/messages/${enc(m.id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
      const h = {};
      for (const x of (g.payload && g.payload.headers) || []) h[String(x.name).toLowerCase()] = String(x.value || '');
      out.push({ id: g.id || m.id, threadId: g.threadId || m.threadId, from: h.from || '', subject: h.subject || '', date: h.date || '', snippet: String(g.snippet || '') });
    }
    return out;
  }

  /** The ids (newest first, as Gmail lists them) of up to max messages matching q: [{ id, threadId }]. One call, no message is read. */
  async function listIds(agent, q, max = 25) {
    const n = Math.max(1, Math.min(25, Math.floor(Number(max)) || 25));
    const list = await api(agent, 'GET', `/users/me/messages?q=${enc(String(q || ''))}&maxResults=${n}`);
    return (list.messages || []).slice(0, n).filter((m) => m && m.id).map((m) => ({ id: String(m.id), threadId: m.threadId }));
  }
  /** Add and remove labels on one message (e.g. add ['INBOX'], remove ['SPAM']). */
  async function modifyLabels(agent, id, add = [], remove = []) {
    await api(agent, 'POST', `/users/me/messages/${enc(String(id))}/modify`, { addLabelIds: add.map(String), removeLabelIds: remove.map(String) });
  }

  async function getMessage(agent, id) { return parseMessage(await api(agent, 'GET', `/users/me/messages/${enc(String(id))}?format=full`)); }
  async function getThread(agent, id) {
    const t = await api(agent, 'GET', `/users/me/threads/${enc(String(id))}?format=full`);
    return { id: t.id || id, messages: (t.messages || []).map(parseMessage) };
  }

  /** Save one attachment into the agent's own Files folder (subfolder mail-attachments). Returns the path written. */
  async function saveAttachment(agent, msgId, attId, filename) {
    const base = filesFolderFor(agent);
    if (!base) throw new MailError('no_folder', 'This agent has no Files folder to save an attachment in.');
    const a = await api(agent, 'GET', `/users/me/messages/${enc(String(msgId))}/attachments/${enc(String(attId))}`);
    const data = b64urlDecode(a.data);
    if (data.length > MAX_ATTACHMENT_BYTES) throw new MailError('too_big', 'That attachment is too large to save.');
    const dir = path.join(base, 'mail-attachments');
    fs.mkdirSync(dir, { recursive: true });
    const clean = safeFileName(filename);
    const ext = path.extname(clean); const stem = clean.slice(0, clean.length - ext.length);
    for (let i = 0; i < 100; i++) {
      const name = i === 0 ? clean : `${stem}-${i}${ext}`;
      const target = path.join(dir, name);
      if (path.dirname(target) !== dir) throw new MailError('bad_name', 'That attachment name is not usable.');
      try { fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 }); return target; }
      catch (e) { if (e.code !== 'EEXIST') throw new MailError('write', 'The attachment could not be saved.'); }
    }
    throw new MailError('write', 'The attachment could not be saved.');
  }

  /** Create a draft (never sends). replyToId: a Gmail message id; its Message-ID, References and thread are used. */
  async function createDraft(agent, { to, cc, subject, text, html, replyToId }) {
    const address = store.addressOf(agent);
    if (!address) throw new MailError('no_mailbox', 'This agent has no mailbox connected.');
    let inReplyTo = ''; let references = ''; let threadId; let subj = String(subject || '');
    if (replyToId) {
      const orig = await getMessage(agent, replyToId);
      inReplyTo = orig.headers.messageId; references = orig.headers.references; threadId = orig.threadId;
      if (!subj) subj = /^re:/i.test(orig.headers.subject) ? orig.headers.subject : `Re: ${orig.headers.subject}`;
    }
    const msg = compose.buildMessage({ from: address, to, cc, alwaysCc: store.ccOf(agent), subject: subj, text, html, inReplyTo, references, agentDisplay: agentDisplay(agent), ownerName: ownerName(), now });
    const d = await api(agent, 'POST', '/users/me/drafts', { message: { raw: b64urlEncode(Buffer.from(msg.raw, 'utf8')), ...(threadId ? { threadId } : {}) } });
    return { draftId: d.id || '', address };
  }

  return { getAccessToken, search, listIds, modifyLabels, getMessage, getThread, saveAttachment, createDraft };
}

module.exports = { createGmail, MailError, safeFileName, stripHtml, parseMessage, b64urlEncode, b64urlDecode };
