'use strict';
// The update bar: all pages show the same words for hub_update, "restarting" waits for a NEW boot id, and a draft is never reloaded under.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const between = (src, from, to) => { const a = src.indexOf(from); const b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, `markers ${from} .. ${to}`); return src.slice(a, b); };

const PAGES = {
  'app.js': (s) => between(s, 'const HUB_UPDATE_WORDS', 'let hubEventSource'),
  'mobile.js': (s) => between(s, 'const HUB_UPDATE_WORDS', 'let esLastEventAt'),
  'welcome.html': (s) => between(s, 'const HUB_UPDATE_WORDS', 'let hubUpdateTries'),
};

// A page's bar code in a fake browser: a body that takes the bar, a scripted /api/health, timers that are run by hand.
function makeEnv(file, { boot = 'boot-A', health = [], drafts = [] } = {}) {
  const body = { children: [], prepend(el) { this.children.unshift(el); el.parent = this; } };
  const makeEl = () => ({ id: '', text: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, set textContent(v) { this.text = v; }, get textContent() { return this.text; }, remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; } });
  const timers = [];
  const calls = [];
  const queue = health.slice();
  const ctx = {
    window: { __hubBoot: boot },
    document: {
      body,
      createElement: () => makeEl(),
      getElementById: (id) => (id === 'msg-input' ? { value: drafts[0] || '' } : null),
      querySelectorAll: () => drafts.map(v => ({ value: v })),
    },
    fetch: async (url) => {
      calls.push(url);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next === 'down') throw new Error('refused');
      return { ok: next.ok !== false, json: async () => next };
    },
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval: (id) => { timers[id - 1] = null; },
    setTimeout: (fn) => 0,
    clearTimeout: () => {},
    Date, String, Array, Promise,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const code = PAGES[file](read(file));
  // The page's bar variable names are top-level lets/consts in a script: run them in one function scope and hand back what the tests use.
  const run = vm.runInContext(`(function () { ${code}\nreturn { onEvent: hubUpdateOnEvent, words: HUB_UPDATE_WORDS, draft: typeof hubDraftExists === 'function' ? hubDraftExists : null, bar: () => hubUpdateBarEl, polling: () => !!hubUpdatePoll }; })`, ctx);
  const api = run();
  return { ...api, body, timers, calls, tick: async () => { const t = timers.filter(Boolean).pop(); if (t) await t(); } };
}

const CLAUDE_WORDS = "Updating your Maestro's Claude client…";
const CODEX_WORDS = 'Updating the ChatGPT client…';
const RESTART_WORDS = 'Restarting… this takes a few seconds.';

