'use strict';
// The Codex box egress proxy on 127.0.0.1:0 with a fake upstream: no real network.
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { createProxy, decide, hostAllowed } = require('../lib/net/codex-box/egress-proxy');

async function withProxy(fn) {
  const upstreamCalls = [];
  const connect = (host, port) => {   // a fake upstream: an in-process echo server
    upstreamCalls.push([host, port]);
    const s = net.connect(echoPort, '127.0.0.1');
    return s;
  };
  const echo = net.createServer((c) => c.on('data', (d) => c.write('echo:' + d)));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  var echoPort = echo.address().port;
  const logs = [];
  const proxy = createProxy({ connect, log: (d, h, p) => logs.push(`${d} ${h}:${p}`) });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try { await fn({ port: proxy.address().port, upstreamCalls, logs }); }
  finally { proxy.closeAll(); proxy.close(); echo.close(); }
}

function connectLine(port, target, after = null) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = '';
    s.on('connect', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.on('data', (d) => {
      buf += d;
      if (after && /\r\n\r\n/.test(buf) && buf.startsWith('HTTP/1.1 200') && !s._sent) { s._sent = true; s.write(after); }
      if (after && /echo:/.test(buf)) s.end();
    });
    s.on('close', () => resolve(buf));
    s.on('error', () => resolve(buf));
    setTimeout(() => s.destroy(), 3000).unref();
  });
}

test('allowed hosts on 443 are connected and bytes flow through', async () => {
  await withProxy(async ({ port, upstreamCalls }) => {
    for (const h of ['api.openai.com', 'chatgpt.com', 'auth.openai.com', 'x.y.openai.com', 'ab.chatgpt.com']) {
      const r = await connectLine(port, `${h}:443`, 'ping');
      assert.match(r, /^HTTP\/1\.1 200 Connection Established/, h);
      assert.match(r, /echo:ping/, h);
    }
    assert.strictEqual(upstreamCalls.length, 5);
    assert.deepStrictEqual(upstreamCalls[0], ['api.openai.com', 443]);
  });
});

test('everything else is refused with 403 and never reaches the upstream', async () => {
  await withProxy(async ({ port, upstreamCalls, logs }) => {
    for (const t of ['example.com:443', 'api.openai.com:80', 'api.openai.com:22', 'openai.com.evil.com:443', 'evilopenai.com:443', 'notchatgpt.com:443',
      '1.2.3.4:443', '[::1]:443', 'localhost:443', 'api.openai.com', 'api.openai.com:0443x', '..openai.com:443', 'x..openai.com:443']) {
      const r = await connectLine(port, t);
      assert.match(r, /^HTTP\/1\.1 403/, t);
    }
    assert.strictEqual(upstreamCalls.length, 0);
    assert.ok(logs.every((l) => l.startsWith('DENY')));
  });
});

test('a plain HTTP request (not CONNECT) is refused', async () => {
  await withProxy(async ({ port, upstreamCalls }) => {
    const r = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1'); let b = '';
      s.on('connect', () => s.write('GET http://api.openai.com/ HTTP/1.1\r\nHost: api.openai.com\r\n\r\n'));
      s.on('data', (d) => { b += d; }); s.on('close', () => resolve(b)); setTimeout(() => s.destroy(), 2000).unref();
    });
    assert.match(r, /^HTTP\/1\.1 403/);
    assert.strictEqual(upstreamCalls.length, 0);
  });
});

test('decide / hostAllowed: bare suffix and look-alikes are not allowed; case and trailing dot are normalised', () => {
  assert.strictEqual(hostAllowed('openai.com'), false);
  assert.strictEqual(hostAllowed('a.openai.com'), true);
  assert.strictEqual(hostAllowed('chatgpt.com'), true);
  assert.strictEqual(hostAllowed('evil-chatgpt.com'), false);
  assert.strictEqual(decide('API.OpenAI.com.:443').ok, true);
  assert.strictEqual(decide('api.openai.com:443 ').ok, false);
  assert.strictEqual(decide('api.openai.com:8443').why, 'port');
  assert.strictEqual(decide('example.com:443').why, 'host');
});
