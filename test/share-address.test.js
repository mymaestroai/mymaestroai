'use strict';
// lib/share-address: which address other people should open for an invite link. Everything is injected (the Tailscale program, the clock);
// no command is run and no network is touched. The lib/ tree is loaded from a throwaway copy (test/helpers/isolated-install.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall, REAL } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('share-addr-');
const L = (m) => require(path.join(inst.lib, m));
const { shareAddresses, cleanPublicUrl, createTailscaleLookup, readServe, listensOnTailscale } = L('share-address');
const { createInstallFacts } = L('install-facts');
const { parseTailscaleServe } = L('security-check');

const PORT = 9999;
const req = (host, extra = {}) => ({ headers: { host, ...(extra.headers || {}) }, socket: { remoteAddress: extra.peer || '127.0.0.1', encrypted: !!extra.encrypted } });
const loop = () => req(`localhost:${PORT}`);
const tsLookup = (over = {}) => async () => ({ ok: true, host: 'hub.example.ts.net', ips: ['100.101.102.103'], serves: [], ...over });
const noTs = async () => ({ ok: false, host: '', ips: [], serves: [] });
const SERVE = [{ url: 'https://hub.example.ts.net', port: PORT }];

test('the setting wins: first, with the request address after it', async () => {
  const a = await shareAddresses({ req: req('hub.lan:9999'), publicUrl: 'https://maestro.example.ts.net', port: PORT, bindHost: '127.0.0.1', tailscale: tsLookup({ serves: SERVE }) });
  assert.equal(a.localOnly, false);
  assert.deepEqual(a.addresses.map((x) => [x.kind, x.url]), [['setting', 'https://maestro.example.ts.net'], ['request', 'http://hub.lan:9999'], ['tailscale-serve', 'https://hub.example.ts.net']]);
  const b = await shareAddresses({ req: loop(), publicUrl: 'http://10.0.0.5:9999/', port: PORT, bindHost: '127.0.0.1', tailscale: noTs });
  assert.deepEqual(b.addresses, [{ url: 'http://10.0.0.5:9999', label: 'Address set in Settings', kind: 'setting' }], 'a setting alone is enough: not local only');
  assert.equal(b.localOnly, false);
});

test('over loopback with Tailscale Serve present: the Serve address comes first', async () => {
  const a = await shareAddresses({ req: loop(), port: PORT, bindHost: '127.0.0.1', tailscale: tsLookup({ serves: [{ url: 'https://other.ts.net', port: 1234 }, ...SERVE] }) });
  assert.equal(a.localOnly, false);
  assert.deepEqual(a.addresses.map((x) => [x.kind, x.url]), [['tailscale-serve', 'https://hub.example.ts.net']], 'a Serve that forwards elsewhere is not ours; hub is on loopback so no direct address');
});

test('loopback request, Tailscale up, hub bound to loopback only: no direct Tailscale address', async () => {
  for (const bind of ['127.0.0.1', '::1', 'localhost', undefined]) {
    const a = await shareAddresses({ req: loop(), port: PORT, bindHost: bind, tailscale: tsLookup() });
    assert.equal(a.localOnly, true, String(bind));
    assert.deepEqual(a.addresses, [{ url: `http://localhost:${PORT}`, label: 'This computer only', kind: 'local' }]);
  }
  // listening on all interfaces, or on the Tailscale address itself: the direct address is offered after Serve
  for (const bind of ['0.0.0.0', '::', '100.101.102.103']) {
    const a = await shareAddresses({ req: loop(), port: PORT, bindHost: bind, tailscale: tsLookup({ serves: SERVE }) });
    assert.deepEqual(a.addresses.map((x) => [x.kind, x.url]), [['tailscale-serve', 'https://hub.example.ts.net'], ['tailscale', `http://hub.example.ts.net:${PORT}`]], bind);
  }
  assert.equal(listensOnTailscale('198.51.100.5', ['100.101.102.103']), false, 'one other address is not the Tailscale one');
});

