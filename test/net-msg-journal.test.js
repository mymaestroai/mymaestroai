'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJournal } = require('../lib/net/msg/journal');

const L = 'a'.repeat(32);
const hex = (n) => n.toString(16).padStart(32, '0');

function open(extra) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgj-'));
  let c = 0;
  const clock = { t: 1000000 };
  const j = createJournal(Object.assign({ dataDir, now: () => clock.t, randomId: () => hex(++c + 1000) }, extra));
  return { j, dataDir, clock };
}
const msg = (n) => ({ id: hex(n), lane: 0, type: 't', bodyBytes: Buffer.from('b' + n), digest: 'd' + n });
const frame = (epoch, seq, id, digest) => ({ epoch, seq, id: id || hex(seq), lane: 0, digest: digest || 'd' + seq });
const dec = (counter) => () => { if (counter) counter.n++; return { decision: 'admitted', reply: Buffer.from('r') }; };

test('activate twice -> exists', () => {
  const { j } = open();
  j.activate(L);
  assert.throws(() => j.activate(L), (e) => e.code === 'exists');
  j.close();
});

test('snapshot of fresh row and missing', () => {
  const { j } = open();
  assert.throws(() => j.snapshot(L), (e) => e.code === 'no_journal');
  j.activate(L);
  const s = j.snapshot(L);
  assert.strictEqual(s.first, 1);
  assert.strictEqual(s.next, 1);
  assert.strictEqual(s.pristine, true);
  assert.strictEqual(s.rx, null);
  assert.strictEqual(s.reset, false);
  const g = j.get(L);
  assert.deepStrictEqual(g.epochs, { issued: [g.tx], retired: [] });
  j.close();
});

test('outbound window and urgent slot', () => {
  const { j } = open();
  j.activate(L);
  for (let i = 1; i <= 32; i++) assert.strictEqual(j.storeOutbound(L, msg(i)).seq, i);
  assert.throws(() => j.storeOutbound(L, msg(33)), (e) => e.code === 'window_full');
  assert.strictEqual(j.storeOutbound(L, msg(33), { urgent: true }).seq, 33);
  assert.throws(() => j.storeOutbound(L, msg(34), { urgent: true }), (e) => e.code === 'window_full');
  const rows = j.outboundFrom(L, 30);
  assert.deepStrictEqual(rows.map((r) => r.seq), [30, 31, 32, 33]);
  assert.ok(Buffer.isBuffer(rows[0].body));
  j.close();
});

test('ackOutbound wrong epoch / impossible / valid', () => {
  const { j } = open();
  j.activate(L);
  for (let i = 1; i <= 8; i++) j.storeOutbound(L, msg(i));
  const tx = j.get(L).tx;
  assert.deepStrictEqual(j.ackOutbound(L, hex(1), 3), { ok: false, reason: 'wrong_epoch' });
  assert.strictEqual(j.outboundFrom(L, 1).length, 8);
  assert.deepStrictEqual(j.ackOutbound(L, tx, 9), { ok: false, reason: 'impossible' });
  assert.strictEqual(j.outboundFrom(L, 1).length, 8);
  assert.deepStrictEqual(j.ackOutbound(L, tx, 5), { ok: true });
  assert.deepStrictEqual(j.outboundFrom(L, 1).map((r) => r.seq), [6, 7, 8]);
  assert.strictEqual(j.snapshot(L).first, 6);
  assert.deepStrictEqual(j.ackOutbound(L, tx, 2), { ok: true });
  assert.strictEqual(j.get(L).peer_ack, 5);
  j.close();
});

test('admitInbound: first frame sets rx, pristine clears, duplicate, conflicts', () => {
  const { j } = open();
  j.activate(L);
  assert.strictEqual(j.snapshot(L).pristine, true);
  const E = hex(77);
  const c = { n: 0 };
  const r = j.admitInbound(L, frame(E, 1), dec(c));
  assert.strictEqual(r.status, 'admitted');
  assert.strictEqual(r.ack, 1);
  assert.strictEqual(r.contiguous, true);
  assert.strictEqual(j.get(L).rx, E);
  assert.strictEqual(j.snapshot(L).pristine, false);
  assert.strictEqual(c.n, 1);

  const d = j.admitInbound(L, frame(E, 1), dec(c));
  assert.strictEqual(d.status, 'duplicate');
  assert.strictEqual(d.decision, 'admitted');
  assert.strictEqual(d.reply.toString(), 'r');
  assert.strictEqual(c.n, 1);

  assert.strictEqual(j.admitInbound(L, frame(E, 1, hex(1), 'other'), dec(c)).status, 'conflict');
  assert.strictEqual(j.admitInbound(L, frame(E, 1, hex(99)), dec(c)).status, 'conflict');
  assert.strictEqual(j.admitInbound(L, frame(E, 2, hex(1)), dec(c)).status, 'conflict');
  assert.strictEqual(j.admitInbound(L, frame(hex(5), 2), dec(c)).status, 'wrong_epoch');
  assert.strictEqual(c.n, 1);
  j.close();
});

