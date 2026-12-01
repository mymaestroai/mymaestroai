'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const H = require('../lib/net/msg/hello.js');

const link = H.randomId();
const snap = (o) => Object.assign({ tx: H.randomId(), first: 1, next: 1, rx: null, ack: 0, reset: false }, o);
const mk = (o) => H.buildHello(Object.assign({ link, role: 'dialer', snapshot: snap(), caps: ['agents1'], nonce: H.randomId() }, o));

test('randomId format', () => {
  assert.match(H.randomId(), /^[0-9a-f]{32}$/);
  assert.notStrictEqual(H.randomId(), H.randomId());
});

test('buildHello/validateHello round trip and key order', () => {
  const rx = H.randomId();
  const b = mk({ snapshot: snap({ rx, ack: 5, first: 2, next: 9 }) });
  assert.deepStrictEqual(Object.keys(b), ['link', 'role', 'versions', 'caps', 'nonce', 'tx', 'first', 'next', 'rx', 'ack', 'reset']);
  assert.strictEqual(H.validateHello(b), b);
  const b2 = mk();
  assert.deepStrictEqual(Object.keys(b2), ['link', 'role', 'versions', 'caps', 'nonce', 'tx', 'first', 'next', 'ack', 'reset']);
  assert.strictEqual(b2.ack, 0);
  H.validateHello(b2);
});

test('validateHello rejects bad bodies', () => {
  const bad = (f) => assert.throws(() => H.validateHello(f(mk())), { code: 'bad_hello' });
  bad((b) => Object.assign(b, { extra: 1 }));
  bad((b) => Object.assign(b, { ack: 3 }));
  bad((b) => Object.assign(b, { first: 3, next: 2 }));
  bad((b) => Object.assign(b, { versions: [1, 1] }));
  bad((b) => Object.assign(b, { versions: [1, 2, 3, 4, 5, 6, 7, 8, 9] }));
  bad((b) => Object.assign(b, { caps: Array.from({ length: 33 }, (_, i) => 'c' + i) }));
  bad((b) => Object.assign(b, { role: 'other' }));
  bad((b) => Object.assign(b, { first: 0 }));
  bad((b) => Object.assign(b, { reset: 'no' }));
  bad((b) => Object.assign(b, { nonce: 'ABC' }));
  assert.throws(() => H.validateHello(null), { code: 'bad_hello' });
  assert.throws(() => H.validateHello([]), { code: 'bad_hello' });
  const nr = mk(); delete nr.reset;
  assert.throws(() => H.validateHello(nr), { code: 'bad_hello' });
  // unknown cap names are allowed
  H.validateHello(mk({ caps: ['future9'] }));
});

const local = (o) => Object.assign({ link, role: 'listener', versions: [1], floor: 1, caps: H.CAPS.slice(), kind: 'device' }, o);
const peerH = (o) => Object.assign(mk({ caps: H.CAPS.concat(['zzz']) }), o);

test('negotiate', () => {
  const r = H.negotiate({ local: local(), peer: peerH() });
  assert.strictEqual(r.version, 1);
  assert.deepStrictEqual(r.caps, H.CAPS);
  assert.throws(() => H.negotiate({ local: local({ role: 'dialer' }), peer: peerH() }), (e) => e.code === 'close' && typeof e.why === 'string');
  assert.throws(() => H.negotiate({ local: local({ link: H.randomId() }), peer: peerH() }), { code: 'close' });
  assert.throws(() => H.negotiate({ local: local(), peer: peerH({ versions: [0] }) }), { code: 'close' });
  assert.throws(() => H.negotiate({ local: local({ kind: 'bogus' }), peer: peerH() }), { code: 'close' });
  const inst = H.negotiate({ local: local({ kind: 'install' }), peer: peerH() });
  assert.ok(!inst.caps.includes('events1') && !inst.caps.includes('actions1'));
  assert.ok(inst.caps.includes('agents1'));
  const dev = H.negotiate({ local: local({ kind: 'device' }), peer: peerH() });
  assert.ok(dev.caps.includes('events1') && dev.caps.includes('actions1'));
});

