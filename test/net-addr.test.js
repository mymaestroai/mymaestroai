'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const A = require(path.join(__dirname, '..', 'lib', 'net', 'addr'));

test('constants', () => {
  assert.strictEqual(A.ALPN_LINK, 'mmnet/1');
  assert.strictEqual(A.ALPN_PAIR, 'mmnet-pair/1');
  assert.strictEqual(A.DEFAULT_PORT, 47414);
});

test('groupOf and peerAddress', () => {
  assert.strictEqual(A.groupOf('192.0.2.5'), '192.0.2.5');
  assert.strictEqual(A.groupOf('::ffff:192.0.2.5'), '192.0.2.5');
  assert.strictEqual(A.groupOf('2001:db8:0:1::5'), A.groupOf('2001:db8:0:1:aaaa::9'));
  assert.notStrictEqual(A.groupOf('2001:db8:0:1::5'), A.groupOf('2001:db8:0:2::5'));
  assert.strictEqual(A.groupOf('2001:db8:0:1::5'), '2001:db8:0:1::/64');
  assert.strictEqual(A.groupOf('not an address'), '');
  assert.strictEqual(A.peerAddress({ remoteAddress: '::ffff:198.51.100.7' }), '198.51.100.7');
  assert.strictEqual(A.peerAddress(null), '');
});

const IFACES = {
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  eth0: [
    { address: '192.0.2.10', family: 'IPv4', internal: false }, // not private: left out
    { address: '10.20.30.5', family: 'IPv4', internal: false },
    { address: 'fe80::1', family: 'IPv6', internal: false },
  ],
};

test('listenTargets: private, all, host, host:port', () => {
  const priv = A.listenTargets(['private'], IFACES);
  assert.deepStrictEqual(priv.map((t) => t.host), ['127.0.0.1', '10.20.30.5', 'fe80::1%eth0']);
  assert.ok(priv.every((t) => t.port === A.DEFAULT_PORT));
  assert.deepStrictEqual(A.listenTargets([], IFACES), priv, 'empty means private');
  assert.deepStrictEqual(A.listenTargets(undefined, IFACES), priv);
  assert.deepStrictEqual(A.listenTargets(['all']), [
    { host: '0.0.0.0', port: 47414 }, { host: '::', port: 47414, ipv6Only: true },
  ]);
  assert.deepStrictEqual(A.listenTargets(['198.51.100.4', '203.0.113.9:5000', '[2001:db8::1]:6000', '2001:db8::2', '127.0.0.1:0']), [
    { host: '198.51.100.4', port: 47414 }, { host: '203.0.113.9', port: 5000 }, { host: '2001:db8::1', port: 6000 },
    { host: '2001:db8::2', port: 47414 }, { host: '127.0.0.1', port: 0 },
  ]);
  assert.deepStrictEqual(A.listenTargets(['private:0'], IFACES).map((t) => t.port), [0, 0, 0]);
  assert.deepStrictEqual(A.listenTargets(['host.example'], IFACES), [{ host: 'host.example', port: 47414 }]);
  // nonsense is left out; duplicates once
  assert.deepStrictEqual(A.listenTargets(['', 'a b', '1.2.3.4:99999', '203.0.113.9:5000', '203.0.113.9:5000'], IFACES), [{ host: '203.0.113.9', port: 5000 }]);
});

test('parseHostPort', () => {
  assert.deepStrictEqual(A.parseHostPort('192.0.2.1:5'), { host: '192.0.2.1', port: 5 });
  assert.deepStrictEqual(A.parseHostPort('192.0.2.1'), { host: '192.0.2.1', port: null });
  assert.deepStrictEqual(A.parseHostPort('[2001:db8::1]:7'), { host: '2001:db8::1', port: 7 });
  assert.deepStrictEqual(A.parseHostPort('node.example:9'), { host: 'node.example', port: 9 });
  assert.strictEqual(A.parseHostPort('192.0.2.1:0'), null);
  assert.strictEqual(A.parseHostPort('192.0.2.1:70000'), null);
  assert.strictEqual(A.parseHostPort('999.1.1.1:5'), null);
  assert.strictEqual(A.parseHostPort(''), null);
});

const CODE = 'AB12-CD34-EF56';

test('invite: round trip for IPv4, IPv6 and a host name', () => {
  for (const [host, text] of [
    ['192.0.2.7', `mmnet://192.0.2.7:47414/${CODE}`],
    ['2001:db8::7', `mmnet://[2001:db8::7]:47414/${CODE}`],
    ['hub.example.net', `mmnet://hub.example.net:47414/${CODE}`],
  ]) {
    const made = A.formatInvite({ host, port: 47414, code: CODE });
    assert.strictEqual(made, text);
    assert.deepStrictEqual(A.parseInvite(made), { host, port: 47414, code: CODE });
  }
  assert.strictEqual(A.formatInvite({ host: '[2001:db8::7]', port: 1, code: 'ab12cd34ef56' }), `mmnet://[2001:db8::7]:1/${CODE}`);
  assert.deepStrictEqual(A.parseInvite(`  mmnet://192.0.2.7:5/ab12-cd34-ef56 \n`), { host: '192.0.2.7', port: 5, code: CODE });
});

test('invite: anything else is refused, and the text has no fingerprint field', () => {
  for (const bad of [
    null, undefined, 42, '', 'mmnet://', 'http://192.0.2.7:5/AB12-CD34-EF56', `mmnet://192.0.2.7/${CODE}`, `mmnet://192.0.2.7:0/${CODE}`,
    `mmnet://192.0.2.7:65536/${CODE}`, 'mmnet://192.0.2.7:5/AB12-CD34', 'mmnet://192.0.2.7:5/AB12-CD34-EF5U', 'mmnet://192.0.2.7:5/AB12-CD34-EF56-GH78',
    `mmnet://2001:db8::7:5/${CODE}`, `mmnet://[192.0.2.7]:5/${CODE}`, `mmnet://[nonsense]:5/${CODE}`, `mmnet://999.1.1.1:5/${CODE}`,
    `mmnet://192.0.2.7:5/${CODE}?fp=00`, `mmnet://192.0.2.7:5/${CODE}#x`, `mmnet://bad_host:5/${CODE}`, `mmnet://-x.example:5/${CODE}`,
    `mmnet://user@192.0.2.7:5/${CODE}`, `mmnet://192.0.2.7:5/${CODE}/extra`,
  ]) assert.strictEqual(A.parseInvite(bad), null, String(bad));
  assert.throws(() => A.formatInvite({ host: 'bad host', port: 5, code: CODE }), { code: 'EINVITE' });
  assert.throws(() => A.formatInvite({ host: '192.0.2.7', port: 0, code: CODE }), { code: 'EINVITE' });
  assert.throws(() => A.formatInvite({ host: '192.0.2.7', port: 5, code: 'AB12-CD34' }), { code: 'EINVITE' });
  assert.throws(() => A.formatInvite({ host: '192.0.2.7', port: 5, code: 'AB12-CD34-EFOI' }), { code: 'EINVITE' });
  const text = A.formatInvite({ host: '192.0.2.7', port: 5, code: CODE });
  assert.ok(!/fp|finger/i.test(text));
  assert.deepStrictEqual(Object.keys(A.parseInvite(text)).sort(), ['code', 'host', 'port']);
});
