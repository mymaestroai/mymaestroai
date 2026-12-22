'use strict';
// "Restarting…" only when My Maestro really is restarting. A phone that lost its route to the server (its VPN is off) shows
// "Can't reach your Maestro…" instead. The one pure decision, hubAwayKind, has three identical copies (lib/ui-restart-wait.js,
// app.js, mobile.js); the bar on both pages and on the sign-in / welcome pages shows the words it picks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const RW = require('../lib/ui-restart-wait');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const UNREACHABLE = "Can't reach your Maestro. Check this device's connection (Wi-Fi, mobile data or Tailscale). Trying again…";
const RESTARTING = 'Restarting… this takes a few seconds.';
const fastTimer = (log) => (fn, ms) => { log.push(ms); setImmediate(fn); };
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, clone() { return res(status, body); } });

// the source of `function hubAwayKind` up to its closing brace
function fnSource(src, name) {
  const a = src.indexOf(`function ${name}(`);
  assert.ok(a >= 0, `${name} exists`);
  let depth = 0, i = src.indexOf('{', a);
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(a, i + 1);
}
const flat = (s) => s.split('\n').map((l) => l.trim()).join('\n');
const SOURCES = { 'lib/ui-restart-wait.js': read('lib/ui-restart-wait.js'), 'app.js': read('app.js'), 'mobile.js': read('mobile.js') };
const COPIES = Object.fromEntries(Object.entries(SOURCES).map(([f, s]) => [f, vm.runInNewContext(`(${fnSource(s, 'hubAwayKind')})`, { Number, Date })]));

const T = 1_000_000_000_000;
const CASES = [
  ['a network error (TypeError) is unreachable', { now: T, lastProbe: { error: new TypeError('Failed to fetch') }, online: true, errorSince: T }, 'unreachable'],
  ['a timeout is unreachable', { now: T, lastProbe: { error: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }, errorSince: T }, 'unreachable'],
  ['navigator.onLine === false is unreachable', { now: T, lastProbe: { error: true }, online: false }, 'unreachable'],
  ['no signal at all is unreachable', {}, 'unreachable'],
  ['no signal at all (online true) is unreachable', { now: T, online: true }, 'unreachable'],
  ['a restart this page started is restarting', { now: T, pageStarted: true, lastProbe: { error: true }, errorSince: T - 3000 }, 'restarting'],
  ['an announcement just now is restarting', { now: T, announcedAt: T - 1000, lastProbe: { error: true }, errorSince: T }, 'restarting'],
  ['an announcement 119 s ago is still restarting', { now: T, announcedAt: T - 119000, lastProbe: { error: true }, errorSince: T }, 'restarting'],
  ['an announcement older than 2 minutes is unreachable', { now: T, announcedAt: T - 121000, lastProbe: { error: true }, errorSince: T }, 'unreachable'],
  ['a 502 probe is restarting', { now: T, lastProbe: { status: 502 } }, 'restarting'],
  ['a 503 probe is restarting', { now: T, lastProbe: { status: 503 } }, 'restarting'],
  ['a 504 probe is restarting', { now: T, lastProbe: { status: 504 } }, 'restarting'],
  ['a 500 or 404 probe is no signal', { now: T, lastProbe: { status: 500 } }, 'unreachable'],
  ['restarting, then network errors for over 60 s: unreachable (announced)', { now: T, announcedAt: T - 70000, lastProbe: { error: true }, errorSince: T - 61000 }, 'unreachable'],
  ['restarting, then network errors for over 60 s: unreachable (page started)', { now: T, pageStarted: true, lastProbe: { error: true }, errorSince: T - 61000 }, 'unreachable'],
  ['network errors for 59 s after an announcement: still restarting', { now: T, announcedAt: T - 60000, lastProbe: { error: true }, errorSince: T - 59000 }, 'restarting'],
  ['a 503 probe stays restarting however long it lasts (a proxy answers)', { now: T, announcedAt: T - 500000, lastProbe: { status: 503 }, errorSince: null }, 'restarting'],
  ['offline wins over a restart this page started', { now: T, pageStarted: true, online: false, lastProbe: { error: true }, errorSince: T }, 'unreachable'],
];
for (const [name, input, want] of CASES) {
  test(`hubAwayKind: ${name}`, () => {
    for (const [file, fn] of Object.entries(COPIES)) assert.equal(fn(input), want, `${file}`);
    assert.equal(RW.hubAwayKind(input), want);
  });
}

