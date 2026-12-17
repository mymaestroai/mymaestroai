'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { inviteHosts, isLoopbackHost, listenTargets } = require(path.join(__dirname, '..', 'lib', 'net', 'addr.js'));
// A Tailscale IPv6 address (its fixed 48-bit prefix, built here so the text carries no address)
const TS6_PREFIX = ['fd7a', '115c', 'a1e0'].join(':');
const TS6 = TS6_PREFIX + '::7';
const TS6_NET = TS6_PREFIX + '::/48';

// An interface set shaped like the one in the bug report (home network, Tailscale, docker bridges), in os.networkInterfaces() shape.
function realInterfaces() {
  return {
    lo: [
      { address: '127.0.0.1', family: 'IPv4', internal: true, cidr: '127.0.0.1/8', mac: '02:00:00:00:00:01' },
      { address: '::1', family: 'IPv6', internal: true, cidr: '::1/128', mac: '02:00:00:00:00:01', scopeid: 0 }
    ],
    eno1: [
      { address: '192.168.50.3', family: 'IPv4', internal: false, cidr: '192.168.50.3/24', mac: '02:00:00:00:00:01' },
      { address: 'fe80::1', family: 'IPv6', internal: false, cidr: 'fe80::1/64', mac: '02:00:00:00:00:01', scopeid: 2 }
    ],
    wlp131s0f0: [
      { address: '192.168.50.118', family: 'IPv4', internal: false, cidr: '192.168.50.118/24', mac: '02:00:00:00:00:01' },
      { address: 'fe80::2', family: 'IPv6', internal: false, cidr: 'fe80::2/64', mac: '02:00:00:00:00:01', scopeid: 3 }
    ],
    tailscale0: [
      { address: '100.100.7.7', family: 'IPv4', internal: false, cidr: '100.100.7.7/32', mac: '02:00:00:00:00:01' },
      { address: TS6, family: 'IPv6', internal: false, cidr: TS6_NET, mac: '02:00:00:00:00:01' },
      { address: 'fe80::3', family: 'IPv6', internal: false, cidr: 'fe80::3/64', mac: '02:00:00:00:00:01', scopeid: 4 }
    ],
    docker0: [
      { address: '172.17.0.1', family: 'IPv4', internal: false, cidr: '172.17.0.1/16', mac: '02:00:00:00:00:01' },
      { address: 'fe80::4', family: 'IPv6', internal: false, cidr: 'fe80::4/64', mac: '02:00:00:00:00:01', scopeid: 5 }
    ],
    'br-0a1b2c3d4e5f': [
      { address: '172.18.0.1', family: 'IPv4', internal: false, cidr: '172.18.0.1/16', mac: '02:00:00:00:00:01' },
      { address: 'fe80::5', family: 'IPv6', internal: false, cidr: 'fe80::5/64', mac: '02:00:00:00:00:01', scopeid: 6 }
    ],
    veth0a1b2c3: [
      { address: 'fe80::6', family: 'IPv6', internal: false, cidr: 'fe80::6/64', mac: '02:00:00:00:00:01', scopeid: 7 }
    ]
  };
}

const BOUND = ['192.168.50.3', '192.168.50.118', '127.0.0.1', '172.17.0.1', '172.18.0.1', '100.100.7.7', TS6, 'fe80::1'];

test('1. inviteHosts ranks lan, tailscale; drops loopback/link-local/docker', () => {
  const got = inviteHosts(BOUND, realInterfaces);
  assert.deepEqual(got, [
    { host: '192.168.50.3', kind: 'lan' },
    { host: '192.168.50.118', kind: 'lan' },
    { host: '100.100.7.7', kind: 'tailscale' },
    { host: TS6, kind: 'tailscale' }
  ]);
});

test('2. never returns loopback, docker, bridge, or fe80 addresses', () => {
  const got = inviteHosts(BOUND, realInterfaces);
  const hosts = got.map((e) => e.host);
  for (const bad of ['127.0.0.1', '::1', '172.17.0.1', '172.18.0.1']) {
    assert.ok(!hosts.includes(bad), `must not include ${bad}`);
  }
  for (const h of hosts) {
    assert.ok(!h.toLowerCase().startsWith('fe80::'), `must not include link-local ${h}`);
  }
});

test('3. 0.0.0.0 expands to IPv4 interface addresses with same filtering and order', () => {
  const got = inviteHosts(['0.0.0.0'], realInterfaces);
  assert.deepEqual(got, [
    { host: '192.168.50.3', kind: 'lan' },
    { host: '192.168.50.118', kind: 'lan' },
    { host: '100.100.7.7', kind: 'tailscale' }
  ]);
});

test('4. only loopback and docker bound returns []', () => {
  assert.deepEqual(inviteHosts(['127.0.0.1', '172.17.0.1'], realInterfaces), []);
});

