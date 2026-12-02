'use strict';
// Unit tests for /tmp/chisel-key/lib/key-proxy.js — the loopback proxy that holds the Anthropic API key.
// Node built-ins only (node:test, node:assert, node:http). No real API key: the stand-in is 'sk-ant-standin-0000'.
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { createKeyProxy } = require('/tmp/chisel-key/lib/key-proxy.js');

const KEY = 'sk-ant-standin-0000';

// --- stand-in upstream -------------------------------------------------------
// Records every request (method, url, headers, body). For /v1/messages answers a
// short text/event-stream body with two `data:` lines; otherwise 200 JSON {ok:true}.
// When holdMessages is true, /v1/messages writes headers and never ends (for the abort test).
function startUpstream(opts = {}) {
  const holdMessages = !!opts.holdMessages;
  const requests = [];   // { method, url, headers, body }
  const reqObjs = [];    // the IncomingMessage objects (to observe 'close')
  const server = http.createServer((req, res) => {
    const rec = { method: req.method, url: req.url, headers: req.headers, body: '' };
    requests.push(rec);
    reqObjs.push(req);
    req.on('data', (c) => { rec.body += c; });
    if (req.url === '/v1/messages') {
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (holdMessages) return;          // write headers, never end
        res.write('data: {"type":"message_start","id":"m1"}\n\n');
        res.write('data: {"type":"message_stop"}\n\n');
        res.end();
      });
      return;
    }
    req.on('end', () => {
      const body = JSON.stringify({ ok: true });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, requests, reqObjs, port: server.address().port, sawClose: false });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* gone */ }
    server.close(() => resolve());
    const t = setTimeout(resolve, 500);
    if (typeof t.unref === 'function') t.unref();
  });
}

// --- client request helper ---------------------------------------------------
// Returns the ClientRequest; `req.done` resolves to { status, headers, body } when the response ends.
// For the abort test you can `req.destroy()` and ignore req.done (attach .catch first).
function client(port, { method = 'POST', path = '/v1/messages', headers = {}, body = '' } = {}) {
  let resolveDone, rejectDone;
  const done = new Promise((r, j) => { resolveDone = r; rejectDone = j; });
  const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolveDone({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    res.on('error', (e) => rejectDone(e));
  });
  req.on('error', (e) => rejectDone(e));
  req.done = done;
  if (body) req.write(body);
  req.end();
  return req;
}

function makeProxy(up, extra = {}, { enabled = true, gate = null } = {}) {
  return createKeyProxy(Object.assign({
    getKey: () => KEY,
    enabled: () => enabled,
    gate: () => gate,
    upstream: 'http://127.0.0.1:' + up.port,
  }, extra));
}

function portOf(baseUrl) { return Number(new URL(baseUrl).port); }

function sleep(ms) { return new Promise((r) => { setTimeout(r, ms); }); }

// A fully scriptable stand-in upstream: records requests (method, url, headers, body) and calls
// handler(req, res, rec) when the body ends. For tests that need a specific /v1/messages body
// (a JSON body with usage, a custom event stream, ...).
function startCustomUpstream(handler) {
  const requests = [];   // { method, url, headers, body }
  const reqObjs = [];    // the IncomingMessage objects
  const server = http.createServer((req, res) => {
    const rec = { method: req.method, url: req.url, headers: req.headers, body: '' };
    requests.push(rec);
    reqObjs.push(req);
    req.on('data', (c) => { rec.body += c; });
    req.on('end', () => handler(req, res, rec));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, requests, reqObjs, port: server.address().port });
    });
  });
}

// Like client() but you write()/end() the body yourself (for the mid-upload tests).
function manualClient(port, { method = 'POST', path = '/v1/messages', headers = {} } = {}) {
  let resolveDone, rejectDone;
  const done = new Promise((r, j) => { resolveDone = r; rejectDone = j; });
  const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolveDone({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    res.on('error', (e) => rejectDone(e));
  });
  req.on('error', (e) => rejectDone(e));
  req.done = done;
  return req;
}

// --- tests -------------------------------------------------------------------

test('1. issue() returns a 64-hex token, a loopback baseUrl, and isListening() is true', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  assert.match(token, /^[0-9a-f]{64}$/, 'token must be 64 hex chars: ' + token);
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/, 'baseUrl must be a loopback http URL: ' + baseUrl);
  assert.strictEqual(proxy.isListening(), true, 'isListening() should be true after issue');
  await proxy.close();
  await closeServer(up.server);
});

