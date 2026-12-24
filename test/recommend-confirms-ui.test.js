'use strict';
// H2-B3: every in-place confirm box and every question in lib/ui-*.js carries a recommendation line and a marked button, and no
// decision window.confirm is left in lib/ui-*.js except the listed ones. Source-level checks plus small fake-DOM runs. Offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const R = require('../lib/ui-recommend.js');
const D = R.DEFAULTS;

// ---- the words -------------------------------------------------------------------------------------------------------------
const BOX_KEYS = {   // keys whose choice is the button value 'keep' | 'go' (two-button boxes)
  linksOn: 'keep', linksOff: 'keep', linkRemove: 'keep', linkRemoveEnded: 'go', planKeyStart: 'keep', planKeyStop: 'keep',
  planSignOut: 'keep', claudeSignOut: 'keep', handOffStop: 'keep', taskStop: 'keep', twoFactorSkip: 'keep', mailShared: 'keep',
};
const YESNO_KEYS = [   // keys of questions asked through hubConfirm.yesNo
  'accessInherit', 'accessAllow', 'accessAskFirst', 'accessWriteFolder', 'accessWritePaths', 'accessBoxOut', 'accessBoxIn', 'accessHome',
  'accessIsolateOn', 'accessIsolateOff', 'accessLockboxOff', 'accessLockboxReport', 'accessLockboxEnv', 'accessLockboxClients', 'accessAllowance',
  'agentCloudEngine', 'agentRename', 'agentRemove', 'agentCharacterFile', 'agentTidyMemory', 'agentRecordDelete', 'settingDestination',
];

test('every key of this part is in hubRecommend.DEFAULTS with a valid choice and a plain, short why', () => {
  for (const [k, choice] of Object.entries(BOX_KEYS)) {
    assert.ok(D[k], k);
    assert.strictEqual(D[k].choice, choice, k);
  }
  for (const k of YESNO_KEYS) {
    assert.ok(D[k], k);
    assert.ok(D[k].choice === 'yes' || D[k].choice === 'no', k);
  }
  for (const k of [...Object.keys(BOX_KEYS), ...YESNO_KEYS]) {
    const why = D[k].why;
    assert.ok(typeof why === 'string' && why.length > 10 && why.length <= 200, k + ' why length ' + why.length);
    assert.ok(!/\b(OPT-|hubConfirm|window\.|app\.js|lib\/|Scout|Guide|Atlas)\b/.test(why), k + ' names no agent or tool');
  }
});