test('gap handling, window, below watermark', () => {
  const { j } = open();
  j.activate(L);
  const E = hex(77);
  j.admitInbound(L, frame(E, 1), dec());
  const r3 = j.admitInbound(L, frame(E, 3), dec());
  assert.strictEqual(r3.ack, 1);
  assert.strictEqual(r3.contiguous, false);
  assert.strictEqual(j.missingFrom(L), 2);
  const r2 = j.admitInbound(L, frame(E, 2), dec());
  assert.strictEqual(r2.ack, 3);
  assert.strictEqual(r2.contiguous, true);
  assert.strictEqual(j.missingFrom(L), null);
  assert.strictEqual(j.admitInbound(L, frame(E, 40), dec()).status, 'out_of_window');
  assert.strictEqual(j.admitInbound(L, frame(E, 35), dec()).status, 'admitted');
  // below watermark: a seq <= ack not stored (simulate via new id at seq 1 -> conflict since stored; use applied ack gap)
  j.close();
});

test('below_watermark for unknown seq at or below ack', () => {
  const { j, dataDir } = open();
  j.activate(L);
  const E = hex(77);
  // after reset with rx, ack is 0; construct via admit then check only reachable path: seq<=ack and not found
  j.admitInbound(L, frame(E, 1), dec());
  j.admitInbound(L, frame(E, 2), dec());
  // different epoch rows can't exist; delete not available, so use a direct db peek
  const Database = require('better-sqlite3');
  const raw = new Database(path.join(dataDir, 'net', 'tasks.db'));
  raw.prepare('DELETE FROM inbox WHERE seq = 1').run();
  raw.close();
  assert.strictEqual(j.admitInbound(L, frame(E, 1), dec()).status, 'below_watermark');
  j.close();
});

test('decide throwing writes nothing and next attempt calls decide again', () => {
  const { j } = open();
  j.activate(L);
  const E = hex(77);
  const c = { n: 0 };
  assert.throws(() => j.admitInbound(L, frame(E, 1), () => { c.n++; throw new Error('boom'); }), /boom/);
  assert.strictEqual(j.get(L).rx, null);
  assert.strictEqual(j.snapshot(L).pristine, true);
  assert.strictEqual(j.get(L).rx_ack, 0);
  const r = j.admitInbound(L, frame(E, 1), dec(c));
  assert.strictEqual(r.status, 'admitted');
  assert.strictEqual(c.n, 2);
  j.close();
});

test('setDecision updates a row', () => {
  const { j } = open();
  j.activate(L);
  const E = hex(77);
  j.admitInbound(L, frame(E, 1), () => ({ decision: 'dispatching', intent: Buffer.from('i') }));
  j.setDecision(L, E, 1, 'terminal', Buffer.from('done'));
  const d = j.admitInbound(L, frame(E, 1), dec());
  assert.strictEqual(d.status, 'duplicate');
  assert.strictEqual(d.decision, 'terminal');
  assert.strictEqual(d.reply.toString(), 'done');
  j.close();
});

test('applyReset', () => {
  const { j } = open();
  j.activate(L);
  const E = hex(77);
  for (let i = 1; i <= 3; i++) j.storeOutbound(L, msg(i));
  j.admitInbound(L, frame(E, 1), dec());
  const oldTx = j.get(L).tx;
  j.markResetPending(L, { why: 'x' });
  assert.strictEqual(j.snapshot(L).reset, true);
  j.applyReset(L, { tx: hex(500), rx: null, cause: 'peer' });
  const g = j.get(L);
  assert.strictEqual(g.tx, hex(500));
  assert.deepStrictEqual(g.epochs.retired, [oldTx]);
  assert.deepStrictEqual(g.epochs.issued, [oldTx, hex(500)]);
  assert.strictEqual(g.next, 1);
  assert.strictEqual(g.peer_ack, 0);
  assert.strictEqual(g.rx_ack, 0);
  assert.strictEqual(g.rx, null);
  assert.strictEqual(g.generation, 1);
  assert.strictEqual(j.outboundFrom(L, 1).length, 0);
  // the inbox rows of the old receive epoch are gone: the same frame is a new one now (rx is null again)
  assert.strictEqual(j.admitInbound(L, frame(E, 1), dec()).status, 'admitted');
  assert.strictEqual(j.resetsInLastHour(L), 1);
  j.clearResetPending(L);
  assert.strictEqual(j.snapshot(L).reset, false);
  assert.strictEqual(j.bumpGeneration(L), 2);
  j.close();
});