const exporter = crypto.randomBytes(32);
const dBytes = Buffer.from('dialer-hello');
const lBytes = Buffer.from('listener-hello');
const proof = (role, o) => H.readyProof(Object.assign({ exporter, role, dialerHelloBytes: dBytes, listenerHelloBytes: lBytes }, o));

test('readyProof differs by role and bytes; bad exporter throws', () => {
  assert.match(proof('dialer'), /^[0-9a-f]{64}$/);
  assert.notStrictEqual(proof('dialer'), proof('listener'));
  assert.notStrictEqual(proof('dialer'), proof('dialer', { listenerHelloBytes: Buffer.from('x') }));
  assert.notStrictEqual(proof('dialer'), proof('dialer', { dialerHelloBytes: Buffer.from('x') }));
  assert.throws(() => proof('dialer', { exporter: Buffer.alloc(31) }));
  assert.throws(() => proof('dialer', { exporter: 'x'.repeat(32) }));
  const expect = crypto.createHmac('sha256', exporter).update(Buffer.concat([
    Buffer.from('dialer'), Buffer.from([0]),
    crypto.createHash('sha256').update(dBytes).digest(), crypto.createHash('sha256').update(lBytes).digest()])).digest('hex');
  assert.strictEqual(proof('dialer'), expect);
});

test('verifyReady', () => {
  const base = { exporter, dialerHelloBytes: dBytes, listenerHelloBytes: lBytes };
  const dP = proof('dialer'), lP = proof('listener');
  assert.strictEqual(H.verifyReady(Object.assign({ localRole: 'listener', peerProof: dP, localProof: lP }, base)), true);
  assert.strictEqual(H.verifyReady(Object.assign({ localRole: 'dialer', peerProof: lP, localProof: dP }, base)), true);
  assert.strictEqual(H.verifyReady(Object.assign({ localRole: 'listener', peerProof: lP, localProof: lP }, base)), false);
  assert.strictEqual(H.verifyReady(Object.assign({ localRole: 'listener', peerProof: lP, localProof: dP }, base)), false);
  assert.strictEqual(H.verifyReady(Object.assign({}, base, { exporter: crypto.randomBytes(32), localRole: 'listener', peerProof: dP, localProof: lP })), false);
  assert.strictEqual(H.verifyReady(Object.assign({ localRole: 'listener', peerProof: 'zz', localProof: lP }, base)), false);
  assert.strictEqual(H.verifyReady(Object.assign({ localRole: 'listener', peerProof: dP.toUpperCase(), localProof: lP }, base)), false);
  assert.strictEqual(H.verifyReady(Object.assign({ localRole: 'listener', peerProof: undefined, localProof: lP }, base)), false);
});

test('pong round trip', () => {
  const p = H.pongProof(exporter, 'tok1');
  assert.match(p, /^[0-9a-f]{64}$/);
  assert.strictEqual(H.verifyPong(exporter, 'tok1', p), true);
  assert.strictEqual(H.verifyPong(exporter, 'tok2', p), false);
  assert.strictEqual(H.verifyPong(exporter, 'tok1', 'bad'), false);
  assert.strictEqual(H.verifyPong(crypto.randomBytes(32), 'tok1', p), false);
});

function resumeCase(o = {}) {
  const ltx = H.randomId();
  const ptx = H.randomId();
  const l = Object.assign({ tx: ltx, first: 1, next: 1, rx: null, ack: 0, reset: false, pristine: true }, o.local);
  const peer = Object.assign(mk({ role: 'listener', snapshot: { tx: ptx, first: 1, next: 1, rx: null, ack: 0, reset: false } }), o.peer);
  const persisted = Object.assign({ issuedEpochs: [ltx], peerAckWatermark: 0, lastPeerTx: null }, o.persisted);
  return { local: l, peerHello: peer, persisted, ltx, ptx };
}

test('decideResume: fresh pristine pair resumes', () => {
  assert.strictEqual(H.decideResume(resumeCase()).action, 'resume');
});