test('2. POST /v1/messages is forwarded with the real key; client gets upstream status and body', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main', 'm-small'] });
  const req = client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  });
  const res = await req.done;
  const seen = up.requests.find((r) => r.url === '/v1/messages');
  assert.ok(seen, 'upstream should have seen the /v1/messages request');
  assert.strictEqual(seen.headers['x-api-key'], KEY, 'upstream must see the real key in x-api-key');
  assert.strictEqual(res.status, 200, 'client should get the upstream status');
  assert.match(res.body, /data:/, 'client should get the upstream SSE body');
  await proxy.close();
  await closeServer(up.server);
});

test('3. forwarded upstream headers: only the allow-list + real key, never authorization/cookie/x-forwarded-*/token', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const req = client(portOf(baseUrl), {
    headers: {
      'x-api-key': token,
      'content-type': 'application/json',
      'authorization': 'Bearer zzz',
      'cookie': 'a=b',
      'x-forwarded-for': '1.2.3.4',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'x',
    },
    body: JSON.stringify({ model: 'm-main' }),
  });
  const res = await req.done;
  const seen = up.requests.find((r) => r.url === '/v1/messages');
  assert.ok(seen, 'upstream should have seen the request');
  assert.strictEqual(seen.headers['anthropic-version'], '2023-06-01');
  assert.strictEqual(seen.headers['anthropic-beta'], 'x');
  assert.strictEqual(seen.headers['authorization'], undefined, 'must not forward authorization');
  assert.strictEqual(seen.headers['cookie'], undefined, 'must not forward cookie');
  assert.strictEqual(seen.headers['x-forwarded-for'], undefined, 'must not forward x-forwarded-for');
  for (const [name, v] of Object.entries(seen.headers)) {
    const s = Array.isArray(v) ? v.join(',') : String(v);
    assert.ok(!s.includes(token), 'upstream header ' + name + ' contains the client token');
  }
  assert.strictEqual(res.status, 200);
  await proxy.close();
  await closeServer(up.server);
});

test('4. Authorization: Bearer <token> (no x-api-key) is accepted too', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const req = client(portOf(baseUrl), {
    headers: { 'authorization': 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  });
  const res = await req.done;
  const seen = up.requests.find((r) => r.url === '/v1/messages');
  assert.ok(seen, 'upstream should have seen the request');
  assert.strictEqual(seen.headers['x-api-key'], KEY, 'Bearer token must be swapped for the real key');
  assert.strictEqual(res.status, 200);
  await proxy.close();
  await closeServer(up.server);
});

