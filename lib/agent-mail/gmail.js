'use strict';
// A small Gmail REST client for one agent's mailbox: search, read, thread, save an attachment, create a draft, send.
// The access token is refreshed 60 s early; a refusal of the refresh (or a 401 that a refresh does not cure) marks the mailbox
// needs_signin. Nothing here logs a token, a secret or the text of a mail.
const fs = require('fs');
const path = require('path');
const compose = require('./compose');
const permission = require('./permission');

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_TOKEN = 'https://oauth2.googleapis.com/token';
const DEFAULT_BASE = 'https://gmail.googleapis.com/gmail/v1';

class MailError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const PIN_SUPPORTED = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const UNAVAILABLE = 'This agent could not be looked up just now. Try again in a moment.';
const CHANGED = 'The mailbox was changed while this was running; nothing was done. Try again.';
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

// The three helpers below do what the old chain of RegExp replaces in stripHtml did, with the same result for every input, but each
// in linear time: the old ones could take quadratic time on a hostile mail ('<' repeated, an unclosed <script>, '<br' + spaces).

const WS_RE = /\s/;   // the same whitespace set \s matches (without /u), as the old /<br\s*\/?>/gi relied on

/** A lower-cased copy of s whose length is the same as s's, code unit for code unit: toLowerCase can change a string's length
 *  (e.g. 'İ' becomes two characters), and an index found on such a copy would not point at the same place in s. Made once per
 *  dropBlocks call, so the whole pass stays linear. */
function sameLengthLower(s) {
  const plain = s.toLowerCase();
  if (plain.length === s.length) return plain;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const low = ch.toLowerCase();
    out += low.length === 1 ? low : ch;   // a lower-casing that changes the length (e.g. 'İ') is kept as it is: it is never a letter of 'script' or 'style'
  }
  return out;
}

/** Removes every <script ...>...</script> and <style ...>...</style> block, exactly as /<(script|style)[^>]*>[\s\S]*?<\/\1>/gi did,
 *  but in linear time. A block starts at a '<script' or '<style' (any case, whatever follows the word: '<scripty>' counts), runs past
 *  the next '>' to the next '</script>' or '</style>' of the same word (any case) after that '>', and is dropped from the '<' to the
 *  end of the closing tag; the search goes on after it. When a closing tag is not found, the text is kept and the search goes on one
 *  character further (the old replace did the same). When there is no '>' any more, nothing later can match either: the rest is kept
 *  as it is. The openings and the closings are found with indexOf on a lower-cased copy of the same length (sameLengthLower), so
 *  every index is an index in s. The search position only moves forward, so each character is looked at a constant number of times. */
function dropBlocks(s) {
  const lower = sameLengthLower(s);
  const pieces = [];                           // the text that is kept, joined once at the end
  let out = 0;                                // how much of s has been copied into pieces
  let i = 0;                                  // the next position to look at
  const n = s.length;
  // A closing tag that has been passed over can never close a later opening of the same word: the closing search of an opening
  // always starts at that opening's '>', which only moves forward. So when an opening's closing tag is not found, the word is
  // marked dead and never searched again; its text is kept and the scan goes on past the opening.
  const dead = { script: false, style: false };
  while (i < n) {
    const lt = lower.indexOf('<', i);          // the next '<' at or after i
    if (lt === -1) { pieces.push(s.slice(out)); break; }
    const after = lt + 1;
    let word = null;
    if (lower.startsWith('<script', lt)) word = 'script';
    else if (lower.startsWith('<style', lt)) word = 'style';
    if (word === null) { pieces.push(s.slice(out, after)); out = after; i = after; continue; }   // a '<' that starts no block: keep it, go on after it
    if (dead[word]) { pieces.push(s.slice(out, after)); out = after; i = after; continue; }       // this word can never be closed: keep it, go on after it
    const gt = s.indexOf('>', lt);                          // the old [^>]* ran to the first '>'
    if (gt === -1) { pieces.push(s.slice(out)); break; }     // no '>' any more: no later opening can be closed either
    const closing = `</${word}>`;
    const end = lower.indexOf(closing, gt + 1);              // the next closing tag of the same word (any case) after that '>'
    if (end === -1) { pieces.push(s.slice(out, after)); out = after; dead[word] = true; i = after; continue; }   // none: keep the text up to and including the '<', go on past it, mark the word dead
    pieces.push(s.slice(out, lt));                           // drop from the '<' to the end of the closing tag
    out = end + closing.length;
    i = out;
  }
  return pieces.length === 1 ? pieces[0] : pieces.join('');
}

