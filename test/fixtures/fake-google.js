'use strict';
// A stand-in for Google's token endpoint and the Gmail REST API, for the agent-mail tests: an http server on 127.0.0.1 (port 0),
// nothing else. It records what it received (the .requests list) and answers from what the test put in .messages, .threads,
// .attachments. Endpoints: POST /token, GET /auth (only a link target), and under /gmail/v1/users/me: profile, messages (list, get),
// messages/<id>/attachments/<att>, threads/<id>, drafts (create), messages/send (recorded in .sent with the decoded raw MIME).
const http = require('http');

const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A Gmail "full" message resource. attachments: [{ id, filename, mimeType }]. */
function makeMessage({ id, threadId, from = 'sender@example.org', to = 'mailbox-a@example.com', subject = 'Hello', date = 'Fri, 4 Dec 2026 10:00:00 +0000', messageId, text, html, attachments = [], snippet, labels, internalDate, authResults, extraHeaders = [] }) {
  const parts = [];
  if (text !== undefined) parts.push({ mimeType: 'text/plain', body: { size: text.length, data: b64url(text) } });
  if (html !== undefined) parts.push({ mimeType: 'text/html', body: { size: html.length, data: b64url(html) } });
  for (const a of attachments) parts.push({ mimeType: a.mimeType || 'application/octet-stream', filename: a.filename, body: { attachmentId: a.id, size: 5 } });
  // The watcher's inputs (optional, so older tests are unchanged): labels ['INBOX'|'SPAM'|'TRASH'], internalDate (ms), authResults
  // (the value of Gmail's own Authentication-Results header, placed first), extraHeaders [{ name, value }] (placed after it).
  const gmailHeaders = authResults !== undefined ? [{ name: 'Authentication-Results', value: authResults }] : [];
  return {
    id, threadId: threadId || `t-${id}`, snippet: snippet !== undefined ? snippet : String(text || '').slice(0, 60),
    ...(labels ? { labelIds: labels } : {}), ...(internalDate !== undefined ? { internalDate: String(internalDate) } : {}),
    payload: {
      mimeType: 'multipart/mixed',
      headers: [...gmailHeaders, ...extraHeaders, { name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: subject }, { name: 'Date', value: date }, { name: 'Message-ID', value: messageId || `<${id}@example.org>` }],
      parts,
    },
  };
}

