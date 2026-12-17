'use strict';
// lib/net/index.js createNet: the message layer (package M) is made, fed and stopped by the core, through the test hooks
// (deliver, createMessenger, tasks, linkTools, shares). No real messenger, no database, no socket.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const libPath = (n) => path.join(__dirname, '..', 'lib', 'net', n);
const { createNet } = require(libPath('index'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-core-msg-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

let counter = 0;
function freshDir() {
  const dir = path.join(root, `d${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return dir;
}

/** A links store that also emits 'changed' like the real one. */
function fakeLinks() {
  const ee = new EventEmitter();
  ee.create = () => null; ee.get = () => null; ee.list = () => []; ee.update = () => null; ee.remove = () => false;
  return ee;
}

/** The test hooks, all recording into one ordered call list. */
function hooks() {
  const calls = [];
  const created = [];
  const messengers = [];
  const shareListeners = new Set();
  const sharesHook = {
    onChange(fn) { shareListeners.add(fn); calls.push('shares.onChange'); return () => { shareListeners.delete(fn); calls.push('shares.unsubscribe'); }; },
  };
  const tasksHook = { tag: 'tasks' };
  const linkTools = {
    configure(o) { calls.push(['configure', o]); },
    bind(m) { calls.push(['bind', m]); },
    unbind() { calls.push('unbind'); },
    deliver: async () => {},
  };
  const deliver = async () => 'delivered';
  const createMessenger = (opts) => {
    calls.push('create');
    created.push(opts);
    const m = {
      opts, started: 0, stopped: 0, changed: [], refreshed: [], activated: [],
      start() { calls.push('start'); this.started++; },
      stop() { calls.push('stop'); this.stopped++; },
      onLinkChanged(id, o) { calls.push(['onLinkChanged', id, o]); this.changed.push([id, o]); },
      refreshRoster(id) { calls.push(['refreshRoster', id]); this.refreshed.push(id); },
      activate(o) { calls.push(['activate', o]); this.activated.push(o); },
    };
    messengers.push(m);
    return m;
  };
  return { calls, created, messengers, shareListeners, sharesHook, tasksHook, linkTools, deliver, createMessenger };
}

function makeNet(over = {}) {
  const h = hooks();
  const state = { on: true };
  const links = fakeLinks();
  const n = createNet({
    dataDir: freshDir(), links, isOn: () => state.on, getSettings: () => ({}),
    deliver: h.deliver, createMessenger: h.createMessenger, tasks: h.tasksHook, linkTools: h.linkTools, shares: h.sharesHook,
    ...over,
  });
  return { n, h, state, links };
}

test('links off: no messenger is made, nothing is configured or hooked', async () => {
  const { n, h, state, links } = makeNet();
  state.on = false;
  await n.start();
  await n.applySettings();
  assert.equal(h.created.length, 0);
  assert.equal(n.messenger(), null);
  assert.deepEqual(h.calls, []);
  assert.equal(links.listenerCount('changed'), 0, 'the links listener is not hooked while off');
  await n.stop();
  assert.deepEqual(h.calls, []);
});

test('links on: applySettings makes and starts the messenger once, with the core\'s pieces; configure before start, bind after', async () => {
  const { n, h } = makeNet();
  await n.applySettings();
  await n.applySettings();
  await n.start();
  assert.equal(h.created.length, 1, 'made once');
  const m = h.messengers[0];
  assert.equal(m.started, 1);
  assert.equal(n.messenger(), m);
  const o = h.created[0];
  assert.equal(o.manager, n.connections);
  assert.equal(o.links, h.sharesHook);
  assert.equal(o.tasks, h.tasksHook);
  assert.equal(o.deliver, h.deliver, 'deliver passed through');
  assert.equal(typeof o.dataDir, 'string');
  assert.ok(path.isAbsolute(o.dataDir));
  assert.equal(typeof o.isOn, 'function');
  assert.ok(o.rules && typeof o.rules === 'object', 'the rules module');
  const names = h.calls.map((c) => (Array.isArray(c) ? c[0] : c));
  const iConfigure = names.indexOf('configure');
  const iCreate = names.indexOf('create');
  const iStart = names.indexOf('start');
  const iBind = names.indexOf('bind');
  assert.ok(iConfigure >= 0 && iConfigure < iCreate, 'configure before the messenger is made');
  assert.ok(iCreate < iStart && iStart < iBind, 'start before bind');
  assert.equal(names.filter((x) => x === 'configure').length, 1);
  assert.equal(names.filter((x) => x === 'bind').length, 1);
  assert.deepEqual(h.calls[iConfigure][1], { dataDir: o.dataDir });
  assert.equal(h.calls[iBind][1], m);
  assert.ok(names.indexOf('shares.onChange') >= 0, 'the share change hook is set');
  assert.equal(h.shareListeners.size, 1);
  await n.stop();
});

test('without a deliver hook the messenger delivers through the link-tools hook', async () => {
  const delivered = [];
  const { n, h } = makeNet({ deliver: null, linkTools: { configure() {}, bind() {}, unbind() {}, deliver: async (x) => { delivered.push(x); return 'ok'; } } });
  await n.applySettings();
  assert.equal(typeof h.created[0].deliver, 'function');
  assert.equal(await h.created[0].deliver({ a: 1 }), 'ok');
  assert.deepEqual(delivered, [{ a: 1 }]);
  await n.stop();
});

test('a links changed event and a shares change reach onLinkChanged(id, {narrowed}) then refreshRoster(id)', async () => {
  const { n, h, links } = makeNet();
  await n.applySettings();
  const m = h.messengers[0];
  // links: create -> not narrowed; any other type -> narrowed
  links.emit('changed', { id: 'lk-1', type: 'create' });
  links.emit('changed', { id: 'lk-1', type: 'update' });
  links.emit('changed', { id: 'lk-2', type: 'remove' });
  assert.deepEqual(m.changed, [['lk-1', { narrowed: false }], ['lk-1', { narrowed: true }], ['lk-2', { narrowed: true }]]);
  assert.deepEqual(m.refreshed, ['lk-1', 'lk-1', 'lk-2']);
  // order: onLinkChanged then refreshRoster for each event
  const seq = h.calls.filter((c) => Array.isArray(c) && (c[0] === 'onLinkChanged' || c[0] === 'refreshRoster')).map((c) => `${c[0]}:${c[1]}`);
  assert.deepEqual(seq, ['onLinkChanged:lk-1', 'refreshRoster:lk-1', 'onLinkChanged:lk-1', 'refreshRoster:lk-1', 'onLinkChanged:lk-2', 'refreshRoster:lk-2']);
  // an event without an id reaches nothing
  links.emit('changed', {});
  links.emit('changed', undefined);
  assert.equal(m.changed.length, 3);
  // shares: narrowed false is passed as false, anything else (also no options) as true
  const [listener] = [...h.shareListeners];
  listener('lk-3', { narrowed: false });
  listener('lk-3', { narrowed: true });
  listener('lk-4');
  assert.deepEqual(m.changed.slice(3), [['lk-3', { narrowed: false }], ['lk-3', { narrowed: true }], ['lk-4', { narrowed: true }]]);
  assert.deepEqual(m.refreshed.slice(3), ['lk-3', 'lk-3', 'lk-4']);
  // a messenger that throws in onLinkChanged does not stop the roster refresh or the event
  m.onLinkChanged = () => { throw new Error('boom'); };
  assert.doesNotThrow(() => links.emit('changed', { id: 'lk-5', type: 'update' }));
  assert.equal(m.refreshed[m.refreshed.length - 1], 'lk-5');
  await n.stop();
});

test('switching off stops the messenger, unbinds the tools and removes the listeners; switching on again makes a new one', async () => {
  const { n, h, state, links } = makeNet();
  await n.applySettings();
  const m = h.messengers[0];
  assert.equal(links.listenerCount('changed'), 1);
  const [listener] = [...h.shareListeners];
  state.on = false;
  await n.applySettings();
  assert.equal(m.stopped, 1);
  assert.equal(n.messenger(), null);
  assert.ok(h.calls.includes('unbind'));
  assert.ok(h.calls.includes('shares.unsubscribe'));
  assert.equal(h.shareListeners.size, 0);
  assert.equal(links.listenerCount('changed'), 0);
  // a later change reaches nothing
  const seen = m.changed.length;
  links.emit('changed', { id: 'lk-9', type: 'update' });
  listener('lk-9', { narrowed: true });   // a stale listener that was kept anyway finds no messenger
  assert.equal(m.changed.length, seen);
  // stop() twice is quiet
  await n.stop();
  assert.equal(m.stopped, 1);
  // on again: a new messenger, hooked again
  state.on = true;
  await n.applySettings();
  assert.equal(h.created.length, 2);
  assert.notEqual(n.messenger(), m);
  assert.equal(h.shareListeners.size, 1);
  await n.stop();
  assert.equal(h.messengers[1].stopped, 1);
});

test('stop() stops the messenger and unbinds the tools', async () => {
  const { n, h } = makeNet();
  await n.start();
  const m = h.messengers[0];
  await n.stop();
  assert.equal(m.stopped, 1);
  assert.equal(n.messenger(), null);
  assert.ok(h.calls.includes('unbind'));
  const names = h.calls.map((c) => (Array.isArray(c) ? c[0] : c));
  assert.ok(names.lastIndexOf('unbind') < names.lastIndexOf('stop'), 'tools unbound before the messenger stops');
  assert.equal(h.shareListeners.size, 0);
});

test('a createMessenger that throws leaves applySettings resolving; the core still runs and a later pass tries again', async () => {
  const logs = [];
  let fail = true;
  const h = hooks();
  const { n, state } = makeNet({
    log: (m) => logs.push(m),
    createMessenger: (o) => { if (fail) throw Object.assign(new Error('no database'), { code: 'EBROKEN' }); return h.createMessenger(o); },
    linkTools: h.linkTools, shares: h.sharesHook, tasks: h.tasksHook, deliver: h.deliver,
  });
  await n.applySettings();   // resolves
  assert.equal(n.messenger(), null);
  assert.ok(logs.some((l) => /message layer not started \(EBROKEN\)/.test(l)));
  assert.ok(!h.calls.includes('bind'), 'never bound');
  assert.equal(n.status().on, true, 'the core still answers');
  assert.equal(h.shareListeners.size, 1, 'the core still hooked its listeners');
  fail = false;
  await n.applySettings();
  assert.equal(h.created.length, 1, 'a later pass made it');
  assert.ok(n.messenger());
  state.on = false;
  await n.applySettings();
});

test('a messenger whose start() throws is not kept and not bound', async () => {
  const h = hooks();
  const { n } = makeNet({
    createMessenger: (o) => { const m = h.createMessenger(o); m.start = () => { throw new Error('bad start'); }; return m; },
    linkTools: h.linkTools, shares: h.sharesHook, tasks: h.tasksHook, deliver: h.deliver,
  });
  await n.applySettings();
  assert.equal(n.messenger(), null);
  assert.ok(!h.calls.some((c) => Array.isArray(c) && c[0] === 'bind'));
});

// ── pairing activation: createPairing is not injectable, so the pairing module is replaced in the require cache for one fresh load of index.js ──
function withFakePairing(fn) {
  const pairingKey = require.resolve(libPath('pairing'));
  const indexKey = require.resolve(libPath('index'));
  const oldPairing = require.cache[pairingKey];
  const oldIndex = require.cache[indexKey];
  const captured = [];
  require.cache[pairingKey] = {
    id: pairingKey, filename: pairingKey, loaded: true, children: [], paths: [],
    exports: {
      createPairing(opts) {
        captured.push(opts);
        return { stop: async () => {}, cancel: async () => {}, status: () => ({ state: 'idle' }), open: async () => { throw new Error('unused'); }, redeem: async () => { throw new Error('unused'); } };
      },
    },
  };
  delete require.cache[indexKey];
  try {
    const fresh = require(indexKey);
    return fn(fresh, captured);
  } finally {
    if (oldPairing) require.cache[pairingKey] = oldPairing; else delete require.cache[pairingKey];
    if (oldIndex) require.cache[indexKey] = oldIndex; else delete require.cache[indexKey];
  }
}

test('pairing activation: onActivate records the link with the messenger first, then calls the caller\'s own onActivate', () => {
  const h = hooks();
  const order = [];
  const own = async (info) => { order.push('own'); h.calls.push(['own', info]); return 'own-result'; };
  return withFakePairing(async (fresh, captured) => {
    const n = fresh.createNet({
      dataDir: freshDir(), links: fakeLinks(), isOn: () => true, getSettings: () => ({}),
      deliver: h.deliver, createMessenger: h.createMessenger, tasks: h.tasksHook, linkTools: h.linkTools, shares: h.sharesHook, onActivate: own,
    });
    assert.equal(captured.length, 1);
    const activate = captured[0].onActivate;
    assert.equal(typeof activate, 'function');
    // a pairing finishing before the first applySettings still gets its journal row: the messenger is made on first need
    const out = await activate({ linkId: 'lk-new', kind: 'install', role: 'listener', peerName: 'Peer' });
    assert.equal(out, 'own-result');
    assert.equal(h.created.length, 1);
    const m = h.messengers[0];
    assert.deepEqual(m.activated, [{ linkId: 'lk-new', kind: 'install', role: 'listener' }], 'only linkId, kind and role');
    const names = h.calls.map((c) => (Array.isArray(c) ? c[0] : c));
    assert.ok(names.indexOf('activate') < names.indexOf('own'), 'the messenger first, then the caller');
    // a second activation uses the same messenger
    await activate({ linkId: 'lk-two', kind: 'device', role: 'dialer', peerName: '' });
    assert.equal(h.created.length, 1);
    assert.equal(m.activated.length, 2);
    assert.deepEqual(m.activated[1], { linkId: 'lk-two', kind: 'device', role: 'dialer' });
    await n.stop();
  });
});

test('pairing activation: without a caller onActivate it still records; a messenger that cannot record fails the pairing', async () => {
  const h = hooks();
  await withFakePairing(async (fresh, captured) => {
    const n = fresh.createNet({
      dataDir: freshDir(), links: fakeLinks(), isOn: () => true,
      deliver: h.deliver, createMessenger: h.createMessenger, tasks: h.tasksHook, linkTools: h.linkTools, shares: h.sharesHook,
    });
    assert.equal(await captured[0].onActivate({ linkId: 'lk-a', kind: 'install', role: 'dialer' }), undefined);
    assert.equal(h.messengers[0].activated.length, 1);
    h.messengers[0].activate = () => { throw Object.assign(new Error('journal'), { code: 'EJOURNAL' }); };
    await assert.rejects(captured[0].onActivate({ linkId: 'lk-b', kind: 'install', role: 'dialer' }), (e) => e.code === 'EJOURNAL');
    await n.stop();
  });
});

test('pairing activation: links off, or a messenger that cannot be made, throws code unavailable and never calls the caller\'s onActivate', async () => {
  const h = hooks();
  let ownCalls = 0;
  await withFakePairing(async (fresh, captured) => {
    const state = { on: false };
    const n = fresh.createNet({
      dataDir: freshDir(), links: fakeLinks(), isOn: () => state.on,
      deliver: h.deliver, createMessenger: h.createMessenger, tasks: h.tasksHook, linkTools: h.linkTools, shares: h.sharesHook, onActivate: async () => { ownCalls++; },
    });
    await assert.rejects(captured[0].onActivate({ linkId: 'lk-x', kind: 'install', role: 'listener' }), (e) => e.code === 'unavailable');
    assert.equal(h.created.length, 0);
    assert.equal(ownCalls, 0);
    state.on = true;
    const n2 = fresh.createNet({
      dataDir: freshDir(), links: fakeLinks(), isOn: () => true,
      deliver: h.deliver, createMessenger: () => { throw new Error('cannot'); }, tasks: h.tasksHook, linkTools: h.linkTools, shares: h.sharesHook, onActivate: async () => { ownCalls++; },
    });
    await assert.rejects(captured[1].onActivate({ linkId: 'lk-y', kind: 'install', role: 'listener' }), (e) => e.code === 'unavailable');
    assert.equal(ownCalls, 0);
    await n.stop();
    await n2.stop();
  });
});

test('source: createPairing receives onActivate: activateLink, and doApply makes the messenger before the listener and the dialer', () => {
  const src = fs.readFileSync(libPath('index.js'), 'utf8');
  assert.match(src, /createPairing\(\{[^}]*onActivate: activateLink/);
  const apply = src.slice(src.indexOf('async function doApply()'));
  const iMsg = apply.indexOf('ensureMessenger();');
  assert.ok(iMsg > 0);
  assert.ok(iMsg < apply.indexOf('listener.start()'), 'before the listener');
  assert.ok(iMsg < apply.indexOf('dialer.start()'), 'before the dialer');
  assert.match(src, /async function stopAll\(\) \{[\s\S]*stopMessenger\(\)/);
});