test('5. wrong token -> 401; no token -> 401; nothing reaches upstream', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const port = portOf(baseUrl);
  const r1 = await client(port, {
    headers: { 'x-api-key': 'f'.repeat(64), 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(r1.status, 401, 'wrong token must give 401');
  const r2 = await client(port, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(r2.status, 401, 'missing token must give 401');
  assert.strictEqual(up.requests.length, 0, 'nothing should reach upstream');
  await proxy.close();
  await closeServer(up.server);
});

test('6. model not in the token list -> 403; non-JSON body -> 400', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main', 'm-small'] });
  const port = portOf(baseUrl);
  const r1 = await client(port, {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-other' }),
  }).done;
  assert.strictEqual(r1.status, 403, 'model not in the list must give 403');
  const r2 = await client(port, {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: 'this is not json',
  }).done;
  assert.strictEqual(r2.status, 400, 'non-JSON body must give 400');
  assert.strictEqual(up.requests.length, 0, 'nothing should reach upstream');
  await proxy.close();
  await closeServer(up.server);
});

test('7. GET /v1/messages -> 404; POST /v1/models -> 404; POST /v1/messages/count_tokens -> forwarded', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const port = portOf(baseUrl);
  const h = { 'x-api-key': token, 'content-type': 'application/json' };
  const rGet = await client(port, { method: 'GET', path: '/v1/messages', headers: h }).done;
  assert.strictEqual(rGet.status, 404, 'GET /v1/messages must give 404');
  const rModels = await client(port, { path: '/v1/models', headers: h, body: '{}' }).done;
  assert.strictEqual(rModels.status, 404, 'POST /v1/models must give 404');
  const rCT = await client(port, { path: '/v1/messages/count_tokens', headers: h, body: JSON.stringify({ model: 'm-main' }) }).done;
  assert.strictEqual(rCT.status, 200, 'POST /v1/messages/count_tokens must be forwarded');
  const seen = up.requests.find((r) => r.url === '/v1/messages/count_tokens');
  assert.ok(seen, 'upstream should have seen count_tokens');
  assert.strictEqual(seen.headers['x-api-key'], KEY);
  await proxy.close();
  await closeServer(up.server);
});

test('8. enabled() false -> 403', async () => {
  const up = await startUpstream();
  let enabledFlag = false;
  const proxy = createKeyProxy({
    getKey: () => KEY,
    enabled: () => enabledFlag,
    gate: () => null,
    upstream: 'http://127.0.0.1:' + up.port,
  });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const res = await client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(res.status, 403, 'enabled() false must give 403');
  assert.strictEqual(up.requests.length, 0, 'nothing should reach upstream');
  await proxy.close();
  await closeServer(up.server);
});

test('9. gate() refusal -> 429 with the refusal sentence; nothing reaches upstream', async () => {
  const up = await startUpstream();
  const proxy = createKeyProxy({
    getKey: () => KEY,
    enabled: () => true,
    gate: () => 'Monthly cap reached.',
    upstream: 'http://127.0.0.1:' + up.port,
  });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const res = await client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(res.status, 429, 'gate() refusal must give 429');
  assert.ok(res.body.includes('Monthly cap reached.'), '429 body must contain the refusal sentence: ' + res.body);
  assert.strictEqual(up.requests.length, 0, 'nothing should reach upstream');
  await proxy.close();
  await closeServer(up.server);
});

test('10. body larger than maxBodyBytes -> 413', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up, { maxBodyBytes: 1000 });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const bigBody = JSON.stringify({ model: 'm-main', pad: 'x'.repeat(5000) });
  assert.ok(bigBody.length > 1000, 'sanity: body is over the cap');
  const res = await client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: bigBody,
  }).done;
  assert.strictEqual(res.status, 413, 'oversized body must give 413');
  assert.strictEqual(up.requests.length, 0, 'nothing should reach upstream');
  await proxy.close();
  await closeServer(up.server);
});