test('Tailscale absent or timed out: localOnly with the request base', async () => {
  const a = await shareAddresses({ req: loop(), port: PORT, bindHost: '0.0.0.0', tailscale: noTs });
  assert.deepEqual(a, { addresses: [{ url: 'http://localhost:9999', label: 'This computer only', kind: 'local' }], localOnly: true });
  const throwing = await shareAddresses({ req: req('127.0.0.1:9999'), port: PORT, bindHost: '0.0.0.0', tailscale: async () => { throw new Error('boom'); } });
  assert.equal(throwing.localOnly, true);
  assert.equal(throwing.addresses[0].url, 'http://127.0.0.1:9999');
  // a real look-up whose program never answers: gives up after its time limit
  let t = 0;
  const hang = createTailscaleLookup({ facts: { get: () => new Promise(() => {}) }, run: async () => { throw new Error('not run'); }, now: () => t, timeoutMs: 30 });
  const t0 = Date.now();
  const r = await hang();
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 2000);
  const viaFacts = await shareAddresses({ req: loop(), port: PORT, bindHost: '0.0.0.0', tailscale: hang });
  assert.equal(viaFacts.localOnly, true);
});

test('a request on a reachable host comes first when there is no setting (and an ::1 / 127.x / localhost Host is not reachable)', async () => {
  const a = await shareAddresses({ req: req('hub.example.ts.net', { headers: { 'x-forwarded-proto': 'https' } }), port: PORT, bindHost: '127.0.0.1', tailscale: tsLookup({ serves: SERVE }) });
  assert.deepEqual(a.addresses.map((x) => [x.kind, x.url]), [['request', 'https://hub.example.ts.net']], 'same origin as the Serve address: one entry');
  const b = await shareAddresses({ req: req('198.51.100.20:9999'), port: PORT, bindHost: '0.0.0.0', tailscale: tsLookup({ serves: SERVE }) });
  assert.deepEqual(b.addresses.map((x) => x.kind), ['request', 'tailscale-serve', 'tailscale']);
  assert.equal(b.addresses[0].url, 'http://198.51.100.20:9999');
  for (const h of ['localhost:9999', '127.0.0.1:9999', '127.5.5.5', '[::1]:9999']) {
    const c = await shareAddresses({ req: req(h), port: PORT, bindHost: '127.0.0.1', tailscale: noTs });
    assert.equal(c.localOnly, true, h);
  }
});

test('an invalid setting is ignored', async () => {
  for (const bad of ['ftp://x.example', 'maestro.example.ts.net', 'https://x.example/path', 'https://x.example?a=1', 'https://u:p@x.example', 'http://localhost:9999', 'https://', '  ', 42, {}, 'javascript:alert(1)', 'https://x y.example']) {
    const a = await shareAddresses({ req: loop(), publicUrl: bad, port: PORT, bindHost: '127.0.0.1', tailscale: noTs });
    assert.equal(a.localOnly, true, JSON.stringify(bad));
    assert.equal(a.addresses[0].kind, 'local');
  }
  assert.deepEqual(cleanPublicUrl('https://Maestro.Example.ts.net:8443/'), { value: 'https://maestro.example.ts.net:8443' });
  assert.deepEqual(cleanPublicUrl('http://198.51.100.2:8888'), { value: 'http://198.51.100.2:8888' });
  assert.deepEqual(cleanPublicUrl(''), { value: '' });
  assert.deepEqual(cleanPublicUrl(null), { value: '' });
  assert.ok(cleanPublicUrl('https://x.example/a').error);
});

