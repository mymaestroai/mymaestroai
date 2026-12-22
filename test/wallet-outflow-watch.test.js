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
// Fake retry timers and a fake folder watcher: no real timer or fs.watch in the old tests (adapted
// because ensure() now schedules a retry / opens a watch for an install without a wallet).
const { EventEmitter } = require('events');
function fakeRetry() {
  const r = { set: [], cleared: [] };
  r.setRetry = (fn, ms) => { const h = { fn, ms, unrefd: false, unref() { this.unrefd = true; return this; } }; r.set.push(h); return h; };
  r.clearRetry = (h) => { r.cleared.push(h); };
  r.pending = () => r.set.filter(h => !r.cleared.includes(h) && !h.fired);
  r.fire = () => { const h = r.pending()[0]; h.fired = true; h.fn(); return h; };
  return r;
}
function fakeWatch() {
  const w = { opened: [], throwNext: false };
  w.watchDir = (dir, cb) => {
    if (w.throwNext) throw new Error('ENOENT');
    const e = new EventEmitter(); e.dir = dir; e.cb = cb; e.closed = 0; e.close = () => { e.closed++; };
    w.opened.push(e); return e;
  };
  w.open = () => w.opened.filter(e => !e.closed);
  return w;
}
const mkWatch = (service, t, extra = {}) => createOutflowWatch({ service, setTimer: t.setTimer, clearTimer: t.clearTimer,
  setRetry: fakeRetry().setRetry, clearRetry: () => {}, watchDir: fakeWatch().watchDir, ...extra });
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
    assert.doesNotThrow(() => createOutflowWatch({ service: () => { throw new Error('no service'); }, setRetry: fakeRetry().setRetry }).ensure());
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

  it('server.js: applyAtBoot( comes before the start-up ensure(), which is at top level', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const a = src.indexOf('applyAtBoot('), e = src.search(/^outflowWatch\.ensure\(\);/m);
    assert.ok(a >= 0 && e >= 0 && a < e, 'a restored keystore is in place before ensure()');
    assert.ok(/^const outflowWatch = /m.test(src));
  });
});

// A populated keystore file made elsewhere, ready to be renamed into a folder.
const populatedFile = () => { const k = mkKs(); k.init(PASS); k.createWallet('bot-one'); return k.file; };
const emptyDirKs = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-')); return new Keystore({ file: path.join(d, 'wallet-keystore.json'), kdf: FAST, backupDir: path.join(d, 'backups') }); };