test('11. revoke(token) stops it; after the last token is revoked isListening() is false', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const a = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const b = await proxy.issue({ turnId: 't2', models: ['m-main'] });
  proxy.revoke(a.token);
  assert.strictEqual(proxy.isListening(), true, 'still listening while another token remains');
  const res = await client(portOf(a.baseUrl), {
    headers: { 'x-api-key': a.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(res.status, 401, 'revoked token must give 401');
  proxy.revoke(b.token);
  assert.strictEqual(proxy.isListening(), false, 'no tokens left -> isListening() false');
  await proxy.close();
  await closeServer(up.server);
});

test('12. two turns: revokeTurn(t1) revokes t1 only; t2 still forwards', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up);
  const t1 = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const t2 = await proxy.issue({ turnId: 't2', models: ['m-main'] });
  proxy.revokeTurn('t1');
  const port = portOf(t2.baseUrl);
  const r1 = await client(port, {
    headers: { 'x-api-key': t1.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(r1.status, 401, 't1 token must be revoked');
  const r2 = await client(port, {
    headers: { 'x-api-key': t2.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(r2.status, 200, 't2 token must still be forwarded');
  const seen = up.requests.find((r) => r.url === '/v1/messages');
  assert.ok(seen, 'upstream should have seen t2 request');
  assert.strictEqual(seen.headers['x-api-key'], KEY);
  await proxy.close();
  await closeServer(up.server);
});

test('13. no response or error body ever contains the real key or a token', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up, { maxBodyBytes: 1000 });
  const p = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const port = portOf(p.baseUrl);
  const heads = { 'x-api-key': p.token, 'content-type': 'application/json' };
  const bodies = [];
  const collect = async (req) => { const r = await req.done; bodies.push(r.body); return r; };

  await collect(client(port, { headers: heads, body: JSON.stringify({ model: 'm-main' }) }));            // 200
  await collect(client(port, { headers: { 'x-api-key': 'f'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm-main' }) })); // 401
  await collect(client(port, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm-main' }) }));                            // 401
  await collect(client(port, { headers: heads, body: JSON.stringify({ model: 'nope' }) }));                 // 403
  await collect(client(port, { headers: heads, body: 'not json' }));                                         // 400
  await collect(client(port, { method: 'GET', path: '/v1/messages', headers: heads }));                      // 404
  await collect(client(port, { headers: heads, body: 'y'.repeat(5000) }));                                   // 413

  // a 429 body from a gate-refusing proxy
  const up2 = await startUpstream();
  const proxy2 = createKeyProxy({
    getKey: () => KEY,
    enabled: () => true,
    gate: () => 'Monthly cap reached.',
    upstream: 'http://127.0.0.1:' + up2.port,
  });
  const p2 = await proxy2.issue({ turnId: 't1', models: ['m-main'] });
  const r429 = await client(portOf(p2.baseUrl), {
    headers: { 'x-api-key': p2.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  bodies.push(r429.body);

  const tokens = [p.token, p2.token];
  for (const b of bodies) {
    assert.ok(!b.includes(KEY), 'a response body contains the real key: ' + b);
    for (const t of tokens) assert.ok(!b.includes(t), 'a response body contains a token: ' + b);
  }
  await proxy.close();
  await proxy2.close();
  await closeServer(up.server);
  await closeServer(up2.server);
});

test('14. client abort destroys the in-flight upstream request', async () => {
  const up = await startUpstream({ holdMessages: true });
  const proxy = makeProxy(up);
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const req = client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  });
  req.done.catch(() => {});   // the response never ends; swallow the rejection on destroy

  // give the proxy time to forward and the upstream time to write headers (then hold open)
  await new Promise((r) => setTimeout(r, 100));
  req.destroy();

  // the upstream server's request object must emit 'close' (aborted) within 1 s
  const closed = await new Promise((resolve) => {
    const finish = (ok) => { clearTimeout(timer); resolve(ok); };
    const timer = setTimeout(() => finish(up.sawClose), 1000);
    const check = () => { if (up.sawClose) finish(true); };
    for (const r of up.reqObjs) {
      if (r.closed) { up.sawClose = true; }
      r.on('close', () => { up.sawClose = true; check(); });
    }
    if (up.sawClose) finish(true);
    else if (up.reqObjs.length === 0) finish(false);
  });
  assert.strictEqual(closed, true, 'the upstream request object should have emitted close (aborted) after the client aborted');
  await proxy.close();
  await closeServer(up.server);
});

test('15. JSON booking: book() called once with the JSON usage and complete true', async () => {
  const bookings = [];
  const up = await startCustomUpstream((req, res, rec) => {
    const body = JSON.stringify({ usage: { input_tokens: 11, output_tokens: 7 } });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  const proxy = makeProxy(up, { book: (info) => { bookings.push(info); } });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const res = await client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(res.status, 200);
  assert.strictEqual(bookings.length, 1, 'book must be called exactly once');
  assert.strictEqual(bookings[0].model, 'm-main');
  assert.strictEqual(bookings[0].turnId, 't1');
  assert.strictEqual(bookings[0].usage.input_tokens, 11);
  assert.strictEqual(bookings[0].usage.output_tokens, 7);
  assert.strictEqual(bookings[0].complete, true);
  await proxy.close();
  await closeServer(up.server);
});

test('16. SSE booking: book() gets the streamed usage once; the client still gets the whole stream', async () => {
  const bookings = [];
  const stream =
    'event: message_start\n' +
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":3}}}\n\n' +
    'event: message_delta\n' +
    'data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n' +
    'event: message_stop\n' +
    'data: {"type":"message_stop"}\n\n';
  const up = await startCustomUpstream((req, res, rec) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(stream);
  });
  const proxy = makeProxy(up, { book: (info) => { bookings.push(info); } });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const res = await client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body, stream, 'the client must receive the whole stream unchanged');
  assert.strictEqual(bookings.length, 1, 'book must be called exactly once');
  assert.strictEqual(bookings[0].model, 'm-main');
  assert.strictEqual(bookings[0].turnId, 't1');
  assert.strictEqual(bookings[0].usage.input_tokens, 10);
  assert.strictEqual(bookings[0].usage.cache_read_input_tokens, 3);
  assert.strictEqual(bookings[0].usage.output_tokens, 5);
  assert.strictEqual(bookings[0].complete, true);
  await proxy.close();
  await closeServer(up.server);
});

test('17. count_tokens is forwarded but book() is not called', async () => {
  const bookings = [];
  const up = await startUpstream();
  const proxy = makeProxy(up, { book: (info) => { bookings.push(info); } });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const res = await client(portOf(baseUrl), {
    path: '/v1/messages/count_tokens',
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(res.status, 200, 'count_tokens must be forwarded');
  const seen = up.requests.find((r) => r.url === '/v1/messages/count_tokens');
  assert.ok(seen, 'upstream should have seen count_tokens');
  assert.strictEqual(bookings.length, 0, 'book must not be called for count_tokens');
  await proxy.close();
  await closeServer(up.server);
});

test('18. enabled flips off during the upload: 403, nothing reaches upstream', async () => {
  const up = await startUpstream();
  let on = true;
  const proxy = createKeyProxy({
    getKey: () => KEY,
    enabled: () => on,
    gate: () => null,
    upstream: 'http://127.0.0.1:' + up.port,
  });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const body = JSON.stringify({ model: 'm-main' });
  const req = manualClient(portOf(baseUrl), { headers: { 'x-api-key': token, 'content-type': 'application/json' } });
  req.write(body.slice(0, Math.floor(body.length / 2)));
  await sleep(50);              // the proxy has accepted the request and is reading the body
  on = false;                  // the fallback is switched off mid-upload
  req.write(body.slice(Math.floor(body.length / 2)));
  req.end();
  const res = await req.done;
  assert.strictEqual(res.status, 403, 'a disabled fallback must give 403 even when it was on when the request started');
  assert.strictEqual(up.requests.length, 0, 'nothing should reach upstream');
  await proxy.close();
  await closeServer(up.server);
});

test('19. gate() throws: 503, nothing reaches upstream', async () => {
  const up = await startUpstream();
  const proxy = createKeyProxy({
    getKey: () => KEY,
    enabled: () => true,
    gate: () => { throw new Error('x'); },
    upstream: 'http://127.0.0.1:' + up.port,
  });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const res = await client(portOf(baseUrl), {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-main' }),
  }).done;
  assert.strictEqual(res.status, 503, 'a throwing gate() must give 503');
  assert.strictEqual(up.requests.length, 0, 'nothing should reach upstream');
  await proxy.close();
  await closeServer(up.server);
});

test('20. maxInFlightPerToken: slot taken before the body; B gets 429 at once; slot released on completion', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up, { maxInFlightPerToken: 1 });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const port = portOf(baseUrl);
  const body = JSON.stringify({ model: 'm-main' });
  const half = Math.floor(body.length / 2);

  // A: start the request and upload only half of the body (the slot is already taken)
  const reqA = manualClient(port, { headers: { 'x-api-key': token, 'content-type': 'application/json' } });
  reqA.write(body.slice(0, half));
  await sleep(50);

  // B: same token, full body -> 429 at once, while A is still uploading
  const resB = await client(port, {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body,
  }).done;
  assert.strictEqual(resB.status, 429, 'B must get 429 while A is still uploading');

  // A: finish the upload -> forwarded normally
  reqA.write(body.slice(half));
  reqA.end();
  const resA = await reqA.done;
  assert.strictEqual(resA.status, 200, 'A must be forwarded once the upload ends');

  // C: the slot is released again -> success
  const resC = await client(port, {
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body,
  }).done;
  assert.strictEqual(resC.status, 200, 'C must succeed once A has finished and released the slot');
  await proxy.close();
  await closeServer(up.server);
});

test('21. a rejected request (403 wrong model) releases its slot', async () => {
  const up = await startUpstream();
  const proxy = makeProxy(up, { maxInFlightPerToken: 1 });
  const { token, baseUrl } = await proxy.issue({ turnId: 't1', models: ['m-main'] });
  const port = portOf(baseUrl);
  const heads = { 'x-api-key': token, 'content-type': 'application/json' };
  const r1 = await client(port, { headers: heads, body: JSON.stringify({ model: 'm-nope' }) }).done;
  assert.strictEqual(r1.status, 403, 'first wrong-model request must give 403');
  const r2 = await client(port, { headers: heads, body: JSON.stringify({ model: 'm-nope' }) }).done;
  assert.strictEqual(r2.status, 403, 'second wrong-model request must give 403 (the slot was released)');
  const r3 = await client(port, { headers: heads, body: JSON.stringify({ model: 'm-main' }) }).done;
  assert.strictEqual(r3.status, 200, 'a good request must succeed afterwards');
  await proxy.close();
  await closeServer(up.server);
});