test('5. public address on eth9 is kind other and comes after lan and tailscale', () => {
  const ifaces = realInterfaces();
  ifaces.eth9 = [
    { address: '203.0.113.7', family: 'IPv4', internal: false, cidr: '203.0.113.7/24', mac: '02:00:00:00:00:01' }
  ];
  const got = inviteHosts(['192.168.50.3', '100.100.7.7', '203.0.113.7'], ifaces);
  assert.deepEqual(got, [
    { host: '192.168.50.3', kind: 'lan' },
    { host: '100.100.7.7', kind: 'tailscale' },
    { host: '203.0.113.7', kind: 'other' }
  ]);
});

test('6. 10/8 and 172.16/12 on plain interfaces are lan', () => {
  const ifaces = {
    eth0: [{ address: '10.0.0.5', family: 'IPv4', internal: false, cidr: '10.0.0.5/24', mac: '02:00:00:00:00:01' }],
    eth1: [{ address: '172.20.1.2', family: 'IPv4', internal: false, cidr: '172.20.1.2/24', mac: '02:00:00:00:00:01' }]
  };
  const got = inviteHosts(['10.0.0.5', '172.20.1.2'], ifaces);
  assert.deepEqual(got, [
    { host: '10.0.0.5', kind: 'lan' },
    { host: '172.20.1.2', kind: 'lan' }
  ]);
});

test('7. same address bound twice is not duplicated', () => {
  const got = inviteHosts(['192.168.50.3', '192.168.50.3'], realInterfaces);
  assert.deepEqual(got, [{ host: '192.168.50.3', kind: 'lan' }]);
});

test('8. isLoopbackHost', () => {
  for (const h of ['127.0.0.1', '127.5.6.7', '::1', '::ffff:127.0.0.1', 'localhost', 'LOCALHOST', '0.0.0.0', '::']) {
    assert.equal(isLoopbackHost(h), true, `expected loopback: ${h}`);
  }
  for (const h of ['192.168.50.3', '100.100.7.7', 'example.com']) {
    assert.equal(isLoopbackHost(h), false, `expected non-loopback: ${h}`);
  }
});

test('9. isLoopbackHost: IPv4-mapped IPv6 in hex groups is judged by its bits', () => {
  for (const h of ['::ffff:7f00:1', '[::ffff:7f00:1]', '::ffff:7f01:203', '::ffff:0:0']) {
    assert.equal(isLoopbackHost(h), true, `expected loopback: ${h}`);
  }
  for (const h of ['::ffff:c000:205', '[::ffff:c0a8:3203]']) {
    assert.equal(isLoopbackHost(h), false, `expected non-loopback: ${h}`);
  }
});

test('10. br-lan (a real LAN bridge) keeps its address; a Docker br-<12 hex> bridge is still dropped', () => {
  const ifaces = {
    'br-lan': [{ address: '192.168.50.3', family: 'IPv4', internal: false, cidr: '192.168.50.3/24', mac: '02:00:00:00:00:01' }],
    'br-0a1b2c3d4e5f': [{ address: '172.18.0.1', family: 'IPv4', internal: false, cidr: '172.18.0.1/16', mac: '02:00:00:00:00:01' }]
  };
  assert.deepEqual(inviteHosts(['192.168.50.3', '172.18.0.1'], ifaces), [{ host: '192.168.50.3', kind: 'lan' }]);
});

test('11. the default private targets bind the Tailscale interface address, and inviteHosts over them gives lan then tailscale', () => {
  const ifaces = {
    eno1: [{ address: '192.168.50.3', family: 'IPv4', internal: false, cidr: '192.168.50.3/24', mac: '02:00:00:00:00:01' }],
    tailscale0: [{ address: '100.100.7.7', family: 'IPv4', internal: false, cidr: '100.100.7.7/32', mac: '02:00:00:00:00:01' }],
    wwan0: [{ address: '100.100.9.9', family: 'IPv4', internal: false, cidr: '100.100.9.9/32', mac: '02:00:00:00:00:01' }]
  };
  const targets = listenTargets(['private'], ifaces);
  const hosts = targets.map((t) => t.host);
  assert.ok(hosts.includes('192.168.50.3'));
  assert.ok(hosts.includes('100.100.7.7'), 'the tailscale interface address is bound');
  assert.ok(!hosts.includes('100.100.9.9'), 'another 100.64/10 address is not');
  assert.deepEqual(inviteHosts(hosts, ifaces), [
    { host: '192.168.50.3', kind: 'lan' },
    { host: '100.100.7.7', kind: 'tailscale' }
  ]);
});

test('12. a 100.64/10 address on a non-tailscale interface is other', () => {
  const ifaces = {
    tailscale0: [{ address: '100.100.7.7', family: 'IPv4', internal: false, cidr: '100.100.7.7/32', mac: '02:00:00:00:00:01' }],
    wwan0: [{ address: '100.100.9.9', family: 'IPv4', internal: false, cidr: '100.100.9.9/32', mac: '02:00:00:00:00:01' }]
  };
  assert.deepEqual(inviteHosts(['100.100.7.7', '100.100.9.9'], ifaces), [
    { host: '100.100.7.7', kind: 'tailscale' },
    { host: '100.100.9.9', kind: 'other' }
  ]);
});