/** Replaces every <br ...> (any case, any run of \s between, an optional '/') with '\n', as /<br\s*\/?>/gi did, but in linear time:
 *  each character is looked at once. A '<' that starts no match is kept and the scan goes on right after it. */
function replaceBr(s) {
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { out += s.slice(i); break; }
    let j = lt + 1;
    let matched = false;
    if (j < n) {
      const c = s.charCodeAt(j);
      if (c === 98 || c === 66) {                              // 'b' or 'B'
        j++;
        if (j < n) {
          const d = s.charCodeAt(j);
          if (d === 114 || d === 82) {                         // 'r' or 'R'
            j++;
            while (j < n && WS_RE.test(s[j])) j++;             // \s*
            if (j < n && s[j] === '/') j++;                    // \/ ?  (when a '/' is there and no '>' follows, the old regex fails too)
            if (j < n && s[j] === '>') { out += s.slice(i, lt) + '\n'; i = j + 1; matched = true; }
          }
        }
      }
    }
    if (!matched) { out += s.slice(i, lt + 1); i = lt + 1; }   // no match at this '<': keep it, go on after it
  }
  return out;
}

function stripHtml(html) {
  let s = dropBlocks(String(html || ''));
  s = replaceBr(s).replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n');
  // Step 4, linear: every match of /<[^>]+>/g ends at a '>', so nothing after the last '>' of the text can match: the regex runs
  // only on the text up to and including that '>', and the tail is kept exactly as it is (with no '>' at all: nothing matches).
  let lastGt = -1;
  for (let i = s.length - 1; i >= 0; i--) if (s.charCodeAt(i) === 62) { lastGt = i; break; }
  if (lastGt !== -1) s = s.slice(0, lastGt + 1).replace(/<[^>]+>/g, '') + s.slice(lastGt + 1);
  s = s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  // Step 6: the lookbehind makes each run of spaces/tabs before a '\n' match only from its first character: the same matches, in
  // linear time (the old /[ \t]+\n/ backtracked over the whole run at every position inside it).
  return s.replace(/(?<![ \t])[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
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
  // Saving needs a handle on the checked folder and /proc/self/fd (Linux). Detected once; a test may say otherwise.
  pinSupported = PIN_SUPPORTED,
  // Test seams for saveAttachment: afterCheck(dir) runs between the folder check and its open, afterPin(dir) once the folder is held.
  hooks = {},
} = {}) {
  const val = (v) => (typeof v === 'function' ? v() : v);

  // gen: the mailbox's gen when the token was read. The result of a refresh is kept (the new token, or "needs sign-in") only when the
  // gen is still the same; if the mailbox was disconnected or connected anew meanwhile, refresh returns null and the operation ends
  // with MailError 'changed' (it never carries on with the new mailbox).
  async function refresh(agent, tok, gen) {
    const client = store.clientFor(agent);   // the mailbox's own client, else the install client
    if (!client || !tok.refresh_token) { if (!store.markNeedsSignin(agent, gen)) return null; throw new MailError('needs_signin', NEEDS_SIGNIN); }
    let r; let json = null;
    try {
      r = await fetchImpl(val(tokenUrl), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, refresh_token: tok.refresh_token, grant_type: 'refresh_token' }).toString() });
      try { json = await r.json(); } catch { json = null; }
    } catch { throw new MailError('network', 'Could not reach Google just now. Try again in a moment.'); }
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      // Google refused the Gmail permission (named error): the mailbox needs a new sign-in, and the answer says why in plain words
      const refused = json ? permission.tokenErrorText(json.error) : null;
      if (!store.markNeedsSignin(agent, gen)) return null;
      throw refused ? new MailError('needs_permission', refused) : new MailError('needs_signin', NEEDS_SIGNIN);
    }
    if (r.status !== 200 || !json || !json.access_token) throw new MailError('google', 'Google could not refresh the sign-in just now. Try again in a moment.');
    const noScope = permission.missingScopeText(json.scope);   // a granted scope list without gmail.modify
    if (noScope) { if (!store.markNeedsSignin(agent, gen)) return null; throw new MailError('needs_permission', noScope); }
    const next = { ...tok, access_token: json.access_token, refresh_token: json.refresh_token || tok.refresh_token, expiry_date: now() + (Number(json.expires_in) || 3600) * 1000, scope: json.scope || tok.scope };
    if (!store.writeToken(agent, next, gen)) return null;   // the mailbox changed while Google answered: this token is not written
    return next;
  }

  /** A valid access token for the agent's mailbox (refreshed 60 s early). Throws MailError 'needs_signin' when Google refuses,
   *  'unavailable' when the agent cannot be looked up just now (retry), and 'changed' when the mailbox is not the one the operation
   *  began with. gen: the mailbox's gen when the operation began (default: now). It is never given a token of another gen: a refresh
   *  that was discarded because the mailbox changed ends the operation instead of reading the new mailbox. */
  async function getAccessToken(agent, { force = false, gen } = {}) {
    const g0 = gen === undefined ? store.genOf(agent) : gen;
    const changed = () => new MailError('changed', CHANGED);
    if (store.genOf(agent) !== g0) throw changed();
    if (store.lookupFailed(agent)) throw new MailError('unavailable', UNAVAILABLE);
    if (store.statusOf(agent) === 'needs_signin') throw new MailError('needs_signin', NEEDS_SIGNIN);
    const tok = store.readToken(agent);
    if (!tok) throw new MailError('no_mailbox', 'This agent has no mailbox connected.');
    if (!force && tok.access_token && tok.expiry_date && now() < tok.expiry_date - 60000) return tok.access_token;
    const next = await refresh(agent, tok, g0);
    if (!next || store.genOf(agent) !== g0) throw changed();   // the result was thrown away (the mailbox changed): nothing continues
    return next.access_token;
  }

  /** One Gmail call. opts.gen: the mailbox's gen when the operation began (default: now); opts.precheck: a sync function that returns
   *  true to go on, called right before each request is sent (after the token is in hand, and again before the retry after a 401);
   *  when it does not return true the request is not sent and MailError 'stale' is thrown. */
  async function api(agent, method, pathAndQuery, body, opts = {}) {
    const gen = opts.gen === undefined ? store.genOf(agent) : opts.gen;   // a 401 for a token of an earlier sign-in must not mark a newer one
    const pre = () => { if (typeof opts.precheck === 'function' && opts.precheck() !== true) throw new MailError('stale', 'This was no longer allowed when it was about to be sent; nothing was done.'); };
    const call = async (token) => {
      let r;
      try { r = await fetchImpl(`${val(baseUrl)}${pathAndQuery}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
      catch { throw new MailError('network', 'Could not reach Gmail just now. Try again in a moment.'); }
      let json = null;
      try { json = await r.json(); } catch { json = null; }
      return { status: r.status, json };
    };
    // an error while the token is made ready is before the request (or after Gmail's answer of 401): nothing reached Gmail for this call
    const ready = async (o) => { try { return await getAccessToken(agent, o); } catch (e) { if (e && typeof e === 'object') e.beforeRequest = true; throw e; } };
    const first = await ready({ gen });
    pre();
    let r = await call(first);
    if (r.status === 401) {
      const second = await ready({ force: true, gen });
      pre();
      r = await call(second);
    }
    // (the HTTP status rides on the error: the outbox tells a 4xx refusal from a 5xx "delivery unknown")
    const withStatus = (err) => { err.status = r.status; return err; };
    if (r.status === 401) { store.markNeedsSignin(agent, gen); throw withStatus(new MailError('needs_signin', NEEDS_SIGNIN)); }
    if (r.status === 403 && permission.gmailScopeError(r.json)) { store.markNeedsSignin(agent, gen); throw withStatus(new MailError('needs_permission', permission.gmailScopeText())); }   // the token lacks the Gmail scope
    if (r.status === 404) throw withStatus(new MailError('not_found', 'Gmail has no such message, thread or attachment.'));
    if (r.status < 200 || r.status >= 300) throw withStatus(new MailError('gmail', `Gmail answered with an error (${r.status}).`));
    return r.json || {};
  }

  const enc = encodeURIComponent;

  async function search(agent, q, max = 10) {
    const n = Math.max(1, Math.min(25, Math.floor(Number(max)) || 10));
    const gen = store.genOf(agent);   // one gen for the whole operation
    const list = await api(agent, 'GET', `/users/me/messages?q=${enc(String(q || ''))}&maxResults=${n}`, undefined, { gen });
    const out = [];
    for (const m of (list.messages || []).slice(0, n)) {
      const g = await api(agent, 'GET', `/users/me/messages/${enc(m.id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`, undefined, { gen });
      const h = {};
      for (const x of (g.payload && g.payload.headers) || []) h[String(x.name).toLowerCase()] = String(x.value || '');
      out.push({ id: g.id || m.id, threadId: g.threadId || m.threadId, from: h.from || '', subject: h.subject || '', date: h.date || '', snippet: String(g.snippet || '') });
    }
    return out;
  }

  /** The ids (newest first, as Gmail lists them) of up to max messages matching q: [{ id, threadId }]. One call, no message is read.
   *  pageToken: the nextPageToken of an earlier answer, to get the page after it. The returned array has a nextPageToken property
   *  (a string, or null when the list ends there). */
  async function listIds(agent, q, max = 25, pageToken = null) {
    const n = Math.max(1, Math.min(25, Math.floor(Number(max)) || 25));
    const tokenPart = pageToken ? `&pageToken=${enc(String(pageToken))}` : '';
    const list = await api(agent, 'GET', `/users/me/messages?q=${enc(String(q || ''))}&maxResults=${n}${tokenPart}`, undefined, { gen: store.genOf(agent) });
    const out = (list.messages || []).slice(0, n).filter((m) => m && m.id).map((m) => ({ id: String(m.id), threadId: m.threadId }));
    out.nextPageToken = typeof list.nextPageToken === 'string' && list.nextPageToken ? list.nextPageToken : null;
    return out;
  }
  /** Add and remove labels on one message (e.g. add ['INBOX'], remove ['SPAM']). opts.precheck: a sync function, true to go on, called
   *  right before the request is sent (and again before a retry after a 401); when it says no, nothing is sent and MailError 'stale' is thrown. */
  async function modifyLabels(agent, id, add = [], remove = [], { precheck } = {}) {
    await api(agent, 'POST', `/users/me/messages/${enc(String(id))}/modify`, { addLabelIds: add.map(String), removeLabelIds: remove.map(String) }, { gen: store.genOf(agent), precheck });
  }

  /** opts.gen: the mailbox's gen when the caller's operation began (default: now). */
  async function getMessage(agent, id, { gen } = {}) { return parseMessage(await api(agent, 'GET', `/users/me/messages/${enc(String(id))}?format=full`, undefined, { gen: gen === undefined ? store.genOf(agent) : gen })); }
  async function getThread(agent, id) {
    const t = await api(agent, 'GET', `/users/me/threads/${enc(String(id))}?format=full`, undefined, { gen: store.genOf(agent) });
    return { id: t.id || id, messages: (t.messages || []).map(parseMessage) };
  }

  /** Save one attachment into the agent's own Files folder (subfolder mail-attachments). Returns the path written. */
  async function saveAttachment(agent, msgId, attId, filename) {
    const base = filesFolderFor(agent);
    if (!base) throw new MailError('no_folder', 'This agent has no Files folder to save an attachment in.');
    // The file is created through a handle on the checked folder (see below), which needs /proc/self/fd (Linux). Elsewhere: refuse.
    if (!pinSupported) throw new MailError('write', 'Saving attachments is not available on this computer; read the message with mail_read instead.');
    const gen = store.genOf(agent);
    const identity = store.identityNow(agent);
    const a = await api(agent, 'GET', `/users/me/messages/${enc(String(msgId))}/attachments/${enc(String(attId))}`, undefined, { gen });
    // The download awaited Gmail: the agent must still be the same one and the mailbox the same connection, or nothing is written.
    if (identity === null || store.genOf(agent) !== gen || store.identityNow(agent) !== identity) throw new MailError('changed', CHANGED);
    const data = b64urlDecode(a.data);
    if (data.length > MAX_ATTACHMENT_BYTES) throw new MailError('too_big', 'That attachment is too large to save.');
    const checked = attachmentDir(base);
    const dir = checked.dir;
    if (typeof hooks.afterCheck === 'function') hooks.afterCheck(dir);   // test seam: runs between the folder check and the open
    // Open the folder itself (never following a link at its name) and make sure it is the very folder that was checked. From here on
    // every file is made and taken back through this handle, so renaming or replacing the folder's name cannot redirect a write.
    const notUsable = () => new MailError('write', 'The attachment folder is not usable (it is not a plain folder inside the agent\'s Files folder), so nothing was saved.');
    let dirFd;
    try { dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); }
    catch { throw notUsable(); }
    try {
      let held;
      try { held = fs.fstatSync(dirFd); } catch { throw notUsable(); }
      if (!held.isDirectory() || held.dev !== checked.dev || held.ino !== checked.ino) throw notUsable();
      if (typeof hooks.afterPin === 'function') hooks.afterPin(dir);   // test seam: runs once the folder is held
      const clean = safeFileName(filename);
      const ext = path.extname(clean); const stem = clean.slice(0, clean.length - ext.length);
      for (let i = 0; i < 100; i++) {
        const name = i === 0 ? clean : `${stem}-${i}${ext}`;
        const target = path.join(dir, name);
        if (path.dirname(target) !== dir) throw new MailError('bad_name', 'That attachment name is not usable.');
        const pinned = `/proc/self/fd/${dirFd}/${name}`;   // the kernel resolves this to the held folder, whatever its name is now
        let fd;
        // O_EXCL: a name that exists (a file, or a link an agent planted, even a dangling one) is never opened; O_NOFOLLOW as well.
        try { fd = fs.openSync(pinned, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600); }
        catch (e) { if (e.code === 'EEXIST') continue; throw new MailError('write', 'The attachment could not be saved.'); }
        try {
          if (typeof hooks.beforeWrite === 'function') hooks.beforeWrite(fd, name, dir);   // test seam: runs after the file is made, before any byte is written
          let off = 0;
          while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off);
        } catch {
          // Take the data back through the descriptor that made the file: never by its name, which someone else may have re-used by now.
          try { fs.ftruncateSync(fd, 0); } catch { /* nothing more can be done */ }
          try { fs.closeSync(fd); } catch { /* closed below */ }
          fd = undefined;
          throw new MailError('write', 'The attachment could not be saved.');
        } finally {
          if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* done */ } }
        }
        return displayPath(dirFd, checked.root, name);   // the path for display
      }
      throw new MailError('write', 'The attachment could not be saved.');
    } finally {
      try { fs.closeSync(dirFd); } catch { /* done */ }
    }
  }

  /** The path to show for a file just written through the held folder. The folder may have been renamed or moved meanwhile, so its
   *  current place is read from the held handle (the kernel's /proc/self/fd link): that place plus the file name when it is inside
   *  the agent's real Files folder (realRoot) and the file is really there; otherwise just 'mail-attachments/<name>'. */
  function displayPath(dirFd, realRoot, name) {
    const plain = path.join('mail-attachments', name);
    try {
      const now = fs.readlinkSync(`/proc/self/fd/${dirFd}`);
      if (typeof now !== 'string' || !path.isAbsolute(now) || /\(deleted\)$/.test(now)) return plain;
      const inside = now === realRoot || now.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep);
      if (!inside) return plain;
      const shown = path.join(now, name);
      return fs.existsSync(shown) ? shown : plain;
    } catch { return plain; }
  }

  /** <the agent's Files folder>/mail-attachments as a real folder inside the real Files folder. The agent may plant a link named
   *  mail-attachments (or a file): then nothing is written and a plain error is raised, never a write outside its Files folder. */
  function attachmentDir(base) {
    const bad = () => new MailError('write', 'The attachment folder is not usable (it is not a plain folder inside the agent\'s Files folder), so nothing was saved.');
    let root;
    try { fs.mkdirSync(base, { recursive: true }); root = fs.realpathSync(base); }
    catch { throw new MailError('write', 'The attachment could not be saved.'); }
    const dir = path.join(root, 'mail-attachments');
    let st = null;
    try { st = fs.lstatSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw bad(); }
    if (st && !st.isDirectory()) throw bad();   // lstat: a link (to anywhere) or a file is refused
    if (!st) { try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw bad(); } }
    let real;
    try { real = fs.realpathSync(dir); } catch { throw bad(); }
    if (real !== dir) throw bad();
    // The identity of the folder that was checked: the held folder must be this very one (device and inode).
    let again;
    try { again = fs.lstatSync(dir); } catch { throw bad(); }
    if (!again.isDirectory()) throw bad();
    return { dir, root, dev: again.dev, ino: again.ino };
  }

  /** The message for a draft or a send, built the one way (compose.js): the disclosure line at the top and in the signature, plain + html,
   *  the mailbox's always-CC addresses added. replyToId: a Gmail message id; its Message-ID, References and thread are used.
   *  gen: the mailbox's gen when the operation began; everything about the mailbox is read here, and the operation stays on that gen. */
  async function prepare(agent, { to, cc, alwaysCc: frozenCc, subject, text, html, replyToId }, gen) {
    const address = store.addressOf(agent);
    if (!address) throw new MailError('no_mailbox', 'This agent has no mailbox connected.');
    // a send gives the always-CC list it froze when the message was written (a later change to the list must not add anyone); a draft reads it now
    const alwaysCc = Array.isArray(frozenCc) ? frozenCc : store.ccOf(agent);
    let inReplyTo = ''; let references = ''; let threadId; let subj = String(subject || '');
    if (replyToId) {
      const orig = await getMessage(agent, replyToId, { gen });
      inReplyTo = orig.headers.messageId; references = orig.headers.references; threadId = orig.threadId;
      if (!subj) subj = /^re:/i.test(orig.headers.subject) ? orig.headers.subject : `Re: ${orig.headers.subject}`;
    }
    const msg = compose.buildMessage({ from: address, to, cc, alwaysCc, subject: subj, text, html, inReplyTo, references, agentDisplay: agentDisplay(agent), ownerName: ownerName(), now });
    return { address, msg, threadId, body: { raw: b64urlEncode(Buffer.from(msg.raw, 'utf8')), ...(threadId ? { threadId } : {}) } };
  }

  /** Create a draft (never sends). The draft is made in the mailbox the operation began with, or not at all. */
  async function createDraft(agent, opts) {
    const gen = store.genOf(agent);
    const p = await prepare(agent, opts, gen);
    const d = await api(agent, 'POST', '/users/me/drafts', { message: p.body }, { gen });
    return { draftId: d.id || '', address: p.address };
  }

  /** Send a message from the agent's mailbox (users.messages.send). Only lib/agent-mail/tools mail_send and lib/agent-mail/outbox call it,
   *  after their own checks. opts.gen: the gen the caller checked (the outbox passes the one the message was written under); default now.
   *  opts.alwaysCc: the always-CC list frozen when the message was written (default: the mailbox's list now; a send from tools/outbox always gives it).
   *  opts.precheck: a sync function, true to go on, called right before each Gmail request that sends (after the token is in hand, and again
   *  before the retry after a 401); otherwise MailError 'stale' and nothing is sent.
   *  -> { id, threadId, address, to: [addresses], cc: [addresses, always-CC included] }. */
  async function send(agent, opts) {
    const gen = opts && opts.gen !== undefined ? opts.gen : store.genOf(agent);
    let p;
    // an error while the message is being built is before any request: the message certainly did not go (MailError 'not_sent')
    try { p = await prepare(agent, opts, gen); } catch (e) { if (e instanceof MailError && e.code !== 'network') throw e; throw new MailError('not_sent', String((e && e.message) || 'The message could not be built.').slice(0, 300)); }
    const r = await api(agent, 'POST', '/users/me/messages/send', p.body, { gen, precheck: opts && opts.precheck });
    return { id: r.id || '', threadId: r.threadId || p.threadId || '', address: p.address, to: p.msg.to, cc: p.msg.cc };
  }

  return { getAccessToken, search, listIds, modifyLabels, getMessage, getThread, saveAttachment, createDraft, send, agentDisplay };
}

module.exports = { createGmail, MailError, safeFileName, stripHtml, parseMessage, b64urlEncode, b64urlDecode };
