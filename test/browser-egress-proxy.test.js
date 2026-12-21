'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const http = require('http');
const { createFilteringProxy, classifyIp, isBlockedHost, pickTarget, parseAllowHosts } = require('../lib/browser-box/egress-proxy.js');

const PUBLIC = '93.184.216.34';

test('parseHostNets keeps only valid addr / addr/len items', () => {
  const { parseHostNets } = require('../lib/browser-box/egress-proxy.js');
  assert.deepStrictEqual(parseHostNets('203.0.113.0/24,,bogus,2001:db8::1'), ['203.0.113.0/24', '2001:db8::1']);
  assert.deepStrictEqual(parseHostNets('203.0.113.0/33,2001:db8::/129,1.2.3.4/x,198.51.100.1/32'), ['198.51.100.1/32']);
  assert.deepStrictEqual(parseHostNets(''), []);
  assert.deepStrictEqual(parseHostNets(undefined), []);
});

test('classifyIp: public addresses pass', () => {
  for (const ip of ['1.1.1.1', PUBLIC, '8.8.8.8', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '2606:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '2002:0808:0808::1']) {
    assert.strictEqual(classifyIp(ip), 'public', ip);
  }
});

test('classifyIp: every refused IPv4 range', () => {
  const bad = ['0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.100.100.100', '100.127.255.255', '127.0.0.1', '127.255.0.9',
    '169.254.169.254', '172.16.0.1', '172.17.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.77.1',
    '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.254', '255.255.255.255'];
  for (const ip of bad) assert.notStrictEqual(classifyIp(ip), 'public', ip);
});

test('classifyIp: every refused IPv6 range, including embedded IPv4', () => {
  const bad = ['::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:192.168.77.1', '64:ff9b::a00:1', '64:ff9b::10.0.0.1',
    '100::1', '2001:db8::1', '2001:0db8:ffff::1', 'fc00::1', 'fd00::1', 'fdab:cd00:ef12::1', 'fe80::1', 'fe80::1%eth0', 'febf::1', 'ff02::1', 'ff00::',
    '2002:0a00:0001::', '2002:7f00:1::', '2002:c0a8:101::', '::10.0.0.1', '5f00::1'];
  for (const ip of bad) assert.notStrictEqual(classifyIp(ip), 'public', ip);
  assert.match(classifyIp('::ffff:127.0.0.1'), /loopback/);
  assert.match(classifyIp('fdab:cd00:ef12::1'), /Tailscale/);
});

test('classifyIp: garbage is refused', () => {
  for (const x of ['', 'abc', '1.2.3', '1.2.3.256', '1.2.3.4.5', null, undefined, 42, '012.1.1.1x']) assert.notStrictEqual(classifyIp(x), 'public', String(x));
});

test('isBlockedHost: local-looking names refused, public names pass', () => {
  for (const h of ['localhost', 'LOCALHOST', 'a.localhost', 'printer.local', 'db.internal', 'nas.lan', 'x.home.arpa', 'box.tail1234.ts.net', 'intranet', 'localhost.', '0x7f.0.0.1', '127.1', '2130706433', '', 'a..b.com']) {
    assert.ok(isBlockedHost(h), h);
  }
  for (const h of ['example.com', 'www.example.co.uk', 'EXAMPLE.com.', 'localhost.example.com', 'internal.example.com', 'local.dev', '1.1.1.1', '2606:4700::1111', '[2606:4700::1111]']) {
    assert.strictEqual(isBlockedHost(h), null, h);
  }
});

test('pickTarget: DNS rebinding - first public address wins, private ones are dropped', async () => {
  const lookup = async () => [{ address: '10.0.0.5', family: 4 }, { address: PUBLIC, family: 4 }];
  assert.deepStrictEqual(await pickTarget('rebind.example.com', 443, { lookup }), { ip: PUBLIC, port: 443 });
});

test('pickTarget: only private answers -> refused', async () => {
  const r = await pickTarget('evil.example.com', 443, { lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  assert.ok(r.refused && !r.ip);
  const r6 = await pickTarget('evil.example.com', 443, { lookup: async () => [{ address: '::ffff:10.0.0.1', family: 6 }, { address: 'fdab:cd00:ef12::1', family: 6 }] });
  assert.ok(r6.refused);
});

test('pickTarget: literal IPs are checked the same way; names are never looked up for refused names or IPs', async () => {
  let looked = 0;
  const lookup = async () => { looked++; return [{ address: PUBLIC, family: 4 }]; };
  assert.deepStrictEqual(await pickTarget('1.1.1.1', 443, { lookup }), { ip: '1.1.1.1', port: 443 });
  assert.deepStrictEqual(await pickTarget('[2606:4700::1111]', 443, { lookup }), { ip: '2606:4700::1111', port: 443 });
  assert.ok((await pickTarget('127.0.0.1', 443, { lookup })).refused);
  assert.ok((await pickTarget('::1', 443, { lookup })).refused);
  assert.ok((await pickTarget('localhost', 443, { lookup })).refused);
  assert.ok((await pickTarget('foo.local', 443, { lookup })).refused);
  assert.strictEqual(looked, 0);
});

test('pickTarget: ports - default 80/443, ALLOW widens, BLOCK always wins', async () => {
  const lookup = async () => [{ address: PUBLIC, family: 4 }];
  assert.ok((await pickTarget('example.com', 22, { lookup })).refused);
  assert.ok((await pickTarget('example.com', 8080, { lookup })).refused);
  assert.ok((await pickTarget('example.com', 80, { lookup })).ip);
  assert.ok((await pickTarget('example.com', 8080, { lookup, allowPorts: '80,443,8080' })).ip);
  assert.ok((await pickTarget('example.com', 443, { lookup, blockPorts: '443' })).refused);
  assert.ok((await pickTarget('example.com', 8080, { lookup, allowPorts: [8080], blockPorts: [8080] })).refused);
});

test('pickTarget: lookup failure is reported as failed, not as a public target', async () => {
  const r = await pickTarget('nope.example.com', 443, { lookup: async () => { throw new Error('ENOTFOUND'); } });
  assert.ok(r.refused && r.failed);
});

// ---------- allow list ----------

test('parseAllowHosts keeps valid host / host:port items only', () => {
  assert.deepStrictEqual(
    parseAllowHosts('a.example.com, b.example.org:8443,93.184.216.1,bad_name,,c.example.com.'),
    ['a.example.com:443', 'b.example.org:8443', 'c.example.com:443']);
  assert.deepStrictEqual(parseAllowHosts(''), []);
  assert.deepStrictEqual(parseAllowHosts(undefined), []);
  assert.deepStrictEqual(parseAllowHosts('93.184.216.1, 2001:db8::1, [2001:db8::1]:8443, a.example.com:0, a.example.com:65536, a.example.com:80x, a..b.example.com, .a.example.com, a.example.com:'), []);
  assert.deepStrictEqual(parseAllowHosts('A.Example.Com. '), ['a.example.com:443']);
});

test('pickTarget: allow list - exact host+port only', async () => {
  const lookup = async () => [{ address: PUBLIC, family: 4 }];
  const allowHosts = ['a.example.com:443'];
  assert.deepStrictEqual(await pickTarget('a.example.com', 443, { lookup, allowHosts }), { ip: PUBLIC, port: 443 });
  const wrongPort = await pickTarget('a.example.com', 80, { lookup, allowPorts: '80,443', allowHosts });
  assert.ok(wrongPort.refused && /allow list/.test(wrongPort.refused));
  const otherHost = await pickTarget('b.example.com', 443, { lookup, allowHosts });
  assert.ok(otherHost.refused && /allow list/.test(otherHost.refused));
  const sub = await pickTarget('sub.a.example.com', 443, { lookup, allowHosts });
  assert.ok(sub.refused && /allow list/.test(sub.refused));
  const upper = await pickTarget('A.Example.Com.', 443, { lookup, allowHosts });
  assert.deepStrictEqual(upper, { ip: PUBLIC, port: 443 });
});

test('pickTarget: empty allow list behaves exactly as without the option', async () => {
  const lookup = async () => [{ address: PUBLIC, family: 4 }];
  for (const [host, port, extra] of [['a.example.com', 443, {}], ['b.example.com', 443, {}], ['a.example.com', 80, { allowPorts: '80,443' }], ['sub.a.example.com', 443, {}]]) {
    const without = await pickTarget(host, port, { lookup, ...extra });
    const withEmpty = await pickTarget(host, port, { lookup, allowHosts: [], ...extra });
    assert.deepStrictEqual(withEmpty, without, `${host}:${port}`);
  }
});

test('pickTarget: allow list does not widen allowPorts', async () => {
  const lookup = async () => [{ address: PUBLIC, family: 4 }];
  const r = await pickTarget('b.example.org', 8443, { lookup, allowHosts: ['b.example.org:8443'] });
  assert.ok(r.refused && /not allowed/.test(r.refused));
  const ok = await pickTarget('b.example.org', 8443, { lookup, allowPorts: '80,443,8443', allowHosts: ['b.example.org:8443'] });
  assert.deepStrictEqual(ok, { ip: PUBLIC, port: 8443 });
});

// ---------- real proxy on 127.0.0.1:0 ----------

async function startProxy(opts = {}) {
  const calls = [];
  const logs = [];
  const proxy = createFilteringProxy({
    lookup: opts.lookup || (async () => [{ address: PUBLIC, family: 4 }]),
    connect: (ip, port) => { calls.push({ ip, port }); return opts.connect ? opts.connect(ip, port) : net.connect(1, '127.0.0.1'); },
    log: (...a) => logs.push(a.join(' ')),
    allowPorts: opts.allowPorts, blockPorts: opts.blockPorts, allowHosts: opts.allowHosts,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  return { proxy, calls, logs, port: proxy.address().port, stop: () => { proxy.closeAll(); proxy.close(); } };
}

function raw(port, text, { until = 'end', ms = 3000 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = '';
    const timer = setTimeout(() => { s.destroy(); resolve(buf); }, ms);
    s.on('data', (d) => { buf += d; if (until !== 'end' && buf.includes(until)) { clearTimeout(timer); s.destroy(); resolve(buf); } });
    s.on('close', () => { clearTimeout(timer); resolve(buf); });
    s.on('error', () => {});
    s.write(text);
  });
}
const status = (txt) => Number((/^HTTP\/1\.\d (\d{3})/.exec(txt) || [])[1] || 0);

test('CONNECT to loopback / private / CGNAT / docker addresses -> 403 and no connect call', async () => {
  const p = await startProxy();
  try {
    for (const t of ['127.0.0.1:9999', '127.0.0.1:443', '192.168.77.1:443', '100.64.1.1:443', '172.17.0.1:443', '10.0.0.1:443', '169.254.169.254:80', '[::1]:443', '[::ffff:127.0.0.1]:443', 'localhost:443', 'box.ts.net:443']) {
      const out = await raw(p.port, `CONNECT ${t} HTTP/1.1\r\nHost: ${t}\r\n\r\n`);
      assert.strictEqual(status(out), 403, t + ' -> ' + out);
    }
    assert.strictEqual(p.calls.length, 0);
    assert.ok(p.logs.some((l) => /REFUSE 127\.0\.0\.1 9999/.test(l)));
  } finally { p.stop(); }
});

test('CONNECT: port 22 and a BLOCK_PORTS port are refused with no connect call', async () => {
  const p = await startProxy({ blockPorts: '8443', allowPorts: '80,443,8443' });
  try {
    assert.strictEqual(status(await raw(p.port, 'CONNECT example.com:22 HTTP/1.1\r\nHost: x\r\n\r\n')), 403);
    assert.strictEqual(status(await raw(p.port, 'CONNECT example.com:8443 HTTP/1.1\r\nHost: x\r\n\r\n')), 403);
    assert.strictEqual(p.calls.length, 0);
  } finally { p.stop(); }
});

test('CONNECT: malformed target -> 400', async () => {
  const p = await startProxy();
  try { assert.strictEqual(status(await raw(p.port, 'CONNECT example.com HTTP/1.1\r\nHost: x\r\n\r\n')), 400); } finally { p.stop(); }
});

test('CONNECT: rebinding lookup [10.0.0.5, public] connects to the public address only', async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const p = await startProxy({
    lookup: async () => [{ address: '10.0.0.5', family: 4 }, { address: PUBLIC, family: 4 }],
    connect: () => net.connect(echo.address().port, '127.0.0.1'),
  });
  try {
    const out = await raw(p.port, 'CONNECT rebind.example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n', { until: '\r\n\r\n' });
    assert.strictEqual(status(out), 200);
    assert.deepStrictEqual(p.calls, [{ ip: PUBLIC, port: 443 }]);
  } finally { p.stop(); echo.close(); }
});

test('CONNECT: allowed tunnel carries bytes both ways (data sent right after the headers too)', async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const p = await startProxy({ connect: () => net.connect(echo.address().port, '127.0.0.1') });
  try {
    const out = await raw(p.port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: x\r\n\r\nhello-tunnel', { until: 'hello-tunnel' });
    assert.strictEqual(status(out), 200);
    assert.ok(out.endsWith('hello-tunnel'));
    assert.deepStrictEqual(p.calls, [{ ip: PUBLIC, port: 443 }]);
    assert.ok(p.logs.some((l) => /ALLOW example\.com 443/.test(l)));
  } finally { p.stop(); echo.close(); }
});

test('CONNECT: only-private lookup answer -> 403, no connect call', async () => {
  const p = await startProxy({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  try {
    assert.strictEqual(status(await raw(p.port, 'CONNECT evil.example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n')), 403);
    assert.strictEqual(p.calls.length, 0);
  } finally { p.stop(); }
});

test('plain HTTP: absolute URI is forwarded to the pinned IP with Host: example.test, hop-by-hop and Proxy-* stripped', async () => {
  let seen = null;
  const up = http.createServer((req, res) => {
    seen = { method: req.method, url: req.url, headers: req.headers };
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Proxy-Authenticate': 'x', 'Keep-Alive': 'timeout=5', 'X-Up': '1' });
    res.end('hello from upstream');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const p = await startProxy({ connect: () => net.connect(up.address().port, '127.0.0.1') });
  try {
    const out = await raw(p.port, 'GET http://example.test/a/b?x=1 HTTP/1.1\r\nHost: example.test\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic eA==\r\nX-Keep: yes\r\nConnection: close\r\n\r\n');
    assert.strictEqual(status(out), 200, out);
    assert.match(out, /hello from upstream/);
    assert.match(out, /x-up: 1/i);
    assert.doesNotMatch(out, /proxy-authenticate/i);
    assert.doesNotMatch(out, /keep-alive:/i);
    assert.deepStrictEqual(p.calls, [{ ip: PUBLIC, port: 80 }]);
    assert.strictEqual(seen.method, 'GET');
    assert.strictEqual(seen.url, '/a/b?x=1');
    assert.strictEqual(seen.headers.host, 'example.test');
    assert.strictEqual(seen.headers['x-keep'], 'yes');
    assert.ok(!('proxy-connection' in seen.headers) && !('proxy-authorization' in seen.headers));
  } finally { p.stop(); up.close(); }
});

test('plain HTTP: POST body is streamed to the upstream; non-default port keeps host:port', async () => {
  let body = '', host = '';
  const up = http.createServer((req, res) => { host = req.headers.host; req.on('data', (d) => { body += d; }); req.on('end', () => res.end('ok')); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const p = await startProxy({ allowPorts: '80,443,8080', connect: () => net.connect(up.address().port, '127.0.0.1') });
  try {
    const out = await raw(p.port, 'POST http://example.test:8080/p HTTP/1.1\r\nHost: example.test:8080\r\nContent-Length: 5\r\nConnection: close\r\n\r\nabcde');
    assert.strictEqual(status(out), 200, out);
    assert.strictEqual(body, 'abcde');
    assert.strictEqual(host, 'example.test:8080');
    assert.deepStrictEqual(p.calls, [{ ip: PUBLIC, port: 8080 }]);
  } finally { p.stop(); up.close(); }
});

test('plain HTTP: private targets, rebinding to private, bad ports -> 403 and no connect call', async () => {
  const p = await startProxy({ lookup: async (h) => (h === 'rebind.test' ? [{ address: '192.168.0.9', family: 4 }] : [{ address: PUBLIC, family: 4 }]) });
  try {
    for (const u of ['http://127.0.0.1/', 'http://10.1.2.3/x', 'http://[::1]/', 'http://localhost/', 'http://rebind.test/', 'http://example.test:22/', 'http://169.254.169.254/latest/meta-data/']) {
      const out = await raw(p.port, `GET ${u} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert.strictEqual(status(out), 403, u + ' -> ' + out);
    }
    assert.strictEqual(p.calls.length, 0);
  } finally { p.stop(); }
});

test('plain HTTP: relative URI -> 400', async () => {
  const p = await startProxy();
  try {
    assert.strictEqual(status(await raw(p.port, 'GET /relative HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n')), 400);
    assert.strictEqual(p.calls.length, 0);
  } finally { p.stop(); }
});

test('plain HTTP: file:// and ftp:// absolute URIs -> 400', async () => {
  const p = await startProxy();
  try {
    for (const u of ['file:///etc/passwd', 'ftp://example.test/x', 'gopher://example.test/', 'https://example.test/']) {
      assert.strictEqual(status(await raw(p.port, `GET ${u} HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n`)), 400, u);
    }
    assert.strictEqual(p.calls.length, 0);
  } finally { p.stop(); }
});

test('upstream that cannot be reached -> 502, not a hang', async () => {
  const p = await startProxy({ connect: () => net.connect(1, '127.0.0.1') });   // port 1: connection refused
  try {
    assert.strictEqual(status(await raw(p.port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n')), 502);
    assert.strictEqual(status(await raw(p.port, 'GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n')), 502);
  } finally { p.stop(); }
});

test('logs never contain headers or bodies', async () => {
  const p = await startProxy();
  try {
    await raw(p.port, 'GET http://127.0.0.1/ HTTP/1.1\r\nHost: x\r\nCookie: secret-cookie\r\nConnection: close\r\n\r\n');
    assert.ok(p.logs.length >= 1);
    assert.ok(!p.logs.join('\n').includes('secret-cookie'));
  } finally { p.stop(); }
});

test('createFilteringProxy: allow list - refused CONNECT and plain HTTP get 403 with the reason logged', async () => {
  const p = await startProxy({ allowHosts: ['a.example.com:443'] });
  try {
    assert.strictEqual(status(await raw(p.port, 'CONNECT b.example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n')), 403);
    assert.strictEqual(status(await raw(p.port, 'CONNECT sub.a.example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n')), 403);
    assert.strictEqual(status(await raw(p.port, 'CONNECT a.example.com:80 HTTP/1.1\r\nHost: x\r\n\r\n')), 403);   // not the listed port (80 fails the port check first anyway)
    assert.strictEqual(status(await raw(p.port, 'GET http://b.example.com/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')), 403);
    assert.strictEqual(p.calls.length, 0);
    assert.ok(p.logs.some((l) => /REFUSE b\.example\.com 443 .*allow list/.test(l)));
    assert.ok(p.logs.some((l) => /REFUSE sub\.a\.example\.com 443 .*allow list/.test(l)));
  } finally { p.stop(); }
});

// ---------- this computer and its connected networks ----------
const { createHostGuard } = require('../lib/browser-box/egress-proxy.js');
const fakeIfs = (...entries) => () => ({ eth0: entries });
const v4If = (address, cidr) => ({ address, netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr });
const v6If = (address, cidr) => ({ address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false, cidr });

test('host guard: public IPv4 on an interface refuses itself and its network', async () => {
  const opts = { getInterfaces: fakeIfs(v4If('203.0.113.10', '203.0.113.10/24')), readRoute: () => '' };
  for (const ip of ['203.0.113.10', '203.0.113.99']) {
    const r = await pickTarget(ip, 443, opts);
    assert.ok(r.refused, ip);
  }
  const g = createHostGuard({ getInterfaces: fakeIfs(v4If('203.0.113.10', '203.0.113.10/24')), readRoute: () => '' });
  assert.match(g.contains('203.0.113.99'), /this computer or its local network/);
  assert.strictEqual(g.contains('198.51.100.5'), null);
});

test('host guard: public-range addresses are allowed by pickTarget only outside the host prefixes (public stand-ins)', async () => {
  // 93.184.216.0/24 plays the role of a LAN that uses public space
  const opts = { getInterfaces: fakeIfs(v4If('93.184.216.10', '93.184.216.10/24')), readRoute: () => '' };
  assert.match((await pickTarget('93.184.216.34', 443, opts)).refused, /this computer/);
  assert.deepStrictEqual(await pickTarget('93.184.217.34', 443, opts), { ip: '93.184.217.34', port: 443 });
  const viaLookup = await pickTarget('example.com', 443, { ...opts, lookup: async () => [{ address: '93.184.216.10', family: 4 }] });
  assert.ok(viaLookup.refused && !viaLookup.ip);
});

test('host guard: public IPv6 prefix math', () => {
  const g = createHostGuard({ getInterfaces: fakeIfs(v6If('2001:db8:abcd::5', '2001:db8:abcd::5/64')), readRoute: () => '' });
  assert.ok(g.contains('2001:db8:abcd::77'));
  assert.ok(g.contains('2001:db8:abcd::5'));
  assert.strictEqual(g.contains('2001:db8:ffff::1'), null);
  assert.strictEqual(g.contains('2001:db8:abcd:1::1'), null);
  const g2 = createHostGuard({ getInterfaces: fakeIfs({ address: '2606:4700:1:2::9', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6' }), readRoute: () => '' });   // netmask only, no cidr
  assert.ok(g2.contains('2606:4700:1:2::1111'));
  assert.strictEqual(g2.contains('2606:4700:1:3::1'), null);
});

test('host guard: IPv6 host prefix is enforced by pickTarget', async () => {
  const opts = { getInterfaces: fakeIfs(v6If('2606:4700:1:2::9', '2606:4700:1:2::9/64')), readRoute: () => '' };
  assert.ok((await pickTarget('2606:4700:1:2::77', 443, opts)).refused);
  assert.ok((await pickTarget('[2606:4700:1:2::77]', 443, opts)).refused);
  assert.ok((await pickTarget('::ffff:8.8.8.8', 443, { ...opts, getInterfaces: fakeIfs(v4If('8.8.8.8', '8.8.8.8/24')) })).refused);   // mapped form of a host address
  assert.ok((await pickTarget('2606:4700:1:3::1', 443, opts)).ip);
});

test('host guard: refresh picks up a changed interface list', () => {
  let ifs = {};
  const g = createHostGuard({ getInterfaces: () => ifs, readRoute: () => '' });
  assert.strictEqual(g.contains('203.0.113.99'), null);
  ifs = { eth0: [v4If('203.0.113.10', '203.0.113.10/24')] };
  assert.strictEqual(g.contains('203.0.113.99'), null);   // not yet refreshed
  g.refresh();
  assert.ok(g.contains('203.0.113.99'));
  ifs = {};
  g.refresh();
  assert.strictEqual(g.contains('203.0.113.99'), null);
});

test('host guard: createFilteringProxy exposes a refreshing guard, default gateway and extra networks are included', () => {
  let ifs = {};
  const srv = createFilteringProxy({
    getInterfaces: () => ifs,
    readRoute: () => 'Iface\tDestination\tGateway\tFlags\nbr0\t00000000\t0100FFC6\t0003\nbr0\t0000FFC6\t00000000\t0001\n',   // gateway 198.255.0.1 (little-endian hex)
    extraHostNetworks: ['203.0.113.64/26'],
    refreshMs: 20,
  });
  assert.ok(srv.hostGuard.contains('198.255.0.1'));
  assert.strictEqual(srv.hostGuard.contains('198.255.0.2'), null);
  assert.ok(srv.hostGuard.contains('203.0.113.100'));
  assert.strictEqual(srv.hostGuard.contains('203.0.113.200'), null);
  ifs = { eth0: [v4If('192.0.2.10', '192.0.2.10/24')] };
  return new Promise((resolve) => setTimeout(() => {   // the timer refreshes by itself (and is unref'd, so it cannot hold the process open)
    assert.ok(srv.hostGuard.contains('192.0.2.77'));
    resolve();
  }, 60));
});

test('classifyIp: embedded IPv4 forms follow the IPv4 rules', () => {
  for (const ip of ['::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:0a00:0001::', '::10.0.0.1', '64:ff9b:1::1', '64:ff9b:1:ffff::a00:1', '2002:c0a8:4d01::']) {
    assert.notStrictEqual(classifyIp(ip), 'public', ip);
  }
  assert.strictEqual(classifyIp('64:ff9b::cb00:7105'), classifyIp('203.0.113.5') === 'public' ? 'public' : classifyIp('64:ff9b::cb00:7105'));
  assert.match(classifyIp('64:ff9b::cb00:7105'), /documentation 203\.0\.113\.0\/24/);
  assert.strictEqual(classifyIp('64:ff9b::808:808'), 'public');
});