test('hubAwayKind: the three copies are identical (indentation aside)', () => {
  const [a, b, c] = Object.values(SOURCES).map((s) => flat(fnSource(s, 'hubAwayKind')));
  assert.equal(b, a, 'app.js equals the lib');
  assert.equal(c, a, 'mobile.js equals the lib');
});

test('the unreachable words are the exact sentence, on every page that shows an away bar', () => {
  assert.equal(RW.WORDS.unreachable, UNREACHABLE);
  assert.equal(RW.WORDS.restarting, RESTARTING);
  for (const f of ['app.js', 'mobile.js', 'welcome.html']) assert.ok(read(f).includes(UNREACHABLE), `${f} carries the words`);
});

// ── the shared watcher (login / welcome / both main pages use it) ──
const watcherRun = async (probes, opts = {}) => {
  const shown = []; let i = 0; const waits = [];
  const w = RW.awayWatcher({ fetch: async () => { const p = probes[Math.min(i++, probes.length - 1)]; if (p instanceof Error) throw p; return p; }, setTimer: fastTimer(waits), show: (t) => shown.push(t), ...opts });
  await w.check();
  return { shown, waits };
};

test('watcher: a network error shows the unreachable words, never Restarting', async () => {
  const { shown } = await watcherRun([new TypeError('Failed to fetch'), new TypeError('Failed to fetch'), res(200, {})]);
  assert.deepEqual(shown, [UNREACHABLE]);
});

test('watcher: a 503 / 502 / 504 probe shows Restarting', async () => {
  for (const st of [502, 503, 504]) assert.deepEqual((await watcherRun([res(st, {}), res(200, {})])).shown, [RESTARTING], String(st));
});

test('watcher: back-off and recovery are unchanged (1 s, 2 s, 4 s, then back: hide and onBack once)', async () => {
  const events = [];
  const { waits } = await watcherRun([new TypeError('x'), new TypeError('x'), new TypeError('x'), res(200, {})], { hide: () => events.push('hide'), onBack: () => events.push('back') });
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.deepEqual(events, ['hide', 'back']);
});

test('watcher: a restart this page started reads as Restarting through the stream break, and switches to unreachable after 60 s of network errors', async () => {
  let t = T; const shown = [];
  const state = () => ({ pageStarted: true, announcedAt: 0 });
  let i = 0;
  const w = RW.awayWatcher({
    fetch: async () => { if (i++ >= 6) return res(200, {}); throw new TypeError('Failed to fetch'); },
    now: () => t, state, show: (x) => shown.push(x),
    setTimer: (fn) => { t += 15000; setImmediate(fn); },   // each wait is 15 s on the fake clock
  });
  await w.check();
  assert.equal(shown[0], RESTARTING, 'first tries: this page started the restart');
  assert.equal(shown[shown.length - 1], UNREACHABLE, 'then more than a minute of network errors');
  assert.equal(shown.length, 2, 'the words change once, not on every try');
});

test('watcher: an announcement the hub made counts through the shared state', async () => {
  RW.noteRestartAnnounced();
  try { assert.deepEqual((await watcherRun([new TypeError('x'), res(200, {})])).shown, [RESTARTING]); }
  finally { RW.noteRestartAnnounced(1); }   // (an ancient announcement: no longer counts)
  assert.deepEqual((await watcherRun([new TypeError('x'), res(200, {})])).shown, [UNREACHABLE]);
});

