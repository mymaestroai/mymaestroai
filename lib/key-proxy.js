'use strict';
// key-proxy.js: a loopback proxy that holds the Anthropic API key so a Claude client never sees it.
// The client gets a random per-turn token and a base URL on 127.0.0.1; the proxy swaps the token for the real key
// on the way to Anthropic. Node built-ins only. See the spec: only POST /v1/messages and /v1/messages/count_tokens.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const OFFICIAL = 'https://api.anthropic.com';
const FORWARD_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent'];
const DROP_RESPONSE_HEADERS = new Set(['set-cookie', 'connection', 'transfer-encoding']);

function checkUpstream(raw) {
  const text = String(raw || OFFICIAL).trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(text); } catch { throw new Error('key proxy: the upstream is not a URL'); }
  const official = u.protocol === 'https:' && u.hostname === 'api.anthropic.com' && !u.port && !u.username && !u.password && (u.pathname === '/' || u.pathname === '');
  const loopback = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && !!u.port && !u.username && !u.password && (u.pathname === '/' || u.pathname === '');
  if (!official && !loopback) throw new Error('key proxy: the upstream must be https://api.anthropic.com or a loopback URL');
  return u;
}

function sendError(res, status, kind, message) {
  if (res.headersSent) { try { res.destroy(); } catch { /* gone */ } return; }
  const body = JSON.stringify({ type: 'error', error: { type: kind, message: String(message) } });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
  res.end(body);
}

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const MAX_JSON_BYTES = 2 * 1024 * 1024, MAX_LINE_BYTES = 64 * 1024;

// Reads the usage out of a response as it streams past (never delays the pipe): a JSON body is parsed whole (capped),
// an event stream line by line with a bounded partial-line buffer.
function makeUsageTap(contentType) {
  const usage = {}; let seen = false;
  const sse = /text\/event-stream/i.test(contentType || ''), json = !sse && /json/i.test(contentType || '');
  const decoder = new (require('string_decoder').StringDecoder)('utf8');
  let jsonText = '', stopped = false, line = '', skipping = false;
  const merge = (u) => { if (!u || typeof u !== 'object') return; for (const k of USAGE_FIELDS) if (Number.isFinite(u[k])) { usage[k] = u[k]; seen = true; } };
  const onLine = (l) => {
    if (!l.startsWith('data:')) return;
    let ev; try { ev = JSON.parse(l.slice(5).trim()); } catch { return; }
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'message_start') merge(ev.message && ev.message.usage);
    else if (ev.type === 'message_delta') merge(ev.usage);
  };
  const feedSse = (text) => {
    let i = 0;
    while (i < text.length) {
      const nl = text.indexOf('\n', i);
      const piece = nl < 0 ? text.slice(i) : text.slice(i, nl);
      if (!skipping) { line += piece; if (line.length > MAX_LINE_BYTES) { line = ''; skipping = true; } }
      if (nl < 0) break;
      if (!skipping) onLine(line.replace(/\r$/, ''));
      line = ''; skipping = false; i = nl + 1;
    }
  };
  return {
    write(chunk) {
      if (stopped || (!sse && !json)) return;
      const text = decoder.write(chunk);
      if (sse) return feedSse(text);
      jsonText += text;
      if (jsonText.length > MAX_JSON_BYTES) { stopped = true; jsonText = ''; }
    },
    end() {
      if (!stopped && (sse || json)) {
        const rest = decoder.end();
        if (sse) { feedSse(rest); if (line && !skipping) onLine(line.replace(/\r$/, '')); line = ''; }
        else { jsonText += rest; try { const o = JSON.parse(jsonText); merge(o && o.usage); } catch { /* not JSON */ } }
      }
      stopped = true;
    },
    result() { return seen ? { ...usage } : null; },
  };
}