test('review: applyReset deletes the inbox rows of an old epoch and keeps those of the new rx', () => {
  const { j, dataDir } = open();
  j.activate(L);
  const Database = require('better-sqlite3');
  const count = (epoch) => {
    const raw = new Database(path.join(dataDir, 'net', 'tasks.db'));
    try { return raw.prepare('SELECT COUNT(*) AS c FROM inbox WHERE link_id = ? AND epoch = ?').get(L, epoch).c; } finally { raw.close(); }
  };
  const E = hex(77);
  const F = hex(78);
  j.admitInbound(L, frame(E, 1), dec());
  j.admitInbound(L, frame(E, 2), dec());
  assert.strictEqual(count(E), 2);
  j.applyReset(L, { tx: hex(500), rx: F, cause: 'peer' });
  assert.strictEqual(count(E), 0, 'old epoch rows are gone');
  assert.strictEqual(j.admitInbound(L, frame(E, 1), dec()).status, 'wrong_epoch');
  assert.strictEqual(j.admitInbound(L, frame(F, 1), dec()).status, 'admitted');
  assert.strictEqual(count(F), 1);
  j.applyReset(L, { tx: hex(501), rx: F, cause: 'peer' });
  assert.strictEqual(count(F), 1, 'rows of the new rx stay');
  assert.strictEqual(j.admitInbound(L, frame(F, 1), dec()).status, 'duplicate');
  j.close();
});

test('resetsInLastHour honors the clock', () => {
  const { j, clock } = open();
  j.activate(L);
  j.applyReset(L, { tx: hex(500), rx: null, cause: 'a' });
  clock.t += 3600001;
  j.applyReset(L, { tx: hex(501), rx: hex(9), cause: 'b' });
  assert.strictEqual(j.resetsInLastHour(L), 1);
  assert.strictEqual(j.get(L).rx, hex(9));
  j.close();
});

test('reopen keeps rows', () => {
  const { j, dataDir } = open();
  j.activate(L);
  j.storeOutbound(L, msg(1));
  j.admitInbound(L, frame(hex(77), 1), dec());
  const tx = j.get(L).tx;
  j.close();
  const j2 = createJournal({ dataDir });
  assert.strictEqual(j2.get(L).tx, tx);
  assert.strictEqual(j2.outboundFrom(L, 1).length, 1);
  assert.strictEqual(j2.admitInbound(L, frame(hex(77), 1), dec()).status, 'duplicate');
  j2.close();
});

test('routes round-trip', () => {
  const { j } = open();
  j.activate(L);
  const t = hex(42);
  j.putRoute({ taskId: t, linkId: L, direction: 'calling', generation: 1, requestId: hex(1), caller: 'me', bootId: hex(2), destination: { a: 1 } });
  j.putRoute({ taskId: hex(43), linkId: L, direction: 'serving', generation: 1, requestId: hex(3), caller: 'you', bootId: hex(2), destination: null });
  const r = j.getRoute(t);
  assert.strictEqual(r.revision, 1);
  assert.strictEqual(r.delivery, 'pending');
  assert.deepStrictEqual(r.destination, { a: 1 });
  assert.strictEqual(j.getRoute(hex(43)).destination, null);
  assert.strictEqual(j.getRoute(hex(1)), null);
  assert.strictEqual(j.bumpRevision(t), 2);
  j.markDelivered(t);
  assert.strictEqual(j.getRoute(t).delivery, 'delivered');
  assert.deepStrictEqual(j.routesFor(L, 'calling').map((x) => x.task_id), [t]);
  assert.deepStrictEqual(j.routesFor(L, 'serving').map((x) => x.task_id), [hex(43)]);
  j.close();
});