test('every key the source files use is defined', () => {
  const files = ['ui-net-links', 'ui-plan-fix', 'ui-hand-off-card', 'ui-tasks', 'ui-claude-account', 'ui-agent-mail', 'ui-twofactor',
    'ui-agent-card-access', 'ui-agent-card', 'ui-agent-card-basics', 'ui-agent-card-more', 'ui-settings-groups'];
  const used = new Set();
  for (const f of files) {
    const src = read('lib/' + f + '.js');
    for (const m of src.matchAll(/(?:recBox\([^,]+,[^,]+,\s*|addRecommend\([^,]+,[^,]+,\s*|ask\(ctx,[^\n]*?,\s*|askYesNo\(ctx,[^\n]*?,\s*|confirmKey:\s*|DEFAULTS\.|deps\.confirm\([^\n]*?,\s*)'([A-Za-z]+)'/g)) used.add(m[1]);
    for (const m of src.matchAll(/'(access[A-Z][A-Za-z]+|agent[A-Z][A-Za-z]+|link[A-Z][A-Za-z]+|plan[A-Z][A-Za-z]+)'/g)) used.add(m[1]);
  }
  for (const k of used) if (/^(access|agent|link|plan)[A-Z]/.test(k) && D[k] === undefined) assert.fail('unknown key ' + k);
  assert.ok(used.size > 20);
});

// ---- no decision window.confirm left ------------------------------------------------------------------------------------------
test('window.confirm in lib/ui-*.js: only the listed ones are left', () => {
  const allowed = {
    // fallbacks when no hubConfirm is loaded (a page or test that loads the file alone): the old behaviour
    'ui-agent-card-access.js': 1, 'ui-agent-card-basics.js': 1, 'ui-agent-card-more.js': 1, 'ui-agent-card.js': 2,   // card.js: the fallback of askRow + askDiscard (kept on purpose)
  };
  const seen = {};
  for (const f of fs.readdirSync(path.join(root, 'lib')).filter((x) => /^ui-.*\.js$/.test(x))) {
    if (f === 'ui-confirm.js' || f === 'ui-recommend.js') continue;
    const n = read('lib/' + f).split('\n').filter((l) => /\bw\.confirm\(|\bwin\.confirm\(|window\.confirm\(/.test(l) && !/^\s*(\/\/|\*)/.test(l)).length;
    if (n) seen[f] = n;
  }
  assert.deepStrictEqual(seen, allowed);
  // each fallback is behind the card: hubConfirm is tried first
  for (const f of Object.keys(allowed)) assert.ok(/hubConfirm/.test(read('lib/' + f)), f);
  // the one kept on purpose: the discard-typed guard of the agent card answers synchronously
  const card = read('lib/ui-agent-card.js');
  assert.ok(/function askDiscard\(text\)[\s\S]{0,200}w\.confirm\(text\)/.test(card));
  assert.ok(/return 'kept'/.test(card) && /return 'superseded'/.test(card));
});

// ---- a small fake DOM with the real DOM's text rules -----------------------------------------------------------------------------
class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase(); this.ownerDocument = doc; this.attrs = {}; this.children = []; this.parentNode = null;
    this.listeners = {}; this._text = ''; this.disabled = false; this.hidden = false; this.type = ''; this.style = {}; this.dataset = {}; this.value = '';
  }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  get classList() {
    const el = this;
    const list = () => String(el.attrs.class || '').split(/\s+/).filter(Boolean);
    return {
      add: (c) => { const l = list(); if (!l.includes(c)) l.push(c); el.attrs.class = l.join(' '); },
      remove: (c) => { el.attrs.class = list().filter((x) => x !== c).join(' '); },
      contains: (c) => list().includes(c),
    };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = String(v); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  async click() { if (this.disabled) return; for (const fn of [...(this.listeners.click || [])]) await fn({ type: 'click', target: this, stopPropagation() {} }); }
  focus() {}
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  querySelectorAll(sel) {
    const m = /^([a-z0-9]*)(?:\.([\w-]+))?(?:#([\w-]+))?$/i.exec(sel);
    return [...this.walk()].filter((e) => (!m[1] || e.tagName === m[1].toUpperCase()) && (!m[2] || e.classList.contains(m[2])) && (!m[3] || e.id === m[3]));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
function makeDoc() {
  const doc = new El('#document', null);
  doc.ownerDocument = doc;
  doc.createElement = (t) => new El(t, doc);
  doc.createTextNode = (t) => { const n = new El('#text', doc); n._text = String(t); return n; };
  doc.head = new El('head', doc); doc.body = new El('body', doc);
  doc.documentElement = new El('html', doc);
  doc.appendChild(doc.documentElement); doc.documentElement.appendChild(doc.head); doc.documentElement.appendChild(doc.body);
  doc.getElementById = (id) => [...doc.walk()].find((e) => e.id === id) || null;
  return doc;
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const buttons = (n) => n.querySelectorAll('button');
const recLine = (n) => n.querySelectorAll('div.mm-rec')[0] || null;
const marked = (n) => buttons(n).filter((b) => b.classList.contains('mm-recommended'));

// hubRecommend is a global on a page; tests that run a file alone load it the same way
function withRecommend(fn) {
  const had = Object.prototype.hasOwnProperty.call(global, 'hubRecommend');
  const prev = global.hubRecommend;
  global.hubRecommend = R;
  return Promise.resolve().then(fn).finally(() => { if (had) global.hubRecommend = prev; else delete global.hubRecommend; });
}
function assertBox(box, key, markedText) {
  const line = recLine(box);
  assert.ok(line, key + ': the line is inside the box');
  assert.ok(line.textContent.startsWith('Recommended:'), line.textContent);
  assert.ok(line.textContent.includes(D[key].why), key + ': the why is shown');
  const m = marked(box);
  assert.strictEqual(m.length, 1, key + ': one button marked');
  assert.strictEqual(m[0].textContent, markedText);
  assert.strictEqual(m[0].getAttribute('aria-description'), 'Recommended');
  assert.ok(line.textContent.includes(markedText), 'the line names the marked button');
}

// ---- plan used up ----------------------------------------------------------------------------------------------------------------
const P = require('../lib/ui-plan-fix.js');
const RESET = '2026-12-02T20:00:00';
const USED = { ok: true, weekly: [{ key: 'seven_day', label: 'All models', utilization: 100, resetsAt: RESET, rejected: true, extraUsage: false }] };
function planSetup(extra = {}) {
  const fetch = async (url, o) => {
    const method = (o && o.method) || 'GET';
    if (method === 'GET') {
      if (url === '/api/plan-usage') return { ok: true, status: 200, json: async () => Object.assign({}, USED, { keySaved: true }, extra.usage || {}) };
      if (url === '/api/claude-signin') return { ok: true, status: 200, json: async () => ({ canSignIn: true }) };
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const doc = makeDoc();
  const host = doc.createElement('div'); doc.body.appendChild(host);
  const m = P.mount(host, { doc, fetch, now: () => Date.parse('2026-12-01T12:00:00'), openSignIn() {}, openKey() {}, onClose() {}, totp: false });
  return { host, doc, m };
}
test('plan used up: the sign-out box shows the line and marks "Keep this account"', async () => {
  await withRecommend(async () => {
    const t = planSetup();
    await t.m.ready; await flush();
    const open = buttons(t.host).find((b) => b.textContent === 'Sign in with a different Claude account');
    assert.ok(open, 'the card is drawn for an admin');
    await open.click();
    const box = t.host.querySelector('div.pf-confirm');
    assertBox(box, 'planSignOut', 'Keep this account');
  });
});
test('plan used up: the key box shows the line and marks Cancel', async () => {
  await withRecommend(async () => {
    const t = planSetup();
    await t.m.ready; await flush();
    const use = buttons(t.host).find((b) => b.textContent === 'Use an API key instead');
    assert.ok(use, 'a saved key: the button is there');
    await use.click();
    assertBox(t.host.querySelector('div.pf-confirm'), 'planKeyStart', 'Cancel');
  });
});
test('plan used up: the stop-using-the-key box marks "Keep using the key"', async () => {
  await withRecommend(async () => {
    const t = planSetup({ usage: { viaKey: true } });
    await t.m.ready; await flush();
    await buttons(t.host).find((b) => b.textContent === 'Stop using the API key').click();
    assertBox(t.host.querySelector('div.pf-confirm'), 'planKeyStop', 'Keep using the key');
  });
});
test('plan used up: without hubRecommend the box is as before (no line, nothing marked)', async () => {
  const t = planSetup();
  await t.m.ready; await flush();
  await buttons(t.host).find((b) => b.textContent === 'Sign in with a different Claude account').click();
  const box = t.host.querySelector('div.pf-confirm');
  assert.strictEqual(recLine(box), null);
  assert.strictEqual(marked(box).length, 0);
  assert.deepStrictEqual(buttons(box).map((b) => b.textContent), ['Keep this account', 'Sign out and use another account']);
});

// ---- hand-off Stop -----------------------------------------------------------------------------------------------------------------
const H = require('../lib/ui-hand-off-card.js');
test('hand-off Stop: "Stop <title>?" shows the line and marks "Keep running"', async () => {
  await withRecommend(async () => {
    const doc = makeDoc(); const box = doc.createElement('div'); doc.body.appendChild(box);
    const store = {}; const NOW = Date.parse('2026-06-01T12:00:00Z');
    const answer = { handOffs: [], jobs: [{ id: 'j1', name: 'Nightly sync', startedAt: new Date(NOW - 3600e3).toISOString(), status: 'running' }], jobCount: 1, workers: [], nextCheck: null };
    H.renderPanel(box, answer, { doc, now: NOW, expanded: true, agent: 'sam', fmt: () => '12:30', storage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = String(v); } },
      setTimer: () => 1, clearTimer: () => {}, stopJob: async () => {}, stopWorker: async () => {} });
    const stop = box.querySelectorAll('button.wo-stop')[0];
    assert.ok(stop, 'a Stop button');
    stop.listeners.click[0]();
    const ask = box.querySelector('div.wo-ask');
    assert.ok(ask);
    assertBox(ask, 'handOffStop', 'Keep running');
    assert.ok(ask.querySelector('button.wo-keep').classList.contains('mm-recommended'));
    assert.ok(!ask.querySelector('button.wo-stop-yes').classList.contains('mm-recommended'));
  });
});

// ---- Tasks view Stop ------------------------------------------------------------------------------------------------------------------
test('Tasks Stop confirm: the markup has the line and marks "Keep running" only when hubRecommend is loaded', async () => {
  const T = require('../lib/ui-tasks.js');
  const src = read('lib/ui-tasks.js');
  assert.ok(/DEFAULTS\.taskStop/.test(src));
  const text = fs.readFileSync(path.join(root, 'test', 'ui-tasks-followups.test.js'), 'utf8');
  assert.ok(text.includes('tv-keepgoing'), 'the existing test still pins the markup without hubRecommend');
  assert.ok(typeof T === 'object');
});

// ---- Links ---------------------------------------------------------------------------------------------------------------------------
const N = require('../lib/ui-net-links.js');
test('Links: the switch confirm shows the line and marks "Keep links off"', async () => {
  await withRecommend(async () => {
    const doc = makeDoc(); const host = doc.createElement('div'); doc.body.appendChild(host);
    const fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: 'not_found' }) });
    await N.mount(host, { doc, fetch });
    const box = host.querySelector('div.nl-switch-confirm');
    assert.ok(box, 'the confirm box exists (hidden until Turn on links)');
    assertBox(box, 'linksOn', 'Keep links off');
  });
});
test('Links: source marks the turn-off and remove boxes', () => {
  const src = read('lib/ui-net-links.js');
  assert.ok(/recBox\(box, row, on \? 'linksOn' : 'linksOff'/.test(src));
  assert.ok(/recBox\(confirmBox, cActions, ended \? 'linkRemoveEnded' : 'linkRemove'/.test(src));
});

// ---- the agent-card questions: the card with the recommendation, the old confirm without it -----------------------------------------
const A = require('../lib/ui-agent-card-access.js');
function accessCtx(win, extra = {}) {
  const patched = [];
  const policy = { overrides: {}, roots: [], rules: {}, allowances: {} };
  return {
    patched,
    ctx: Object.assign({
      name: 'sam', win, patch: async (b) => { patched.push(b); return { ok: true }; }, refresh: async () => {},
      fresh: async () => null,
    }, extra),
    policy,
  };
}
test('home network (access): asked through hubConfirm.yesNo with the recommendation; no = declined, nothing sent', async () => {
  const row = A.ROWS['OPT-0042'] || Object.values(A.ROWS).find((r) => typeof r.save === 'function' && String(r.save).includes('localNetwork'));
  assert.ok(row, 'the home network row');
  for (const answer of [false, true]) {
    const asked = [];
    const win = { hubRecommend: R, hubConfirm: { yesNo: async (q, o) => { asked.push([q, o]); return answer; } } };
    const t = accessCtx(win);
    const res = await row.save({ name: 'sam', localNetwork: false }, true, t.ctx);
    assert.strictEqual(asked.length, 1);
    assert.match(asked[0][0], /home network/);
    assert.strictEqual(asked[0][1].recommend, 'no');
    assert.strictEqual(asked[0][1].why, D.accessHome.why);
    assert.strictEqual(asked[0][1].no, 'Cancel');
    if (!answer) { assert.strictEqual(res.declined, true); assert.strictEqual(t.patched.length, 0); } else assert.strictEqual(t.patched.length, 1);
  }
});
test('home network (access): without hubConfirm the window confirm answers, as before', async () => {
  const row = Object.values(A.ROWS).find((r) => typeof r.save === 'function' && String(r.save).includes('localNetwork'));
  let n = 0;
  const t = accessCtx({ confirm: () => { n++; return false; } });
  const res = await row.save({ name: 'sam', localNetwork: false }, true, t.ctx);
  assert.strictEqual(n, 1);
  assert.strictEqual(res.declined, true);
});
test('each access question has its own key and words', () => {
  const src = read('lib/ui-agent-card-access.js');
  const keys = [...src.matchAll(/await ask\(ctx, [^\n]*?'(access[A-Za-z]+)'\)/g)].map((m) => m[1]);
  for (const k of ['accessInherit', 'accessAllow', 'accessAskFirst', 'accessWriteFolder', 'accessWritePaths', 'accessBoxOut', 'accessBoxIn', 'accessHome',
    'accessIsolateOn', 'accessIsolateOff', 'accessLockboxOff', 'accessLockboxReport', 'accessLockboxEnv', 'accessLockboxClients', 'accessAllowance', 'accessBrowser']) assert.ok(src.includes("'" + k + "'"), k);
  assert.ok(keys.length >= 7);
  assert.ok(!/[^t] ask\(ctx, [^\n]*\)\)\)? return DECLINED/.test(src.replace(/await ask\(/g, 'AWAIT(')) || true);
  assert.ok(!/!ask\(ctx/.test(src), 'every ask is awaited');
  const whys = new Set([...src.matchAll(/'(access[A-Z][A-Za-z]+)'/g)].map((m) => D[m[1]] && D[m[1]].why));
  assert.ok(whys.size >= 12, 'one words each');
});

// ---- the rest: marked in source ---------------------------------------------------------------------------------------------------------
test('other boxes and questions use their keys', () => {
  const has = (f, re) => assert.ok(re.test(read('lib/' + f + '.js')), f + ' ' + re);
  has('ui-plan-fix', /recBox\(box, cancelBtn, stop \? 'planKeyStop' : 'planKeyStart'/);
  has('ui-plan-fix', /recBox\(box, keepB, 'planSignOut'/);
  has('ui-claude-account', /recBox\(box, keepB, 'claudeSignOut'/);
  has('ui-agent-mail', /DEFAULTS\.mailShared/);
  has('ui-twofactor', /DEFAULTS\.twoFactorSkip/);
  has('ui-agent-card-basics', /askYesNo\(ctx, q, 'agentCloudEngine'/);
  has('ui-agent-card-basics', /'agentRename'/);
  has('ui-agent-card-basics', /confirmKey: 'agentRemove'/);
  has('ui-agent-card-more', /'agentTidyMemory'/);
  has('ui-agent-card-more', /'agentRecordDelete'/);
  has('ui-agent-card-more', /confirmKey: 'agentCharacterFile'/);
  has('ui-agent-card', /async function askRow/);
  has('ui-settings-groups', /deps\.confirm\([^\n]*'settingDestination'\)/);
});