test('decideResume: matching epochs and acks resume', () => {
  const c = resumeCase();
  const l = { tx: c.ltx, first: 1, next: 10, rx: c.ptx, ack: 4, reset: false, pristine: false };
  const peer = mk({ role: 'listener', snapshot: { tx: c.ptx, first: 3, next: 8, rx: c.ltx, ack: 6, reset: false } });
  const r = H.decideResume({ local: l, peerHello: peer, persisted: { issuedEpochs: [c.ltx], peerAckWatermark: 5, lastPeerTx: c.ptx } });
  assert.strictEqual(r.action, 'resume');
});

test('decideResume: peer.rx not issued -> needs-confirm', () => {
  const c = resumeCase();
  c.peerHello.rx = H.randomId();
  assert.strictEqual(H.decideResume(c).action, 'needs-confirm');
});

test('decideResume: peer ack below watermark -> needs-confirm', () => {
  const c = resumeCase({ persisted: { peerAckWatermark: 7 } });
  c.peerHello.rx = c.ltx; c.peerHello.ack = 3;
  assert.strictEqual(H.decideResume(c).action, 'needs-confirm');
});

test('decideResume: peer epoch changed without reset -> needs-confirm; pending ok', () => {
  const old = H.randomId();
  const c = resumeCase({ local: { rx: old, ack: 2, pristine: false }, persisted: { lastPeerTx: old } });
  assert.strictEqual(H.decideResume(c).action, 'needs-confirm');
  c.persisted.pendingPeerTx = c.ptx;
  assert.strictEqual(H.decideResume(c).action, 'reset');
  const c2 = resumeCase({ local: { rx: old, ack: 2, pristine: false }, persisted: { lastPeerTx: old }, peer: { reset: true } });
  assert.strictEqual(H.decideResume(c2).action, 'reset');
});

test('decideResume: reset flag -> reset', () => {
  assert.strictEqual(H.decideResume(resumeCase({ peer: { reset: true } })).action, 'reset');
  assert.strictEqual(H.decideResume(resumeCase({ local: { reset: true } })).action, 'reset');
});

test('decideResume: gap -> reset', () => {
  const c = resumeCase();
  const l = { tx: c.ltx, first: 1, next: 3, rx: c.ptx, ack: 2, reset: false, pristine: false };
  const peer = mk({ role: 'listener', snapshot: { tx: c.ptx, first: 5, next: 9, rx: c.ltx, ack: 1, reset: false } });
  const r = H.decideResume({ local: l, peerHello: peer, persisted: { issuedEpochs: [c.ltx], peerAckWatermark: 0, lastPeerTx: c.ptx } });
  assert.strictEqual(r.action, 'reset');
});

test('reset counter', () => {
  let t = 1000000;
  const c = H.createResetCounter({ now: () => t });
  c.note(); t += 10; c.note(); t += 10; c.note();
  assert.strictEqual(c.isFlagged(), false);
  t += 10; c.note();
  assert.strictEqual(c.count(), 4);
  assert.strictEqual(c.isFlagged(), true);

  let t2 = 0;
  const d = H.createResetCounter({ now: () => t2 });
  d.note();
  t2 = 3600001; d.note(); d.note(); d.note();
  assert.strictEqual(d.count(), 3);
  assert.strictEqual(d.isFlagged(), false);
});

test('case 105: a peer that once acknowledged us but now presents no receive history and no reset is needs-confirm, never the pristine path', () => {
  const h = require('../lib/net/msg/hello');
  const tx = h.randomId(), ptx = h.randomId();
  const local = { tx, first: 4, next: 4, rx: ptx, ack: 2, reset: false, pristine: false };
  const peerHello = { link: h.randomId(), role: 'listener', versions: [1], caps: [], nonce: h.randomId(), tx: h.randomId(), first: 1, next: 1, ack: 0, reset: false };
  const r = h.decideResume({ local, peerHello, persisted: { issuedEpochs: [tx], peerAckWatermark: 3, lastPeerTx: ptx } });
  assert.strictEqual(r.action, 'needs-confirm');
  const r2 = h.decideResume({ local, peerHello: { ...peerHello, reset: true }, persisted: { issuedEpochs: [tx], peerAckWatermark: 3, lastPeerTx: ptx } });
  assert.strictEqual(r2.action, 'reset', 'with the reset flag it is an ordinary reset');
});