for (const file of Object.keys(PAGES)) {
  test(`${file}: hub_update shows the exact words, as a polite status`, () => {
    const e = makeEnv(file);
    e.onEvent({ phase: 'updating', what: 'claude', version: '2.1.0' });
    assert.strictEqual(e.bar().text, CLAUDE_WORDS);
    assert.strictEqual(e.bar().attrs.role, 'status');
    assert.strictEqual(e.bar().attrs['aria-live'], 'polite');
    assert.strictEqual(e.bar().id, 'hub-update-bar');
    assert.strictEqual(e.body.children[0], e.bar(), 'the bar is the first thing in the page (the top)');
    e.onEvent({ phase: 'updating', what: 'codex', version: '1.0.0' });
    assert.strictEqual(e.bar().text, CODEX_WORDS);
    assert.strictEqual(e.body.children.length, 1, 'one bar, reused');
  });

  test(`${file}: Codex done or failed removes the bar`, () => {
    for (const phase of ['done', 'failed']) {
      const e = makeEnv(file);
      e.onEvent({ phase: 'updating', what: 'codex' });
      e.onEvent({ phase, what: 'codex' });
      assert.strictEqual(e.bar(), null);
      assert.strictEqual(e.body.children.length, 0);
    }
  });

  test(`${file}: restarting stays until a NEW boot id answers`, async () => {
    // welcome.html has no hello boot id before the first stream: it reads the old one from /api/health when the restart starts
    const seq = ['down', { ok: false }, { bootId: 'boot-A' }, { bootId: 'boot-B' }];
    const e = makeEnv(file, { boot: 'boot-A', health: file === 'welcome.html' ? [{ bootId: 'boot-A' }, ...seq] : seq });
    e.onEvent({ phase: 'updating', what: 'claude' });
    e.onEvent({ phase: 'restarting', what: 'claude' });
    await new Promise(r => setImmediate(r));
    assert.strictEqual(e.bar().text, RESTART_WORDS);
    assert.ok(e.polling());
    await e.tick(); assert.ok(e.bar(), 'server down: bar stays');
    await e.tick(); assert.ok(e.bar(), 'server answering 503: bar stays');
    await e.tick(); assert.ok(e.bar(), 'the OLD process answering is not a restart: bar stays');
    await e.tick(); assert.strictEqual(e.bar(), null, 'a new boot id: bar goes');
    assert.strictEqual(e.polling(), false);
    assert.ok(e.calls.every(u => u === '/api/health'));
  });

  test(`${file}: a Codex "done" in the middle of a restart wait does not drop the bar`, () => {
    const e = makeEnv(file, { health: [{ bootId: 'boot-A' }] });
    e.onEvent({ phase: 'restarting', what: 'claude' });
    e.onEvent({ phase: 'done', what: 'codex' });
    assert.strictEqual(e.bar().text, RESTART_WORDS);
  });
}

test('app.js and mobile.js: a draft in a message box blocks the reload after a restart', () => {
  const a = makeEnv('app.js', { drafts: ['half a message'] });
  assert.strictEqual(a.draft(), true);
  assert.strictEqual(makeEnv('app.js', { drafts: ['   ', ''] }).draft(), false);
  const m = makeEnv('mobile.js', { drafts: ['half a message'] });
  assert.strictEqual(m.draft(), true);
  assert.strictEqual(makeEnv('mobile.js', { drafts: [] }).draft(), false);
  assert.match(read('app.js'), /dialogGuard\.hasChanges\(\) \|\| hubDraftExists\(\)/);
  assert.match(read('mobile.js'), /dialogGuard\.hasChanges\(\) \|\| hubDraftExists\(\)/);
});

test('the pages listen for hub_update on their existing event stream', () => {
  assert.match(read('app.js'), /source\.addEventListener\('hub_update', e => \{ hubUpdateOnEvent\(parse\(e\)\); \}\)/);
  assert.match(read('mobile.js'), /on\('hub_update', hubUpdateOnEvent\)/);
  assert.match(read('welcome.html'), /source\.addEventListener\('hub_update'/);
  assert.match(read('welcome.html'), /new EventSource\('\/api\/events'/);
  // nothing here reloads the page for an update; only the existing hello flow does
  // changed on purpose (restart pick-up): the one reload left is hubAwayWatch's, for a page that LOADED while My Maestro was away (its first loads failed); a hub_update never reloads
  for (const f of Object.keys(PAGES)) assert.doesNotMatch(PAGES[f](read(f)).replace(/function hubAwayWatch[\s\S]*?\n\s*\}\n/, ''), /location\.reload/);
});

test('CSS: the bar is at the top, uses the theme variables, in every page', () => {
  for (const f of ['index.html', 'mobile.html', 'welcome.html']) {
    const m = read(f).match(/#hub-update-bar \{([^}]*)\}/);
    assert.ok(m, `${f} has the bar's CSS`);
    assert.match(m[1], /position: fixed; top: (0|var\(--sat\)|var\(--banner-h, 0px\)|env\(safe-area-inset-top)/);   // (index.html: under the fixed notice stack; mobile.html: var(--sat), moved under the review banner by hubUpdatePlace)
    assert.match(m[1], /background: var\(--bg-card\)/);
    assert.match(m[1], /color: var\(--text\)/);
    assert.doesNotMatch(m[1], /bottom:/, 'never near the message box');
  }
});