describe('outflow watch: retry when the service cannot be obtained', () => {
  it('factory throws twice, then a populated keystore: retries at 30 s, 60 s, then one minute timer and the hook', () => {
    const ks = mkKs(); ks.init(PASS); ks.createWallet('bot-one');
    let n = 0; const t = fakeTimers(); const r = fakeRetry();
    const w = createOutflowWatch({ service: () => { if (++n <= 2) throw new Error('not yet'); return stub(ks); },
      setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fakeWatch().watchDir });
    assert.strictEqual(w.ensure(), false);
    assert.deepStrictEqual(r.set.map(h => h.ms), [30000]); assert.strictEqual(r.set[0].unrefd, true);
    r.fire(); assert.deepStrictEqual(r.set.map(h => h.ms), [30000, 60000]); assert.strictEqual(t.set.length, 0);
    r.fire(); assert.strictEqual(w.running(), true); assert.strictEqual(t.set.length, 1); assert.strictEqual(t.set[0].ms, 60000);
    assert.strictEqual(r.pending().length, 0); assert.strictEqual(typeof ks.onWalletAdded, 'function');
    ks.createWallet('bot-two'); assert.strictEqual(t.set.length, 1, 'the hook does not add a second timer');
  });

  it('a service without a keystore, and a hook that cannot be attached, are retried too', () => {
    const r = fakeRetry(); let svc = {};
    const w = createOutflowWatch({ service: () => svc, setRetry: r.setRetry, clearRetry: r.clearRetry });
    w.ensure(); assert.strictEqual(r.pending().length, 1);
    const frozen = Object.freeze({ exists: () => false, list: () => [] });
    svc = { keystore: frozen }; r.fire();
    // 'use strict' makes the assignment throw on a frozen object: retried
    assert.strictEqual(r.pending().length, 1); assert.strictEqual(r.pending()[0].ms, 60000);
  });

  it('delays double and cap at 15 minutes, then stay there', () => {
    const r = fakeRetry();
    const w = createOutflowWatch({ service: () => { throw new Error('down'); }, setRetry: r.setRetry, clearRetry: r.clearRetry });
    w.ensure(); for (let i = 0; i < 9; i++) r.fire();
    assert.deepStrictEqual(r.set.map(h => h.ms), [30000, 60000, 120000, 240000, 480000, 900000, 900000, 900000, 900000, 900000]);
  });

  it('many ensure() calls while failing keep one pending retry', () => {
    const r = fakeRetry();
    const w = createOutflowWatch({ service: () => { throw new Error('down'); }, setRetry: r.setRetry, clearRetry: r.clearRetry });
    for (let i = 0; i < 20; i++) w.ensure();
    assert.strictEqual(r.set.length, 1); assert.strictEqual(r.pending().length, 1);
  });

  it('a successful ensure() from elsewhere cancels the pending retry and resets the delay', () => {
    const ks = mkKs(); ks.init(PASS); ks.createWallet('bot-one'); let up = false; const t = fakeTimers(); const r = fakeRetry();
    const w = createOutflowWatch({ service: () => { if (!up) throw new Error('down'); return stub(ks); },
      setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry });
    w.ensure(); r.fire(); assert.strictEqual(r.pending()[0].ms, 60000);
    up = true; assert.strictEqual(w.ensure(), true);
    assert.strictEqual(r.pending().length, 0); assert.strictEqual(t.set.length, 1);
  });

  it('an unreadable keystore file still counts as a wallet', () => {
    const ks = emptyDirKs(); ks.init(PASS); fs.writeFileSync(ks.file, '{ nope'); const t = fakeTimers(); const r = fakeRetry();
    const w = createOutflowWatch({ service: stub(ks), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fakeWatch().watchDir });
    assert.strictEqual(w.ensure(), true); assert.strictEqual(r.set.length, 0);
  });
});