async function startFakeGoogle() {
  const state = {
    requests: [],            // { method, path, auth, form?, json? }
    messages: {},            // id -> message resource
    threads: {},             // id -> [message ids]
    attachments: {},         // `${msgId}/${attId}` -> Buffer
    profileAddress: 'mailbox-a@example.com',
    goodCode: 'good-code',
    refreshRefused: false,   // a refresh_token grant answers invalid_grant
    omitRefreshToken: false, // the code exchange gives no refresh token
    grantedScope: SCOPE,
    expiresIn: 3600,
    tokenCount: 0,
    sent: [],                // messages/send: { id, raw (the decoded MIME), threadId }
    sendStatus: 200,         // another status makes messages/send fail with it
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const raw = Buffer.concat(chunks).toString('utf8');
      const rec = { method: req.method, path: u.pathname, query: u.search, auth: req.headers.authorization || '' };
      if (req.method === 'POST' && u.pathname === '/token') rec.form = Object.fromEntries(new URLSearchParams(raw));
      else if (raw) { try { rec.json = JSON.parse(raw); } catch { rec.raw = raw; } }
      state.requests.push(rec);
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      // A test may set state.onRequest = async (rec) => {...}: it runs (and is awaited) before the request is answered, so a test
      // can change the world "while Google is answering" (disconnect a mailbox, change the approved list, connect another one).
      if (state.onRequest) await state.onRequest(rec);

      if (req.method === 'POST' && u.pathname === '/token') {
        const f = rec.form;
        if (f.grant_type === 'authorization_code') {
          if (state.exchangeError) return send(400, { error: state.exchangeError });   // a named Google error on the code exchange (access_denied, invalid_scope, ...)
          if (f.code !== state.goodCode || !f.code_verifier || !f.client_id || !f.client_secret) return send(400, { error: 'invalid_grant' });
          state.tokenCount++;
          return send(200, { access_token: `at-${state.tokenCount}`, ...(state.omitRefreshToken ? {} : { refresh_token: 'rt-1' }), expires_in: state.expiresIn, scope: state.grantedScope, token_type: 'Bearer' });
        }
        if (f.grant_type === 'refresh_token') {
          if (state.refreshError) return send(400, { error: state.refreshError });   // a named Google error on the refresh
          if (state.refreshRefused || f.refresh_token !== 'rt-1') return send(400, { error: 'invalid_grant' });
          state.tokenCount++;
          return send(200, { access_token: `at-${state.tokenCount}`, expires_in: state.expiresIn, scope: state.grantedScope, token_type: 'Bearer' });
        }
        return send(400, { error: 'unsupported_grant_type' });
      }
      if (u.pathname.startsWith('/gmail/v1/users/me/')) {
        if (!/^Bearer at-\d+$/.test(rec.auth)) return send(401, { error: { code: 401 } });
        const rest = u.pathname.slice('/gmail/v1/users/me/'.length);
        // state.gmailForbidden: 'errors' (reason insufficientPermissions), 'details' (ACCESS_TOKEN_SCOPE_INSUFFICIENT) or 'other' (a 403 that is not about the scope); not for the profile read of a sign-in
        if (state.gmailForbidden && rest !== 'profile') {
          if (state.gmailForbidden === 'errors') return send(403, { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } });
          if (state.gmailForbidden === 'details') return send(403, { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } });
          return send(403, { error: { code: 403, errors: [{ reason: 'rateLimitExceeded' }] } });
        }
        if (req.method === 'GET' && rest === 'profile') return send(200, { emailAddress: state.profileAddress });
        if (req.method === 'GET' && rest === 'messages') {
          // Paging as Gmail does it: maxResults ids per page, newest first (insertion order here), and a nextPageToken while more remain.
          const all = Object.keys(state.messages);
          const size = Number(u.searchParams.get('maxResults')) || 100;
          const start = /^p\d+$/.test(u.searchParams.get('pageToken') || '') ? Number(u.searchParams.get('pageToken').slice(1)) : 0;
          const ids = all.slice(start, start + size);
          return send(200, { messages: ids.map((id) => ({ id, threadId: state.messages[id].threadId })), resultSizeEstimate: all.length, ...(start + size < all.length ? { nextPageToken: `p${start + size}` } : {}) });
        }
        let m = rest.match(/^messages\/([^/]+)\/attachments\/([^/]+)$/);
        if (req.method === 'GET' && m) {
          const buf = state.attachments[`${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`];
          return buf ? send(200, { size: buf.length, data: buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }) : send(404, { error: { code: 404 } });
        }
        m = rest.match(/^messages\/([^/]+)\/modify$/);
        if (req.method === 'POST' && m) {
          const msg = state.messages[decodeURIComponent(m[1])];
          if (!msg) return send(404, { error: { code: 404 } });
          const add = (rec.json && rec.json.addLabelIds) || []; const rem = (rec.json && rec.json.removeLabelIds) || [];
          msg.labelIds = [...new Set([...(msg.labelIds || []).filter((l) => !rem.includes(l)), ...add])];
          return send(200, { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds });
        }
        m = rest.match(/^messages\/([^/]+)$/);
        if (req.method === 'GET' && m) { const msg = state.messages[decodeURIComponent(m[1])]; return msg ? send(200, msg) : send(404, { error: { code: 404 } }); }
        m = rest.match(/^threads\/([^/]+)$/);
        if (req.method === 'GET' && m) {
          const ids = state.threads[decodeURIComponent(m[1])];
          return ids ? send(200, { id: decodeURIComponent(m[1]), messages: ids.map((i) => state.messages[i]) }) : send(404, { error: { code: 404 } });
        }
        if (req.method === 'POST' && rest === 'drafts') return send(200, { id: 'draft-1', message: { id: 'dm-1' } });
        if (req.method === 'POST' && rest === 'messages/send') {
          // record the raw message (decoded) and any thread id; answer like Gmail: the new message's id and thread
          if (state.sendStatus && state.sendStatus !== 200) return send(state.sendStatus, { error: { code: state.sendStatus } });
          const rawMime = rec.json && typeof rec.json.raw === 'string' ? Buffer.from(rec.json.raw, 'base64url').toString('utf8') : '';
          const id = `sent-${state.sent.length + 1}`;
          state.sent.push({ id, raw: rawMime, threadId: (rec.json && rec.json.threadId) || null });
          return send(200, { id, threadId: (rec.json && rec.json.threadId) || `t-${id}`, labelIds: ['SENT'] });
        }
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    state, origin, port,
    authUrl: `${origin}/auth`, tokenUrl: `${origin}/token`, gmailBase: `${origin}/gmail/v1`,
    close: () => new Promise((resolve) => { try { server.closeAllConnections(); } catch { /* none */ } server.close(() => resolve()); }),
  };
}

module.exports = { startFakeGoogle, makeMessage, b64url, SCOPE };
