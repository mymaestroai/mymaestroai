'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { Keystore } = require('../lib/wallet/keystore');
const { createOutflowWatch } = require('../lib/wallet/outflow-watch');

const FAST = { N: 1 << 10, r: 8, p: 1 };
const PASS = 'correct horse battery';
const KEY = '0x' + '11'.repeat(32);
const mkKs = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-')); return new Keystore({ file: path.join(d, 'data', 'wallet-keystore.json'), kdf: FAST, backupDir: path.join(d, 'backups') }); };

// Fake timers: nothing real ever runs.
function fakeTimers() {
  const t = { set: [], cleared: [] };
  t.setTimer = (fn, ms) => { const h = { fn, ms, unrefd: false, unref() { this.unrefd = true; return this; } }; t.set.push(h); return h; };
  t.clearTimer = (h) => { t.cleared.push(h); };
  return t;
}
const mkWatch = (service, t) => createOutflowWatch({ service, setTimer: t.setTimer, clearTimer: t.clearTimer });
const stub = (ks, calls = []) => ({ keystore: ks, checkOutflows: async (n) => { calls.push(n); return []; } });

describe('outflow watch timer', () => {
  it('no wallet -> no timer', () => {
    const ks = mkKs(); const t = fakeTimers(); const w = mkWatch(stub(ks), t);
    assert.strictEqual(w.ensure(), false); assert.strictEqual(w.running(), false); assert.strictEqual(t.set.length, 0);
    ks.init(PASS); assert.strictEqual(w.ensure(), false); assert.strictEqual(t.set.length, 0);   // keystore with no wallet
  });

  it('wallet present -> one unref\'d timer every 60 s; each tick checks base', async () => {
    const ks = mkKs(); ks.init(PASS); ks.createWallet('bot-one');
    const t = fakeTimers(); const calls = []; const w = mkWatch(stub(ks, calls), t);
    assert.strictEqual(w.ensure(), true); assert.strictEqual(w.running(), true);
    assert.strictEqual(t.set.length, 1); assert.strictEqual(t.set[0].ms, 60000); assert.strictEqual(t.set[0].unrefd, true);
    t.set[0].fn(); t.set[0].fn();
    assert.deepStrictEqual(calls, ['base', 'base']);
  });

  it('ensure twice -> one timer; stop clears it', () => {
    const ks = mkKs(); ks.init(PASS); ks.createWallet('bot-one');
    const t = fakeTimers(); const w = mkWatch(stub(ks), t);
    w.ensure(); w.ensure(); assert.strictEqual(t.set.length, 1);
    w.stop(); assert.strictEqual(w.running(), false); assert.strictEqual(t.cleared.length, 1);
    w.stop(); assert.strictEqual(t.cleared.length, 1);
  });

  it('a created wallet starts the timer through the hook', () => {
    const ks = mkKs(); ks.init(PASS); const t = fakeTimers(); const w = mkWatch(stub(ks), t);
    w.ensure(); assert.strictEqual(w.running(), false);
    ks.createWallet('bot-one'); assert.strictEqual(w.running(), true); assert.strictEqual(t.set.length, 1);
  });

  it('an imported wallet (key, then seed) starts the timer through the hook', () => {
    const ks = mkKs(); ks.init(PASS); const t = fakeTimers(); const w = mkWatch(stub(ks), t);
    w.ensure(); ks.importWallet('bot-key', KEY); assert.strictEqual(w.running(), true); assert.strictEqual(t.set.length, 1);
    const ks2 = mkKs(); ks2.init(PASS); const t2 = fakeTimers(); const w2 = mkWatch(stub(ks2), t2);
    w2.ensure(); ks2.importWallet('bot-seed', 'test test test test test test test test test test test junk'); assert.strictEqual(w2.running(), true);
  });

  it('a throwing hook never fails the wallet creation or import', () => {
    const ks = mkKs(); ks.init(PASS); ks.onWalletAdded = () => { throw new Error('boom'); };
    const w = ks.createWallet('bot-one'); assert.match(w.address, /^0x[0-9a-fA-F]{40}$/);
    ks.importWallet('bot-two', KEY); assert.deepStrictEqual(ks.list().map(x => x.name), ['bot-one', 'bot-two']);
  });

  it('a keystore that exists but cannot be read starts the timer', () => {
    const ks = mkKs(); ks.init(PASS); fs.writeFileSync(ks.file, '{ not json');
    const t = fakeTimers(); const w = mkWatch(stub(ks), t);
    assert.strictEqual(w.ensure(), true); assert.strictEqual(t.set.length, 1);
  });

  it('a failing service or checkOutflows never throws out of ensure or a tick', async () => {
    assert.doesNotThrow(() => createOutflowWatch({ service: () => { throw new Error('no service'); } }).ensure());
    const ks = mkKs(); ks.init(PASS); ks.createWallet('bot-one'); const t = fakeTimers();
    const w = mkWatch({ keystore: ks, checkOutflows: () => Promise.reject(new Error('rpc down')) }, t);
    w.ensure(); assert.doesNotThrow(() => t.set[0].fn());
    const w2 = mkWatch({ keystore: ks, checkOutflows: () => { throw new Error('sync'); } }, fakeTimers());
    const t2 = fakeTimers(); const w3 = mkWatch({ keystore: ks, checkOutflows: () => { throw new Error('sync'); } }, t2);
    w3.ensure(); assert.doesNotThrow(() => t2.set[0].fn());
    await new Promise(r => setImmediate(r));   // no unhandled rejection
    void w2;
  });

  it('a tick that finds an empty, missing or unreadable keystore checks nothing and keeps the timer', () => {
    const ks = mkKs(); ks.init(PASS); ks.createWallet('bot-one'); const t = fakeTimers(); const calls = [];
    const s = { keystore: ks, checkOutflows: async (n) => { calls.push(n); } }; const w = mkWatch(s, t);
    w.ensure();
    const keep = fs.readFileSync(ks.file, 'utf8'); fs.writeFileSync(ks.file, '{ bad');
    t.set[0].fn(); assert.strictEqual(w.running(), true);
    const doc = JSON.parse(keep); doc.wallets = []; fs.writeFileSync(ks.file, JSON.stringify(doc));
    t.set[0].fn(); assert.strictEqual(w.running(), true);
    fs.renameSync(ks.file, ks.file + '.moved');   // gone for a moment, as while a restore replaces it
    t.set[0].fn(); assert.strictEqual(w.running(), true); assert.deepStrictEqual(calls, []);
    fs.writeFileSync(ks.file, keep);
    t.set[0].fn(); assert.deepStrictEqual(calls, ['base']);
  });

  it('server.js: no unconditional interval; ensure at start and in the wallet route', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(!/checkOutflows/.test(src), 'server.js no longer runs checkOutflows itself');
    assert.ok(/createOutflowWatch\(/.test(src));
    assert.ok(/^outflowWatch\.ensure\(\);/m.test(src), 'ensure at start-up');
    const route = src.slice(src.indexOf("if (pathname.startsWith('/api/wallet/')) {"));
    assert.ok(/^\s*outflowWatch\.ensure\(\);/.test(route.slice(route.indexOf('\n') + 1)), 'ensure first in the wallet route');
  });
});