function createKeyProxy(opts = {}) {
  const getKey = typeof opts.getKey === 'function' ? opts.getKey : () => '';
  const enabled = typeof opts.enabled === 'function' ? opts.enabled : () => false;
  const gate = typeof opts.gate === 'function' ? opts.gate : () => null;
  const upstream = checkUpstream(opts.upstream);
  const maxBodyBytes = Number.isFinite(opts.maxBodyBytes) && opts.maxBodyBytes > 0 ? opts.maxBodyBytes : 20 * 1024 * 1024;
  const maxInFlight = Number.isFinite(opts.maxInFlightPerToken) && opts.maxInFlightPerToken > 0 ? opts.maxInFlightPerToken : 8;
  const book = typeof opts.book === 'function' ? opts.book : null;
  const log = typeof opts.log === 'function' ? (l) => { try { opts.log(String(l)); } catch { /* a logger never breaks a request */ } } : () => {};

  const tokens = new Map();   // token -> { turnId, models:Set, inflight:Set<{abort()}> } (an entry exists from the moment a request is accepted, before its body is read)
  let server = null, starting = null, port = 0;

  function lookup(presented) {
    if (!presented) return null;
    const a = Buffer.from(String(presented));
    let found = null;
    for (const [t, rec] of tokens) {   // every token is compared, so timing does not tell which prefix matched
      const b = Buffer.from(t);
      if (a.length === b.length && crypto.timingSafeEqual(a, b) && !found) found = { token: t, rec };
    }
    return found;
  }

  function tokenOf(req) {
    const k = req.headers['x-api-key'];
    if (typeof k === 'string' && k) return k.trim();
    const a = req.headers.authorization;
    if (typeof a === 'string') { const m = /^Bearer\s+(.+)$/i.exec(a); if (m) return m[1].trim(); }
    return '';
  }

  function handle(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (req.method !== 'POST' || (path !== '/v1/messages' && path !== '/v1/messages/count_tokens')) {
      req.resume(); return sendError(res, 404, 'not_found_error', 'Not found');
    }
    const hit = lookup(tokenOf(req));
    if (!hit) { req.resume(); return sendError(res, 401, 'authentication_error', 'Unknown or missing token'); }
    let on = false; try { on = enabled() === true; } catch { on = false; }
    if (!on) { req.resume(); return sendError(res, 403, 'permission_error', 'The API-key fallback is off'); }
    const { token, rec } = hit;
    // The slot is taken before the body is read, so a slow or huge upload counts against the limit too.
    if (rec.inflight.size >= maxInFlight) { req.resume(); return sendError(res, 429, 'rate_limit_error', 'Too many requests at once for this turn'); }
    const entry = { upReq: null, abort: () => { try { if (entry.upReq) entry.upReq.destroy(); } catch { /* gone */ } try { req.destroy(); } catch { /* gone */ } try { if (!res.writableEnded) res.destroy(); } catch { /* gone */ } } };
    rec.inflight.add(entry);
    let released = false;
    const release = () => { if (released) return; released = true; rec.inflight.delete(entry); };
    const fail = (status, kind, message) => { release(); sendError(res, status, kind, message); };
    res.on('close', release);   // every path ends with the response closing
    req.on('close', () => { if (!req.complete) release(); });

    const chunks = []; let size = 0, over = false, done = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > maxBodyBytes) { over = true; chunks.length = 0; fail(413, 'request_too_large', 'Request body too large'); req.pause(); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('error', () => { release(); /* the client went away */ });
    req.on('end', () => { if (over || done) return; done = true; forward(req, res, token, rec, Buffer.concat(chunks), entry, release, fail, path === '/v1/messages'); });
  }

  function forward(req, res, token, rec, body, entry, release, fail, isMessages) {
    if (!tokens.has(token)) return fail(401, 'authentication_error', 'Unknown or missing token');
    let parsed;
    try { parsed = JSON.parse(body.toString('utf8')); } catch { return fail(400, 'invalid_request_error', 'The body is not JSON'); }
    const model = parsed && typeof parsed === 'object' ? parsed.model : undefined;
    if (typeof model !== 'string' || !rec.models.has(model)) return fail(403, 'permission_error', 'That model is not allowed for this turn');
    let refusal = null;
    try { refusal = gate({ model, turnId: rec.turnId }); } catch { return fail(503, 'api_error', 'The spending check failed'); }
    if (refusal) return fail(429, 'rate_limit_error', typeof refusal === 'string' ? refusal : 'Spending cap reached');
    let key = ''; try { key = String(getKey() || ''); } catch { key = ''; }
    if (!key) return fail(503, 'api_error', 'No API key is saved');

    const headers = {};
    for (const h of FORWARD_HEADERS) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
    headers['x-api-key'] = key;
    headers['content-length'] = String(body.length);
    const isHttps = upstream.protocol === 'https:';
    const lib = isHttps ? https : http;
    // Last check right before the upstream request: the token is still live and the fallback is still on.
    let on = false; try { on = enabled() === true; } catch { on = false; }
    if (!tokens.has(token)) return fail(403, 'permission_error', 'The token was revoked');
    if (!on) return fail(403, 'permission_error', 'The API-key fallback is off');
    const upReq = lib.request({
      protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || (isHttps ? 443 : 80),
      method: 'POST', path: req.url, headers,
    });
    entry.upReq = upReq;
    let finished = false, settled = false, tap = null;
    // One booking per forwarded /v1/messages call, once the response ended or was cut, only if some usage was seen.
    const settle = (complete) => {
      if (settled) return; settled = true;
      if (!isMessages || !book || !tap) return;
      try { tap.end(); } catch { /* ignore */ }
      const usage = tap.result();
      if (!usage) return;
      try {
        book({ model, turnId: rec.turnId, usage: {
          input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0,
          cache_creation_input_tokens: usage.cache_creation_input_tokens || 0, cache_read_input_tokens: usage.cache_read_input_tokens || 0,
        }, complete: complete === true });
      } catch { /* a booking failure never breaks a request */ }
    };
    const finish = () => { if (finished) return; finished = true; release(); };
    const killUpstream = () => { if (!finished) { try { upReq.destroy(); } catch { /* gone */ } } settle(false); finish(); };
    req.on('close', () => { if (!req.complete) killUpstream(); });
    res.on('close', () => { if (!res.writableFinished) killUpstream(); else finish(); });

    upReq.on('response', (up) => {
      const out = {};
      for (const [k, v] of Object.entries(up.headers)) if (!DROP_RESPONSE_HEADERS.has(k.toLowerCase())) out[k] = v;
      tap = makeUsageTap(String(up.headers['content-type'] || ''));
      res.writeHead(up.statusCode || 502, out);
      up.on('data', (c) => { try { tap.write(c); } catch { /* parsing never breaks the pipe */ } });
      up.on('error', () => { try { res.destroy(); } catch { /* gone */ } settle(false); finish(); });
      up.on('aborted', () => settle(false));
      up.on('close', () => { if (!up.complete) settle(false); });
      up.on('end', () => { settle(true); finish(); });
      up.pipe(res);
    });
    upReq.on('error', () => { settle(false); finish(); sendError(res, 502, 'api_error', 'The upstream request failed'); });
    upReq.end(body);
  }

  function listen() {
    if (server && port) return Promise.resolve();
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      const s = http.createServer(handle);
      s.on('clientError', (_e, sock) => { try { sock.destroy(); } catch { /* gone */ } });
      s.once('error', (e) => { starting = null; reject(e); });
      s.listen(0, '127.0.0.1', () => { server = s; port = s.address().port; starting = null; log(`key proxy listening on 127.0.0.1:${port}`); resolve(); });
    });
    return starting;
  }

  function closeListener() {
    const s = server; server = null; port = 0;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => { try { s.close(() => resolve()); if (s.closeAllConnections) s.closeAllConnections(); } catch { resolve(); } });
  }

  function dropToken(t) {
    const rec = tokens.get(t);
    if (!rec) return false;
    tokens.delete(t);
    for (const h of [...rec.inflight]) h.abort();
    rec.inflight.clear();
    return true;
  }

  const api = {
    async issue({ turnId = null, models = [] } = {}) {
      await listen();
      const token = crypto.randomBytes(32).toString('hex');
      tokens.set(token, { turnId: turnId == null ? null : String(turnId), models: new Set((Array.isArray(models) ? models : []).filter((m) => typeof m === 'string' && m)), inflight: new Set() });
      return { token, baseUrl: `http://127.0.0.1:${port}` };
    },
    revoke(token) {
      const had = dropToken(String(token || ''));
      if (tokens.size === 0) closeListener();
      return had;
    },
    revokeTurn(turnId) {
      const id = turnId == null ? null : String(turnId);
      for (const [t, rec] of [...tokens]) if (rec.turnId === id) dropToken(t);
      if (tokens.size === 0) closeListener();
    },
    tokenCount() { return tokens.size; },
    isListening() { return !!(server && server.listening); },
    async close() {
      for (const t of [...tokens.keys()]) dropToken(t);
      await closeListener();
    },
  };
  return api;
}

module.exports = { createKeyProxy };