test('sign-in / welcome requests (retryFetch): the words per try follow the same decision', async () => {
  const seen = [];
  const r = await RW.retryFetch('/api/auth/status', {}, {
    fetch: (() => { let n = 0; return async () => { n++; if (n === 1) throw new TypeError('Failed to fetch'); if (n === 2) return res(503, { restarting: true }); return res(200, {}); }; })(),
    setTimer: fastTimer([]), onProbe: (info) => seen.push(RW.awayWords(info)),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(seen, [UNREACHABLE, RESTARTING]);
  assert.equal(RW.awayButtonWords(UNREACHABLE), 'Trying again…');
  assert.equal(RW.awayButtonWords(RESTARTING), RW.WORDS.retrying);
});

// ── the two main pages: their real bar code, with the real shared watcher ──
for (const file of ['app.js', 'mobile.js']) {
  const src = read(file);
  const code = file === 'app.js'
    ? src.slice(src.indexOf('const HUB_UPDATE_WORDS'), src.indexOf('let hubEventSource'))
    : src.slice(src.indexOf('const HUB_UPDATE_WORDS'), src.indexOf('let esLastEventAt'));
  function page(probes) {
    const shown = [];
    let i = 0;
    const body = { prepend(el) { this.el = el; } };
    const ctx = {
      window: { __hubBoot: 'boot-A', HubRestartWait: { ...RW, awayWatcher: (o) => RW.awayWatcher({ ...o, setTimer: fastTimer([]), fetch: async () => { const p = probes[Math.min(i++, probes.length - 1)]; if (p instanceof Error) throw p; return p; } }) } },
      document: { body, createElement: () => ({ setAttribute() {}, remove() {}, set textContent(v) { shown.push(v); }, get textContent() { return ''; }, style: {} }), getElementById: () => null, querySelectorAll: () => [] },
      fetch: async () => { throw new TypeError('Failed to fetch'); },
      setInterval: () => 1, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
      hubResendKept() {}, hubUpdatePlace() {}, location: { reload() {} },
      streams: new Set(), reattaches: new Set(), typingNow: () => false, chats: {}, dialogGuard: { hasChanges: () => false },
      Date, String, Array, Object, Promise, Number,
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    const api = vm.runInContext(`(function () { ${code}\nreturn { watch: hubAwayWatch, onEvent: hubUpdateOnEvent, started: () => { hubPageRestartAt = Date.now(); } }; })()`, ctx);
    return { ...api, shown };
  }

  test(`${file}: a stream break / failed fetch with a network error shows the unreachable words, not Restarting`, async () => {
    const p = page([new TypeError('Failed to fetch'), new TypeError('Failed to fetch'), res(200, {})]);
    await p.watch(false);
    await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(p.shown.slice(0, 1), [UNREACHABLE]);
    assert.ok(!p.shown.includes(RESTARTING), 'never Restarting for a lost route');
  });

  test(`${file}: a 503 probe, a restart this page started and a hub_update restarting announcement all show Restarting`, async () => {
    const a = page([res(503, { restarting: true }), res(200, {})]);
    await a.watch(false); await new Promise((r) => setTimeout(r, 20));
    assert.equal(a.shown[0], RESTARTING, '503 probe');
    const b = page([new TypeError('Failed to fetch'), res(200, {})]);
    b.started();
    await b.watch(false); await new Promise((r) => setTimeout(r, 20));
    assert.equal(b.shown[0], RESTARTING, 'this page started it');
    const c = page([new TypeError('Failed to fetch'), res(200, {})]);
    c.onEvent({ phase: 'restarting', what: 'claude' });
    c.shown.length = 0;
    await c.watch(false); await new Promise((r) => setTimeout(r, 20));
    assert.equal(c.shown[0], RESTARTING, 'announced by the hub');
  });

  test(`${file}: the Restart / update / restore flow marks the page's own restart, and the watcher is given the page's copy`, () => {
    assert.match(src, /RW\.awayWatcher\(\{ show: hubUpdateShow,[^\n]*kindOf: hubAwayKind, state: hubAwayState \}\)/);
    assert.match(src, /hubPageRestartAt = Date\.now\(\)/);
    assert.match(src, /hubAnnouncedAt = Date\.now\(\); hubUpdateShow\(HUB_UPDATE_WORDS\.restarting\)/);
  });
}

test('sign-in and welcome pages: the bar words come from the shared decision; the hub_update restarting event is remembered', () => {
  const login = read('login.html'), welcome = read('welcome.html');
  assert.match(login, /const words = RW\.awayWords\(info\);\s*\n\s*bar\.show\(words\)/);
  assert.match(welcome, /const words = RW \? RW\.awayWords\(info\) : HUB_UPDATE_WORDS\.restarting;\s*\n\s*hubUpdateShow\(words\)/);
  assert.match(welcome, /noteRestartAnnounced\(\); hubUpdateShow\(HUB_UPDATE_WORDS\.restarting\)/);
  assert.doesNotMatch(login, /bar\.show\(RW\.WORDS\.restarting\)/);
});

// ── a 503 { status: 'starting' } (the server's first 10 s after any start): "Starting…", unless a restart is going on ──
const STARTING = 'Starting… this takes a few seconds.';
const STARTING_BUTTON = 'Starting…, one moment';
const startingRes = (status = 503, body = { status: 'starting' }) => res(status, body);
const unreadableRes = (status = 503) => ({ status, ok: false, json: async () => { throw new SyntaxError('Unexpected token <'); }, clone() { return unreadableRes(status); } });

const STARTING_CASES = [
  ['starting, nothing says restart', { now: T, lastProbe: { status: 503, starting: true } }, 'starting'],
  ['starting, offline', { now: T, online: false, lastProbe: { status: 503, starting: true } }, 'unreachable'],
  ['starting, this page started a restart', { now: T, pageStarted: true, lastProbe: { status: 503, starting: true } }, 'restarting'],
  ['starting, announced 1 s ago', { now: T, announcedAt: T - 1000, lastProbe: { status: 503, starting: true } }, 'restarting'],
  ['starting, announced 119 s ago', { now: T, announcedAt: T - 119000, lastProbe: { status: 503, starting: true } }, 'restarting'],
  ['starting, announced 121 s ago is a plain start', { now: T, announcedAt: T - 121000, lastProbe: { status: 503, starting: true } }, 'starting'],
  ['a 503 without starting stays restarting', { now: T, lastProbe: { status: 503, starting: false } }, 'restarting'],
  ['a 502 / 504 never says starting', { now: T, lastProbe: { status: 502, starting: true } }, 'restarting'],
  ['starting on a network error is ignored', { now: T, lastProbe: { error: true, starting: true }, errorSince: T }, 'unreachable'],
];
for (const [name, input, want] of STARTING_CASES) {
  test(`hubAwayKind: ${name}`, () => {
    for (const [file, fn] of Object.entries(COPIES)) assert.equal(fn(input), want, `${file}`);
    assert.equal(RW.hubAwayKind(input), want);
  });
}

test('the starting words are the exact sentences, and awayWords / awayButtonWords map the kinds', () => {
  assert.equal(RW.WORDS.starting, STARTING);
  assert.equal(RW.WORDS.startingButton, STARTING_BUTTON);
  const info = { now: T, status: 503, starting: true };
  const idle = () => ({ pageStarted: false, announcedAt: 0 });
  assert.equal(RW.awayWords(info, { state: idle }), STARTING);
  assert.equal(RW.awayWords(info, { state: () => ({ pageStarted: true, announcedAt: 0 }) }), RESTARTING);
  assert.equal(RW.awayWords(info, { state: () => ({ pageStarted: false, announcedAt: T - 5000 }) }), RESTARTING);
  assert.equal(RW.awayWords({ now: T, status: 503 }, { state: idle }), RESTARTING, '503 without starting');
  assert.equal(RW.awayWords({ now: T, status: 502, starting: true }, { state: idle }), RESTARTING, '502');
  // every page's own copy picks the same words through awayWords (kindOf)
  for (const [file, fn] of Object.entries(COPIES)) {
    assert.equal(RW.awayWords(info, { state: idle, kindOf: fn }), STARTING, file);
    assert.equal(RW.awayWords(info, { state: () => ({ pageStarted: true }), kindOf: fn }), RESTARTING, file);
  }
  assert.equal(RW.awayButtonWords(STARTING), STARTING_BUTTON);
  assert.equal(RW.awayButtonWords(RESTARTING), RW.WORDS.retrying);
  assert.equal(RW.awayButtonWords(UNREACHABLE), 'Trying again…');
  for (const w of [STARTING_BUTTON, RW.WORDS.retrying, RW.WORDS.trying]) assert.equal(RW.isAwayButtonWords(w), true, w);
  assert.equal(RW.isAwayButtonWords(STARTING), false);
  assert.ok(read('welcome.html').includes(STARTING_BUTTON), 'the welcome page knows the button words');
});

test('starting: asked again every 1 s, back-off begins again at 1 s when the answer changes, the bar hides on the first 200', async () => {
  const events = [];
  const { shown, waits } = await watcherRun([startingRes(), startingRes(), startingRes(), startingRes(), res(502, {}), res(502, {}), res(502, {}), res(200, {})], { hide: () => events.push('hide'), onBack: () => events.push('back') });
  assert.deepEqual(waits, [1000, 1000, 1000, 1000, 1000, 2000, 4000], '1 s while starting, then 1, 2, 4 for a 502');
  assert.deepEqual(shown, [STARTING, RESTARTING], 'words change once, when the answer changes');
  assert.deepEqual(events, ['hide', 'back']);
  // a network error after starting: back-off from 1 s again, unreachable words
  const b = await watcherRun([startingRes(), startingRes(), new TypeError('x'), new TypeError('x'), new TypeError('x'), res(200, {})]);
  assert.deepEqual(b.waits, [1000, 1000, 1000, 2000, 4000]);
  assert.deepEqual(b.shown, [STARTING, UNREACHABLE]);
  // long starting never grows the gap; the first 200 hides the bar at once
  const c = await watcherRun([...Array(12).fill(null).map(() => startingRes()), res(200, {})], { hide: () => {} });
  assert.deepEqual(c.waits, Array(12).fill(1000));
  // other away cases keep today's back-off (1, 2, 4, 8, 10, 10)
  const d = await watcherRun([res(503, { restarting: true }), res(503, {}), res(502, {}), res(504, {}), new TypeError('x'), res(503, 'not json'), res(200, {})]);
  assert.deepEqual(d.waits, [1000, 2000, 4000, 8000, 10000, 10000]);
});

test('starting with a restart signal keeps Restarting… and still asks every 1 s', async () => {
  const state = () => ({ pageStarted: true, announcedAt: 0 });
  const { shown, waits } = await watcherRun([new TypeError('x'), startingRes(), startingRes(), startingRes(), res(200, {})], { state });
  assert.deepEqual(shown, [RESTARTING]);
  assert.deepEqual(waits, [1000, 1000, 1000, 1000]);
});

test('starting: an unreadable body, a non-JSON body or a 503 without status starting is not "starting"', async () => {
  for (const r of [unreadableRes(), startingRes(503, 'starting'), startingRes(503, null), startingRes(503, { status: 'ready' }), startingRes(503, { error: 'busy' }), { status: 503, ok: false, json: async () => ({ status: 'starting' }) }]) {
    const { shown, waits } = await watcherRun([r, res(200, {})]);
    assert.deepEqual(shown, [RESTARTING]);
    assert.deepEqual(waits, [1000]);
    const w = await watcherRun([r, r, r, res(200, {})]);
    assert.deepEqual(w.waits, [1000, 2000, 4000], 'back-off as before');
  }
});

test('starting: the probe body is read from a clone, the caller\'s response stays readable', async () => {
  let reads = 0;
  const mk = () => ({ status: 503, ok: false, _used: false, async json() { if (this._used) throw new Error('used'); this._used = true; reads++; return { status: 'starting' }; }, clone: () => mk() });
  const infos = [];
  let n = 0;
  const first = mk();
  const out = await RW.waitForHub(async () => (++n === 1 ? first : res(200, {})), { isAway: async (r) => r.status === 503, onProbe: (i) => infos.push(i), setTimer: fastTimer([]) });
  assert.equal(out.status, 200);
  assert.equal(infos[0].starting, true);
  assert.equal(first._used, false, 'the original was never read');
  assert.ok(reads >= 1);
  // retryFetch for a normal API call: a 503 from another route has no status starting, back-off unchanged
  const waits = [];
  let k = 0;
  const r = await RW.retryFetch('/api/agents', {}, { fetch: async () => (++k < 4 ? res(503, { error: 'busy' }) : res(200, { ok: true })), setTimer: fastTimer(waits), onProbe: (i) => assert.notEqual(i.starting, true) });
  assert.equal(r.status, 200);
  assert.deepEqual(waits, [1000, 2000, 4000]);
});

for (const file of ['app.js', 'mobile.js']) {
  test(`${file}: the bar says Starting… on a first start and Restarting… when this page or the hub started the restart`, async () => {
    const src = read(file);
    const code = file === 'app.js' ? src.slice(src.indexOf('const HUB_UPDATE_WORDS'), src.indexOf('let hubEventSource')) : src.slice(src.indexOf('const HUB_UPDATE_WORDS'), src.indexOf('let esLastEventAt'));
    const run = async (setup) => {
      const shown = []; let i = 0;
      const probes = [startingRes(), startingRes(), res(200, {})];
      const ctx = {
        window: { __hubBoot: 'boot-A', HubRestartWait: { ...RW, awayWatcher: (o) => RW.awayWatcher({ ...o, setTimer: fastTimer([]), fetch: async () => probes[Math.min(i++, probes.length - 1)] }) } },
        document: { body: { prepend() {} }, createElement: () => ({ setAttribute() {}, remove() {}, set textContent(v) { shown.push(v); }, get textContent() { return ''; }, style: {} }), getElementById: () => null, querySelectorAll: () => [] },
        fetch: async () => { throw new TypeError('Failed to fetch'); },
        setInterval: () => 1, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
        hubResendKept() {}, hubUpdatePlace() {}, location: { reload() {} },
        streams: new Set(), reattaches: new Set(), typingNow: () => false, chats: {}, dialogGuard: { hasChanges: () => false },
        Date, String, Array, Object, Promise, Number,
      };
      ctx.globalThis = ctx; vm.createContext(ctx);
      const api = vm.runInContext(`(function () { ${code}\nreturn { watch: hubAwayWatch, onEvent: hubUpdateOnEvent, started: () => { hubPageRestartAt = Date.now(); } }; })()`, ctx);
      if (setup) setup(api, shown);
      await api.watch(false); await new Promise((r) => setTimeout(r, 20));
      return shown;
    };
    const plain = await run();
    assert.equal(plain[0], STARTING);
    assert.ok(!plain.slice(0, 1).includes(RESTARTING));
    assert.equal((await run((a) => a.started()))[0], RESTARTING, 'this page started it');
    assert.equal((await run((a, s) => { a.onEvent({ phase: 'restarting', what: 'claude' }); s.length = 0; }))[0], RESTARTING, 'announced by the hub');
  });
}