// ── the real look-up with injected program output ──
const STATUS = JSON.stringify({ BackendState: 'Running', TUN: true, Self: { DNSName: 'hub.example.ts.net.', TailscaleIPs: ['100.101.102.103'] } });
const SERVE_JSON = JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { 'hub.example.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}` } } } } });
function lookupWith(runImpl, clock) {
  const calls = [];
  const run = async (file, args, opts) => { calls.push({ file, args, opts }); return runImpl(file, args, opts); };
  const facts = createInstallFacts({ platform: 'linux', run, fsx: { existsSync: () => false, statfs: (p, cb) => cb(new Error('no')) }, env: { PORT: String(PORT) }, hostname: () => 'box', dataDir: '/nonexistent/data', now: () => clock.t });
  return { calls, lookup: createTailscaleLookup({ facts, run, now: () => clock.t }) };
}
const answer = (file, args) => (args[0] === 'serve' ? { code: 0, stdout: SERVE_JSON, stderr: '' } : { code: 0, stdout: STATUS, stderr: '' });

test('look-up: reads Serve with --json, finds the https address that forwards to this port, runs nothing else', async () => {
  const clock = { t: 1000 };
  const { calls, lookup } = lookupWith(answer, clock);
  const a = await shareAddresses({ req: loop(), port: PORT, bindHost: '127.0.0.1', tailscale: lookup });
  assert.deepEqual(a.addresses.map((x) => [x.kind, x.url]), [['tailscale-serve', 'https://hub.example.ts.net']]);
  assert.deepEqual(calls.map((c) => c.args.join(' ')), ['status --json', 'serve status --json']);
  assert.ok(calls.every((c) => c.opts && c.opts.timeout <= 3000), 'every run has the 3 second limit');
});

test('look-up cache: an answer is kept 60 s; a failure only 15 s', async () => {
  const clock = { t: 1000 };
  const { calls, lookup } = lookupWith(answer, clock);
  await lookup(); const n = calls.length;
  clock.t += 59000; await lookup();
  assert.equal(calls.length, n, 'still cached at 59 s');
  clock.t += 2000; await lookup();
  assert.ok(calls.length > n, 'asked again after 60 s');

  const c2 = { t: 5000 };
  let down = true;
  const f = lookupWith((file, args) => { if (down) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return answer(file, args); }, c2);
  assert.equal((await f.lookup()).ok, false);
  const after1 = f.calls.length;
  c2.t += 14000; await f.lookup();
  assert.equal(f.calls.length, after1, 'a failure is kept for 15 s');
  down = false;
  c2.t += 2000;   // 16 s since the failure
  const r = await f.lookup();
  assert.ok(f.calls.length > after1, 'asked again after 15 s');
  assert.equal(r.ok, true);
  assert.equal(r.host, 'hub.example.ts.net');
});

test('look-up never throws: a program that fails, times out or prints rubbish gives no addresses', async () => {
  for (const impl of [
    () => { throw new Error('x'); },
    () => ({ code: null, stdout: '', stderr: '', timedOut: true }),
    (file, args) => (args[0] === 'serve' ? { code: 0, stdout: '{not json', stderr: '' } : { code: 0, stdout: STATUS, stderr: '' }),
    (file, args) => (args[0] === 'serve' ? { code: 1, stdout: '', stderr: 'denied' } : { code: 0, stdout: STATUS, stderr: '' }),
  ]) {
    const { lookup } = lookupWith(impl, { t: 1 });
    const r = await lookup();
    assert.ok(r && Array.isArray(r.serves));
    assert.deepEqual(r.serves, []);
  }
});

test('readServe: JSON and the older text output; parseTailscaleServe is the shared one security-check uses', () => {
  assert.deepEqual(readServe(SERVE_JSON), [{ url: 'https://hub.example.ts.net', port: PORT }]);
  assert.deepEqual(readServe(JSON.stringify({ TCP: { 8443: { HTTPS: true } }, Web: { 'h.ts.net:8443': { Handlers: { '/': { Proxy: 'http://localhost:3000' } } } } })), [{ url: 'https://h.ts.net:8443', port: 3000 }]);
  const text = 'https://hub.example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:9999\n';
  assert.deepEqual(readServe(text), [{ url: 'https://hub.example.ts.net', port: 9999 }]);
  assert.deepEqual(parseTailscaleServe(text), [{ url: 'https://hub.example.ts.net', funnel: false, target: { raw: 'http://127.0.0.1:9999', port: 9999 } }]);
  assert.deepEqual(readServe(''), []);
  assert.deepEqual(readServe('{}'), []);
});

test('wiring: the invite route answers with the contract fields; the setting is validated by the settings route', () => {
  const server = fs.readFileSync(path.join(REAL, 'server.js'), 'utf8');
  assert.ok(server.includes("require('./lib/share-address').shareAddresses({ req, publicUrl: hubSettings.getSetting('publicUrl'), port: PORT, bindHost: HOST })"));
  assert.ok(server.includes("addresses: shared.addresses, localOnly: shared.localOnly, addressSetting: '/#settings-for=OPT-1120'"));
  assert.ok(!server.includes("`${base}/invite?token="), 'the link is no longer built from the Host header');
  const apply = fs.readFileSync(path.join(REAL, 'lib', 'settings-apply.js'), 'utf8');
  assert.ok(apply.includes("require('./share-address').cleanPublicUrl(patch.publicUrl)"));
  const rec = JSON.parse(fs.readFileSync(path.join(REAL, 'templates', 'settings-records.json'), 'utf8')).records.find((r) => r.id === 'OPT-1120');
  assert.equal(rec.storedAs, 'settings.publicUrl');
  assert.equal(rec.who, 'admin');
});