describe('outflow watch: a keystore put in place while running', () => {
  it('injected watcher: rename of a populated file starts the timer without a wallet request; a tick checks base', () => {
    const ks = emptyDirKs(); const t = fakeTimers(); const fw = fakeWatch(); const r = fakeRetry(); const calls = [];
    const w = createOutflowWatch({ service: stub(ks, calls), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fw.watchDir });
    assert.strictEqual(w.ensure(), false); assert.strictEqual(w.ensure(), false);
    assert.strictEqual(fw.opened.length, 1, 'one watcher at most'); assert.strictEqual(fw.opened[0].dir, path.dirname(ks.file));
    assert.strictEqual(r.pending().length, 0, 'no polling while the watch works');
    fs.renameSync(populatedFile(), ks.file);
    fw.opened[0].cb('rename', path.basename(ks.file));
    assert.strictEqual(w.running(), true); assert.strictEqual(t.set.length, 1);
    assert.strictEqual(fw.opened[0].closed, 1, 'watcher closed once the timer runs');
    t.set[0].fn(); assert.deepStrictEqual(calls, ['base']);
  });

  it('real fs.watch in a temp dir: the renamed file starts the timer (polled up to 5 s)', async () => {
    const ks = emptyDirKs(); const t = fakeTimers(); const calls = [];
    const w = createOutflowWatch({ service: stub(ks, calls), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: fakeRetry().setRetry, clearRetry: () => {} });
    try {
      assert.strictEqual(w.ensure(), false);
      fs.renameSync(populatedFile(), ks.file);
      const until = Date.now() + 5000;
      while (!w.running() && Date.now() < until) await new Promise(r => setTimeout(r, 25));
      assert.strictEqual(w.running(), true); assert.strictEqual(t.set.length, 1);
      t.set[0].fn(); assert.deepStrictEqual(calls, ['base']);
    } finally { w.stop(); }
  });

  it('events for other file names do nothing (the keystore is not even read)', () => {
    const ks = emptyDirKs(); let lists = 0, exists = 0; const fw = fakeWatch(); const t = fakeTimers();
    const spy = { file: ks.file, exists: () => { exists++; return false; }, list: () => { lists++; return []; } };
    const w = createOutflowWatch({ service: stub(spy), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: fakeRetry().setRetry, clearRetry: () => {}, watchDir: fw.watchDir });
    w.ensure(); const e0 = exists, l0 = lists;
    fw.opened[0].cb('change', 'agents.json'); fw.opened[0].cb('rename', 'wallet-keystore.json.tmp');
    assert.strictEqual(exists, e0); assert.strictEqual(lists, l0); assert.strictEqual(w.running(), false);
    fw.opened[0].cb('rename', null); assert.ok(exists > e0, 'a missing file name is rechecked');
  });

  it('watcher error: closed, retry scheduled, later recovers', () => {
    const ks = emptyDirKs(); const fw = fakeWatch(); const r = fakeRetry(); const t = fakeTimers();
    const w = createOutflowWatch({ service: stub(ks), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fw.watchDir });
    w.ensure(); fw.opened[0].emit('error', new Error('EMFILE'));
    assert.strictEqual(fw.opened[0].closed, 1); assert.strictEqual(r.pending().length, 1); assert.strictEqual(r.pending()[0].ms, 30000);
    fs.renameSync(populatedFile(), ks.file);   // arrives while nothing watches
    r.fire(); assert.strictEqual(w.running(), true); assert.strictEqual(t.set.length, 1);
    assert.strictEqual(fw.open().length, 0);
  });

  it('watcher error, then the folder is still unwatchable, then it recovers: retry keeps going and re-watches', () => {
    const ks = emptyDirKs(); const fw = fakeWatch(); const r = fakeRetry();
    const w = createOutflowWatch({ service: stub(ks), setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fw.watchDir, setTimer: fakeTimers().setTimer });
    w.ensure(); fw.opened[0].emit('error', new Error('x'));
    fw.throwNext = true; r.fire(); assert.strictEqual(r.pending()[0].ms, 60000);
    fw.throwNext = false; r.fire(); assert.strictEqual(fw.open().length, 1); assert.strictEqual(r.pending().length, 0);
  });

  it('watchDir throwing (folder missing) -> retry schedule; ensure() does not throw', () => {
    const ks = mkKs();   // its data folder does not exist: the real fs.watch throws ENOENT
    const r = fakeRetry(); const t = fakeTimers();
    const w = createOutflowWatch({ service: stub(ks), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry });
    assert.doesNotThrow(() => w.ensure()); assert.strictEqual(w.running(), false);
    assert.deepStrictEqual(r.pending().map(h => h.ms), [30000]);
    r.fire(); assert.deepStrictEqual(r.pending().map(h => h.ms), [60000]);
    ks.init(PASS); ks.createWallet('bot-one');   // folder and wallet now exist
    // the hook (attached at the first ensure) already started the timer and cancelled the retry
    assert.strictEqual(w.running(), true); assert.strictEqual(r.pending().length, 0);
  });

  it('watchDir throwing, folder appears with a file but no hook call: the retry finds it', () => {
    const ks = mkKs(); const r = fakeRetry(); const t = fakeTimers();
    const w = createOutflowWatch({ service: stub(ks), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry });
    w.ensure(); const other = populatedFile(); fs.mkdirSync(path.dirname(ks.file), { recursive: true }); fs.renameSync(other, ks.file);
    r.fire(); assert.strictEqual(w.running(), true); assert.strictEqual(r.pending().length, 0);
  });

  it('a keystore without a file path and no wallet is rechecked on the retry schedule, harmlessly', () => {
    const r = fakeRetry(); const t = fakeTimers(); const fw = fakeWatch();
    const w = createOutflowWatch({ service: stub({ exists: () => false, list: () => [] }), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fw.watchDir });
    assert.strictEqual(w.ensure(), false); assert.strictEqual(fw.opened.length, 0); assert.strictEqual(r.pending().length, 1);
    w.ensure(); assert.strictEqual(r.pending().length, 1);
  });

  it('a keystore appearing between the first check and the watch is caught', () => {
    const ks = emptyDirKs(); const t = fakeTimers(); const r = fakeRetry(); let closed = 0;
    const w = createOutflowWatch({ service: stub(ks), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry,
      watchDir: () => { fs.renameSync(populatedFile(), ks.file); return { close: () => { closed++; } }; } });
    assert.strictEqual(w.ensure(), true); assert.strictEqual(t.set.length, 1); assert.strictEqual(closed, 1);
  });

  it('a watcher that fires inside watchDir does not recurse; ensure never throws', () => {
    const ks = emptyDirKs(); const t = fakeTimers(); let ensureCalls = 0; let w;
    w = createOutflowWatch({ service: () => { ensureCalls++; return stub(ks); }, setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: fakeRetry().setRetry, clearRetry: () => {},
      watchDir: (d, cb) => { cb('rename', path.basename(ks.file)); cb('rename', null); return { close() {} }; } });
    assert.doesNotThrow(() => w.ensure()); assert.strictEqual(ensureCalls, 1);
  });

  it('stop() clears the timer, the retry and the watcher', () => {
    const ks = emptyDirKs(); const fw = fakeWatch(); const r = fakeRetry(); const t = fakeTimers();
    const w = createOutflowWatch({ service: stub(ks), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fw.watchDir });
    w.ensure(); fw.opened[0].emit('error', new Error('x'));   // retry pending
    r.fire(); assert.strictEqual(fw.open().length, 1);          // watcher re-opened
    fw.open()[0].emit('error', new Error('y')); assert.strictEqual(r.pending().length, 1);
    w.stop(); assert.strictEqual(r.pending().length, 0);
    r.fire = null; w.ensure(); assert.strictEqual(fw.open().length, 1); w.stop(); assert.strictEqual(fw.open().length, 0);
    // timer too
    const ks2 = mkKs(); ks2.init(PASS); ks2.createWallet('bot-b'); const t2 = fakeTimers();
    const w2 = createOutflowWatch({ service: stub(ks2), setTimer: t2.setTimer, clearTimer: t2.clearTimer, setRetry: fakeRetry().setRetry, clearRetry: () => {} });
    w2.ensure(); w2.stop(); assert.strictEqual(w2.running(), false); assert.strictEqual(t2.cleared.length, 1);
  });

  it('a running timer never stops itself: watcher errors and retries after the start change nothing', () => {
    const ks = emptyDirKs(); const fw = fakeWatch(); const t = fakeTimers(); const r = fakeRetry();
    const w = createOutflowWatch({ service: stub(ks), setTimer: t.setTimer, clearTimer: t.clearTimer, setRetry: r.setRetry, clearRetry: r.clearRetry, watchDir: fw.watchDir });
    w.ensure(); fs.renameSync(populatedFile(), ks.file); fw.opened[0].cb('rename', path.basename(ks.file));
    fw.opened[0].emit('error', new Error('late')); fs.unlinkSync(ks.file); w.ensure();
    assert.strictEqual(w.running(), true); assert.strictEqual(t.cleared.length, 0); assert.strictEqual(r.pending().length, 0);
  });
});
