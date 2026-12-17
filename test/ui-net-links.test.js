'use strict';
// Settings > Links (lib/ui-net-links.js): the pure words, the screens against a small fake DOM and a fake fetch (no browser,
// no server), the generic red mark in lib/ui-refusals.js, and source checks on the page wiring. Offline; reads no data/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const N = require('../lib/ui-net-links.js');
const RF = require('../lib/ui-refusals.js');

// ---- a fake DOM (as in test/ui-settings-help.test.js) ------------------------------------------------------------------
class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase(); this.ownerDocument = doc; this.attrs = {}; this.children = []; this.parentNode = null;
    this.listeners = {}; this._text = ''; this.style = {}; this.dataset = {}; this.value = ''; this.hidden = false; this.disabled = false;
    this.scrolled = 0;
  }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get classList() {
    const el = this;
    const list = () => String(el.attrs.class || '').split(/\s+/).filter(Boolean);
    return {
      add: (c) => { const l = list(); if (!l.includes(c)) l.push(c); el.attrs.class = l.join(' '); },
      remove: (c) => { el.attrs.class = list().filter((x) => x !== c).join(' '); },
      contains: (c) => list().includes(c),
    };
  }
  get id() { return this.attrs.id || ''; }
  // added for the refresh tests: the real DOM's contains, closest and isConnected (a node is connected when its root is the document)
  contains(x) { if (x === this) return true; for (const c of this.walk()) if (c === x) return true; return false; }
  closest(sel) { for (let n = this; n; n = n.parentNode) if (matchOne(n, sel)) return n; return null; }
  get isConnected() { for (let n = this; n; n = n.parentNode) if (n === this.ownerDocument.documentElement || n === this.ownerDocument) return true; return false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = String(v); }
  get nextSibling() { const p = this.parentNode; if (!p) return null; return p.children[p.children.indexOf(this) + 1] || null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    return c;
  }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  async click() { for (const fn of [...(this.listeners.click || [])]) await fn({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} }); }
  focus() { this.ownerDocument.activeElement = this; }
  scrollIntoView() { this.scrolled++; }
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  querySelectorAll(sel) { return [...this.walk()].filter((e) => sel.split(',').some((s) => matchChain(e, s.trim(), this))); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
function matchOne(el, simple) {
  if (simple === '*') return true;
  const re = /([#.])([\w-]+)|\[([\w-]+)(?:="?([^"\]]*)"?)?\]|^([a-zA-Z][\w-]*)/g;
  let m; let any = false;
  while ((m = re.exec(simple))) {
    any = true;
    if (m[5]) { if (el.tagName !== m[5].toUpperCase()) return false; }
    else if (m[1] === '#') { if (el.id !== m[2]) return false; }
    else if (m[1] === '.') { if (!el.classList.contains(m[2])) return false; }
    else if (m[3]) { const v = el.getAttribute(m[3]); if (v === null || (m[4] !== undefined && v !== m[4])) return false; }
  }
  return any;
}
function matchChain(el, sel, scope) {
  const parts = sel.split(/\s+/);
  if (!matchOne(el, parts[parts.length - 1])) return false;
  let n = el.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (n && n !== scope && !matchOne(n, parts[i])) n = n.parentNode;
    if (!n || n === scope) return false;
    n = n.parentNode;
  }
  return true;
}
function makeDoc() {
  const doc = new El('#document', null);
  doc.ownerDocument = doc;
  doc.createElement = (t) => new El(t, doc);
  doc.createTextNode = (v) => { const n = new El('#text', doc); n._text = String(v); return n; };
  doc.documentElement = new El('html', doc); doc.body = new El('body', doc);
  doc.appendChild(doc.documentElement); doc.documentElement.appendChild(doc.body);
  doc.activeElement = null;
  return doc;
}
const el = (doc, tag, attrs = {}, text = '') => { const e = doc.createElement(tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text) e.textContent = text; return e; };
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const NOW = 1800000000000;

// a fetch that answers by route: routes[`${method} ${path}`] = { status, body } or a function returning one
function fakeFetch(routes, calls) {
  return async (url, o) => {
    const method = (o && o.method) || 'GET';
    const key = method + ' ' + String(url).split('?')[0];
    const body = o && o.body ? JSON.parse(o.body) : undefined;
    calls.push({ method, url: String(url), body });
    const r = routes[key];
    if (!r) return { ok: false, status: 404, json: async () => ({ error: 'none' }) };
    const x = typeof r === 'function' ? r(body) : r;
    return { ok: x.status >= 200 && x.status < 300, status: x.status, json: async () => x.body };
  };
}
// timers the test runs by hand
function fakeTimers() {
  const q = [];
  return {
    setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; q.push(t); return t; },
    clearTimeout: (t) => { if (t) t.live = false; },
    pending: () => q.filter((t) => t.live),
    async tick() { const t = q.filter((x) => x.live).pop(); if (!t) return false; t.live = false; await t.fn(); await flush(); return true; },
  };
}
const all = (host, sel) => host.querySelectorAll(sel);
const btnByText = (host, text) => all(host, 'button').find((b) => b.textContent === text);
const press = async (host, text) => { const b = btnByText(host, text); assert.ok(b, 'button "' + text + '" is there: ' + all(host, 'button').map((x) => x.textContent).join(' | ')); await b.click(); await flush(); };
const setup = (routes, over = {}) => {
  const doc = makeDoc(); const host = doc.createElement('div'); doc.body.appendChild(host);
  const calls = []; const timers = fakeTimers(); const copied = [];
  const env = { doc, fetch: fakeFetch(routes, calls), now: () => NOW, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, copy: async (t) => { copied.push(t); }, ...over };
  return { doc, host, calls, timers, copied, env, mount: () => N.mount(host, env) };
};
const link = (over = {}) => ({ id: 'ln-1', name: 'Kitchen hub', kind: 'install', role: 'listener', state: 'active', created: NOW - 5 * 86400000, connected: false, connectedSince: null, peerName: '', share: { agents: [] }, ...over });
const OPEN = { status: 200, body: { ok: true, windowId: 'w1', code: 'K7QX-92MD', invites: ['mmnet://192.0.2.20:7443/K7QX92MD'], expiresAt: NOW + 9 * 60000 } };

// ---- pure words ---------------------------------------------------------------------------------------------------------
test('stateWords and stateExplain: the six states, connected or not, and unknown', () => {
  assert.strictEqual(N.stateWords('pairing'), 'Waiting to be confirmed');
  assert.strictEqual(N.stateWords('active', true), 'Connected');
  assert.strictEqual(N.stateWords('active', false), 'Not connected');
  assert.strictEqual(N.stateWords('active'), 'Set up', 'connection not known: no claim either way');
  assert.strictEqual(N.stateWords('paused'), 'Paused');
  assert.strictEqual(N.stateWords('needs-confirm'), 'Needs your confirmation');
  assert.strictEqual(N.stateWords('flagged'), 'Stopped for safety');
  assert.strictEqual(N.stateWords('removed'), 'Removed');
  assert.strictEqual(N.stateWords('wat'), 'Not known');
  assert.strictEqual(N.stateWords(undefined), 'Not known');
  for (const s of ['pairing', 'active', 'paused', 'needs-confirm', 'flagged', 'removed', 'wat']) {
    const t = N.stateExplain(s, true);
    assert.ok(/^[A-Z].*\.$/.test(t), 'a sentence: ' + s);
  }
  assert.notStrictEqual(N.stateExplain('active', true), N.stateExplain('active', false));
});

test('kindWords: the three kinds', () => {
  assert.strictEqual(N.kindWords('install'), 'Another Maestro');
  assert.strictEqual(N.kindWords('device'), 'A device');
  assert.strictEqual(N.kindWords('station'), 'A Station');
  assert.strictEqual(N.kindWords('x'), 'Not known');
});

test('shareLine: nothing, names for 1-3 agents, count words beyond, mixed levels', () => {
  // changed on purpose (S2 part 2, Easel): the level words are the share card's (one wording on the card, the change rows and here)
  // 1 to 3 agents are named by display name (the agent name when there is no display); more get the count words
  assert.strictEqual(N.shareLine(undefined), 'Nothing shared yet');
  assert.strictEqual(N.shareLine({ agents: [] }), 'Nothing shared yet');
  assert.strictEqual(N.shareLine({ agents: [{ agent: 'a', display: 'Guide', level: 'answer' }] }), 'Guide, answer questions only');
  assert.strictEqual(N.shareLine({ agents: [{ agent: 'a', level: 'answer' }] }), 'a, answer questions only', 'no display: the agent name');
  assert.strictEqual(N.shareLine({ agents: [{ level: 'answer' }] }), 'An agent, answer questions only', 'no name at all: a fallback word');
  assert.strictEqual(N.shareLine({ agents: [{ agent: 'a', display: 'Guide', level: 'answer' }, { agent: 'b', display: 'Scout', level: 'answer' }] }), 'Guide and Scout, answer questions only');
  assert.strictEqual(N.shareLine({ agents: [{ agent: 'a', display: 'Guide', level: 'answer' }, { agent: 'b', display: 'Scout', level: 'look' }] }), 'Guide and Scout, at most answer questions and look things up (read-only tools)');
  assert.strictEqual(N.shareLine({ agents: [{ agent: 'a', display: 'Guide', level: 'answer' }, { agent: 'b', display: 'Scout', level: 'answer' }, { agent: 'c', display: 'Notes', level: 'work' }] }), 'Guide, Scout and Notes, at most do work for the other side');
  assert.strictEqual(N.shareLine({ agents: [{ display: 'Guide', level: 'answer' }, { display: 'Scout', level: 'answer' }, { display: 'Notes', level: 'answer' }, { display: 'Filing', level: 'answer' }] }), '4 agents, answer questions only');
  assert.strictEqual(N.shareLine({ agents: [{ agent: 'a', level: 'look' }, { agent: 'b', level: 'look' }, { agent: 'c', level: 'look' }, { agent: 'd', level: 'look' }, { agent: 'e', level: 'look' }] }), '5 agents, answer questions and look things up (read-only tools)');
  assert.strictEqual(N.shareLine({ agents: [{ agent: 'a', display: 'a', level: 'strange' }] }), 'a, answer questions only', 'an unknown level is the narrowest');
});

test('attention: only needs-confirm and flagged, with the two sentences', () => {
  assert.strictEqual(N.attention(link()), null);
  assert.strictEqual(N.attention(link({ state: 'paused' })), null);
  assert.strictEqual(N.attention(null), null);
  assert.deepStrictEqual(N.attention(link({ state: 'needs-confirm' })), { title: 'Needs your confirmation', text: 'This link was copied or restored with your Maestro. Check it is the live one before it connects again.' });
  assert.deepStrictEqual(N.attention(link({ state: 'flagged' })), { title: 'Stopped for safety', text: 'Two computers used this link at the same time, so it was stopped. Check the other side before you resume it.' });
});

test('stepFor: every pairing state has its words and buttons', () => {
  const s = (st, now) => N.stepFor(st, now);
  assert.strictEqual(s({ state: 'exchanging' }).text, 'Connecting to the other side…');
  const c = s({ state: 'compare', fingerprint: 'AAAA' });
  assert.strictEqual(c.text, 'Check that the other screen shows exactly the same letters and numbers.');
  assert.deepStrictEqual(c.buttons, ['match', 'nomatch', 'cancel']);
  assert.strictEqual(s({ state: 'waiting-peer' }).title, 'Waiting for the other side to confirm');
  assert.strictEqual(s({ state: 'linked' }).text, 'Nothing is shared yet. To let the other side use one of your agents, ask Maestro to share it.');
  assert.deepStrictEqual(s({ state: 'linked' }).buttons, ['share', 'back']);
  assert.strictEqual(s({ state: 'failed', error: 'The code is not right.' }).text, 'The code is not right.');
  assert.strictEqual(s({ state: 'failed' }).text, 'The pairing ended.');
  assert.strictEqual(s({ state: 'cancelled' }).text, 'The pairing ended.');
  assert.deepStrictEqual(s({ state: 'failed' }).buttons, ['again', 'back']);
  const p = s({ state: 'paused', pausedUntil: NOW + 5 * 60000 }, NOW);
  assert.ok(p.text.startsWith('Pairing is paused after too many wrong codes.') && /try again in about 5 minutes\.$/.test(p.text), p.text);
  assert.deepStrictEqual(s({ state: 'open' }).buttons, ['cancel']);
  for (const st of ['open', 'exchanging', 'compare', 'waiting-peer']) assert.ok(s({ state: st }).buttons.includes('cancel'), st + ' has Cancel');
});

test('countsLine, whenWords, leftWords, fingerprintGroups', () => {
  assert.strictEqual(N.countsLine({ total: 12, completed: 11, failed: 1, refused: 0 }, 'day'), 'In the last day: 12 requests, 1 failed, 0 refused');
  assert.strictEqual(N.countsLine({ total: 1, failed: 0, refused: 2 }, 'week'), 'In the last week: 1 request, 0 failed, 2 refused');
  assert.strictEqual(N.countsLine(undefined), 'In the last day: 0 requests, 0 failed, 0 refused');
  assert.strictEqual(N.countsLine({ total: 'x', failed: -3, refused: 1.9 }), 'In the last day: 0 requests, 0 failed, 1 refused');
  assert.strictEqual(N.whenWords(NOW - 5000, NOW), 'just now');
  assert.strictEqual(N.whenWords(NOW - 5 * 60000, NOW), '5 min ago');
  assert.strictEqual(N.whenWords(NOW - 3 * 3600000, NOW), '3 h ago');
  assert.ok(N.whenWords(NOW - 3 * 86400000, NOW).length > 3);
  assert.strictEqual(N.whenWords(null, NOW), '');
  assert.strictEqual(N.leftWords(NOW + 9 * 60000 - 1, NOW), 'About 9 minutes left.');
  assert.strictEqual(N.leftWords(NOW + 30000, NOW), 'Less than a minute left.');
  assert.strictEqual(N.leftWords(NOW - 1, NOW), 'The time is up.');
  assert.strictEqual(N.fingerprintGroups('abcd efgh 1234'), 'ABCD EFGH 1234');
  assert.strictEqual(N.fingerprintGroups('ABCDEFGHJ'), 'ABCD EFGH J');
});

// ---- the red mark in ui-refusals ----------------------------------------------------------------------------------------
test('alertMarkHtml: the same structure as markHtml, escaped; markHtml is built on it', () => {
  const html = RF.alertMarkHtml({ title: 'Needs <b>you</b>', lines: ['One & two', '"three"'] });
  assert.ok(html.startsWith('<span class="refusals-wrap"><button type="button" class="refusals-mark"'));
  assert.ok(html.includes('aria-label="Needs &lt;b&gt;you&lt;/b&gt;"') && html.includes('One &amp; two') && html.includes('&quot;three&quot;'));
  assert.ok(!html.includes('<b>'));
  assert.ok(html.includes('<span class="refusals-line">One &amp; two</span>') && html.includes('role="region"') && html.includes(' hidden>'));
  assert.ok(RF.alertMarkHtml({ title: 'x', lines: [] }, { inline: true }).includes('<span role="button" tabindex="0" class="refusals-mark"'));
  assert.strictEqual(RF.alertMarkHtml({ lines: ['x'] }), '');
  assert.strictEqual(RF.alertMarkHtml(null), '');
  const agent = { refusalsRemoved: true, refusalReach: ['use the web'] };
  assert.strictEqual(RF.markHtml(agent), RF.alertMarkHtml({ title: RF.REFUSALS_TITLE, lines: RF.refusalsLines(agent) }));
  const doc = makeDoc();
  const node = RF.alertMarkNode({ title: 'T', lines: ['a', 'b'] }, doc);
  assert.strictEqual(node.querySelector('.refusals-mark').getAttribute('aria-label'), 'T');
  assert.strictEqual(node.querySelectorAll('p').length, 2);
  assert.strictEqual(RF.alertMarkNode({ title: '' }, doc), null);
});

// ---- mount: off and list --------------------------------------------------------------------------------------------------
test('mount: 404 on the list is the off paragraph, the Turn on links button and the Ask Maestro button', async () => {
  const t = setup({ 'GET /api/net/links': { status: 404, body: { error: 'not_found' } } });
  await t.mount();
  const ps = all(t.host, 'p.nl-off');
  assert.strictEqual(ps.length, 1);
  assert.strictEqual(ps[0].textContent, N.OFF_TEXT);
  for (const w of ['Links (MyMaestroNet)', 'other Maestros', 'robots', 'Nothing is shared until you choose it', 'Links are off now']) assert.ok(ps[0].textContent.includes(w), w);
  assert.ok(!/ask Maestro/i.test(N.OFF_TEXT), 'the off words no longer tell the person to ask Maestro');
  assert.ok(N.OFF_TEXT.endsWith('Links are off now.'));
  const visible = all(t.host, 'button').map((b) => b.textContent);
  assert.deepStrictEqual(visible.slice(0, 2), ['Turn on links', 'Ask Maestro to turn on links'], 'Turn on first, Ask Maestro second');
  assert.ok(btnByText(t.host, 'Turn on links').classList.contains('nl-primary'));
  assert.ok(!btnByText(t.host, 'Ask Maestro to turn on links').classList.contains('nl-primary'));
  assert.deepStrictEqual(t.calls.map((c) => c.method + ' ' + c.url), ['GET /api/net/links']);
});

test('switch on: Turn on links opens the confirm (Keep links off first); confirming POSTs {on:true} and shows the list', async () => {
  let on = false;
  const t = setup({
    ...listRoute,
    'GET /api/net/links': () => (on ? { status: 200, body: { ok: true, links: [link()] } } : { status: 404, body: { error: 'not_found' } }),
    'POST /api/net/enabled': (b) => { on = b.on === true; return { status: 200, body: { ok: true, enabled: on } }; },
  });
  await t.mount();
  assert.strictEqual(all(t.host, '.nl-confirm').filter((x) => x.hidden !== true).length, 0, 'closed at first');
  await press(t.host, 'Turn on links');
  const box = all(t.host, '.nl-confirm').filter((x) => x.hidden !== true);
  assert.strictEqual(box.length, 1);
  assert.strictEqual(all(box[0], 'p')[0].textContent, N.SWITCH_ON_TEXT);
  assert.ok(N.SWITCH_ON_TEXT.startsWith('Turn on links? Your agents can then be linked with agents on other Maestros and with devices. Nothing is shared until you choose it.'));
  assert.deepStrictEqual(all(box[0], 'button').map((b) => b.textContent), ['Keep links off', 'Turn on links']);
  assert.ok(all(box[0], 'button')[1].classList.contains('nl-primary'));
  assert.ok(!t.calls.some((c) => c.method === 'POST'), 'nothing sent before the confirm');
  await all(box[0], 'button')[1].click(); await flush();
  const post = t.calls.filter((c) => c.method === 'POST');
  assert.deepStrictEqual(post.map((c) => [c.url, c.body]), [['/api/net/enabled', { on: true }]]);
  assert.ok(t.host.textContent.includes(N.ON_LINE), 'the list shows');
  assert.strictEqual(all(t.host, '.nl-off').length, 0);
});

test('switch on: Keep links off closes the confirm and sends nothing', async () => {
  const t = setup({ ...listRoute, 'GET /api/net/links': { status: 404, body: { error: 'not_found' } } });
  await t.mount();
  await press(t.host, 'Turn on links');
  await press(t.host, 'Keep links off');
  assert.strictEqual(all(t.host, '.nl-confirm').filter((x) => x.hidden !== true).length, 0);
  assert.ok(!t.calls.some((c) => c.method === 'POST'));
});

test('switch on: a failed POST shows the error inline (alert) and keeps the off view with both buttons back', async () => {
  const t = setup({
    ...listRoute,
    'GET /api/net/links': { status: 404, body: { error: 'not_found' } },
    'POST /api/net/enabled': { status: 400, body: { error: 'Only a signed-in admin can do this.' } },
  });
  await t.mount();
  await press(t.host, 'Turn on links');
  const box = all(t.host, '.nl-confirm').filter((x) => x.hidden !== true)[0];
  await all(box, 'button')[1].click(); await flush();
  const alerts = all(t.host, '[role=alert]').filter((x) => x.hidden !== true);
  assert.strictEqual(alerts.length, 1);
  assert.strictEqual(alerts[0].textContent, 'Only a signed-in admin can do this.');
  assert.ok(t.host.textContent.includes(N.OFF_TEXT.slice(0, 30)), 'still the off view');
  assert.ok(all(box, 'button').every((b) => b.disabled !== true), 'buttons are back');
});

test('switch on: both confirm buttons are disabled while the request is under way', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const t = setup({ ...listRoute, 'GET /api/net/links': { status: 404, body: { error: 'not_found' } } }, {});
  const base = t.env.fetch;
  t.env.fetch = async (url, o) => { if (o && o.method === 'POST') { await gate; return { ok: false, status: 500, json: async () => ({ error: 'Nope.' }) }; } return base(url, o); };
  await t.mount();
  await press(t.host, 'Turn on links');
  const box = all(t.host, '.nl-confirm').filter((x) => x.hidden !== true)[0];
  const going = all(box, 'button')[1].click(); await flush();
  assert.ok(all(box, 'button').every((b) => b.disabled === true), 'both disabled');
  release(); await going; await flush();
  assert.ok(all(box, 'button').every((b) => b.disabled !== true));
});

test('switch off: the list starts with "Links are on." and Turn off links; the confirm asks, Keep links on is first; confirming POSTs {on:false} and shows the off view', async () => {
  let on = true;
  const t = setup({
    ...listRoute,
    'GET /api/net/links': () => (on ? { status: 200, body: { ok: true, links: [link()] } } : { status: 404, body: { error: 'not_found' } }),
    'POST /api/net/enabled': (b) => { on = b.on === true; return { status: 200, body: { ok: true, enabled: on } }; },
  });
  await t.mount();
  const row = all(t.host, '.nl-switch-row');
  assert.strictEqual(row.length, 1);
  assert.strictEqual(row[0].textContent, 'Links are on.' + 'Turn off links');
  assert.strictEqual(N.ON_LINE, 'Links are on.');
  const top = t.host.querySelector('.nl-root').children[0];
  assert.ok(top.querySelector('.nl-switch-row'), 'the first thing in the section');
  await press(t.host, 'Turn off links');
  const box = all(t.host, '.nl-confirm').filter((x) => x.hidden !== true);
  assert.strictEqual(box.length, 1);
  assert.strictEqual(all(box[0], 'p')[0].textContent, 'Turn off links? Every link stops working until links are turned on again. Your links and what they share are kept.');
  assert.strictEqual(N.SWITCH_OFF_TEXT, all(box[0], 'p')[0].textContent);
  assert.deepStrictEqual(all(box[0], 'button').map((b) => b.textContent), ['Keep links on', 'Turn off links']);
  // the periodic refresh does not redraw while the confirm is open
  const before = t.host.querySelector('.nl-root');
  await t.timers.tick();
  assert.strictEqual(t.host.querySelector('.nl-root'), before, 'not redrawn while the confirm is open');
  await all(box[0], 'button')[1].click(); await flush();
  assert.deepStrictEqual(t.calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body]), [['/api/net/enabled', { on: false }]]);
  assert.ok(t.host.textContent.includes(N.OFF_TEXT.slice(0, 30)));
  assert.ok(btnByText(t.host, 'Turn on links'));
});

test('mount: a server error is said in place with Try again; no env or no host draws nothing', async () => {
  const t = setup({ 'GET /api/net/links': { status: 500, body: { error: 'Something broke.' } } });
  await t.mount();
  assert.ok(t.host.textContent.includes('Something broke.'));
  assert.ok(btnByText(t.host, 'Try again'));
  assert.strictEqual(await N.mount(null, {}), false);
});

test('mount: the list shows each link with kind, state, last connected and the share line; the mark only on those that need you', async () => {
  const links = [
    link({ id: 'a', name: 'Kitchen hub', connected: true, connectedSince: NOW - 2 * 3600000, share: { agents: [{ agent: 'x', display: 'Helper', level: 'answer' }] } }),
    link({ id: 'b', name: 'Workshop robot', kind: 'device', state: 'needs-confirm' }),
    link({ id: 'c', name: 'Old link', state: 'flagged', lastConnected: NOW - 600000, share: { agents: [{ agent: 'scout', level: 'look' }, { agent: 'clerk', level: 'look' }] } }),
    link({ id: 'd', name: 'Gone', state: 'removed' }),
    link({ id: 'e', name: 'New', state: 'pairing' }),
  ];
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links } } });
  await t.mount();
  const rows = all(t.host, '.nl-row');
  assert.strictEqual(rows.length, 5);
  const text = (i) => rows[i].textContent;
  assert.ok(text(0).includes('Kitchen hub') && text(0).includes('Another Maestro') && text(0).includes('Connected · since 2 h ago') && !text(0).includes('Connected since') && text(0).includes('Helper, answer questions only'));
  assert.ok(text(1).includes('Workshop robot') && text(1).includes('A device') && text(1).includes('Needs your confirmation') && !text(1).includes('Not connected right now') && text(1).includes('Nothing shared yet'));
  assert.ok(text(2).includes('Stopped for safety') && text(2).includes('Last connected 10 min ago') && text(2).includes('scout and clerk, answer questions and look things up (read-only tools)'));
  assert.ok(text(3).includes('Removed'));
  assert.ok(text(4).includes('Waiting to be confirmed'));
  const marks = all(t.host, '.refusals-mark');
  assert.strictEqual(marks.length, 2, 'the mark on needs-confirm and flagged only');
  assert.deepStrictEqual(marks.map((m) => m.getAttribute('aria-label')), ['Needs your confirmation', 'Stopped for safety']);
  assert.ok(all(rows[1], '.refusals-panel')[0].textContent.includes('This link was copied or restored with your Maestro.'));
  assert.strictEqual(all(rows[0], '.refusals-mark').length, 0);
  assert.ok(btnByText(t.host, 'Add a link'));
});

test('mount: an empty list says No links yet.', async () => {
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [] } } });
  await t.mount();
  assert.ok(t.host.textContent.includes('No links yet.'));
  assert.strictEqual(all(t.host, '.nl-row').length, 0);
});

// ---- This Maestro's name ------------------------------------------------------------------------------------------------
const selfNameRoute = (over = {}) => ({ 'GET /api/net/self-name': { status: 200, body: { ok: true, name: 'Studio', isDefault: true, defaultName: 'Maestro' }, ...over } });

test('self-name: the list shows the name at the top, with the default hint when isDefault', async () => {
  const t = setup({ ...listRoute, ...selfNameRoute() });
  await t.mount(); await flush();
  const row = all(t.host, '.nl-name-row')[0];
  assert.ok(row, 'the name row is there');
  assert.strictEqual(row.hidden, false);
  assert.ok(row.textContent.includes(N.NAME_LABEL) && row.textContent.includes('Studio'));
  assert.ok(row.textContent.includes(N.NAME_DEFAULT), 'isDefault: the (the default) hint after the name');
  assert.ok(btnByText(t.host, 'Change'));
  const get = t.calls.find((c) => c.url === '/api/net/self-name');
  assert.ok(get && get.method === 'GET');
});

test('self-name: the space sits between the name and the default hint (not glued)', async () => {
  const t = setup({ ...listRoute, 'GET /api/net/self-name': { status: 200, body: { ok: true, name: "Office Maestro", isDefault: true, defaultName: 'Maestro' } } });
  await t.mount(); await flush();
  const body = all(t.host, '.nl-name-body')[0];
  assert.ok(body, 'the name row is there');
  assert.ok(body.textContent.includes("Office Maestro" + ' ' + N.NAME_DEFAULT), 'name, a space, then the hint: ' + JSON.stringify(body.textContent));
  assert.ok(!body.textContent.includes("Office Maestro" + N.NAME_DEFAULT), 'not glued together');
});

test('self-name: Change prefills the input (maxlength 80), Save PUTs {name} and shows the new name; Cancel keeps the name', async () => {
  let saved = 'Studio';
  const t = setup({
    ...listRoute,
    ...selfNameRoute(),
    'PUT /api/net/self-name': (body) => ({ status: 200, body: { ok: true, name: (body && body.name) || saved, isDefault: false } }),
  });
  await t.mount(); await flush();
  assert.ok(all(t.host, '.nl-name-row')[0].textContent.includes('Studio'));
  await press(t.host, 'Change');
  const inp = all(t.host, '.nl-name-row input')[0];
  assert.strictEqual(inp.getAttribute('maxlength'), '80');
  assert.strictEqual(inp.value, 'Studio', 'prefilled with the current name');
  inp.value = 'Workshop';
  await press(t.host, 'Save');
  const put = t.calls.find((c) => c.url === '/api/net/self-name' && c.method === 'PUT');
  assert.deepStrictEqual(put.body, { name: 'Workshop' });
  const row = all(t.host, '.nl-name-row')[0];
  assert.ok(row.textContent.includes('Workshop'), 'the new name shows');
  assert.ok(!row.textContent.includes('Studio'), 'the old name is gone');
  assert.ok(!row.textContent.includes(N.NAME_DEFAULT), 'the answer said isDefault: false');
  // Cancel goes back to the shown name without a PUT
  const putsBefore = t.calls.filter((c) => c.method === 'PUT').length;
  await press(t.host, 'Change');
  assert.strictEqual(all(t.host, '.nl-name-row input')[0].value, 'Workshop', 'prefilled with the name shown');
  await press(t.host, 'Cancel');
  assert.strictEqual(all(t.host, '.nl-name-row')[0].textContent.includes('Workshop'), true);
  assert.strictEqual(t.calls.filter((c) => c.method === 'PUT').length, putsBefore, 'Cancel sends nothing');
});

test('self-name: a 400 PUT shows Use 1 to 80 characters. next to the input, and the row keeps the name', async () => {
  const t = setup({
    ...listRoute,
    ...selfNameRoute(),
    'PUT /api/net/self-name': () => ({ status: 400, body: { error: 'invalid_name' } }),
  });
  await t.mount(); await flush();
  await press(t.host, 'Change');
  all(t.host, '.nl-name-row input')[0].value = '   ';
  await press(t.host, 'Save');
  const row = all(t.host, '.nl-name-row')[0];
  assert.ok(row.textContent.includes(N.NAME_INVALID), 'the fixed words next to the input');
  assert.ok(all(t.host, '.nl-name-row input')[0], 'the input is still there');
  assert.ok(btnByText(t.host, 'Save') && btnByText(t.host, 'Cancel'), 'the row keeps its buttons');
});

test('self-name: a failed GET hides the row', async () => {
  const t = setup({
    ...listRoute,
    'GET /api/net/self-name': { status: 500, body: { error: 'Something broke.' } },
  });
  await t.mount(); await flush();
  assert.strictEqual(all(t.host, '.nl-name-row').length, 0, 'hidden: the row is not drawn');
  assert.ok(!t.host.textContent.includes(N.NAME_LABEL));
  assert.ok(!btnByText(t.host, 'Change'));
  const t2 = setup({ ...listRoute, 'GET /api/net/self-name': { status: 404, body: { error: 'not_found' } } });
  await t2.mount(); await flush();
  assert.strictEqual(all(t2.host, '.nl-name-row').length, 0, 'a 404 hides it too');
});

test('confirm: the line names the selfName from the status, and is out when it is missing', async () => {
  const run = async (selfName) => {
    const t = setup({
      ...listRoute,
      'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging' } },
      'GET /api/net/pair': { status: 200, body: { ok: true, state: 'compare', fingerprint: 'AAAA BBBB', ...(selfName === undefined ? {} : { selfName }) } },
    });
    await t.mount();
    await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'I have an invite from the other side');
    all(t.host, 'input')[0].value = 'mmnet://x/AB';
    await press(t.host, 'Connect');
    await t.timers.tick();   // the poll brings the compare status
    await press(t.host, 'They match');
    return t;
  };
  const t1 = await run('Studio');
  assert.ok(t1.host.textContent.includes('The other Maestro will see this one as \u201CStudio\u201D.'), 'the line with the selfName');
  assert.ok(btnByText(t1.host, 'Confirm'));
  const t2 = await run(undefined);
  assert.ok(!t2.host.textContent.includes('will see this one as'), 'no selfName: the line is left out');
  assert.ok(btnByText(t2.host, 'Confirm'), 'the confirm button is still there');
});

test('mount: pressing the state words toggles its explanation in place (click, Enter, Space), and never opens the row', async () => {
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'paused' })] } }, 'GET /api/net/links/ln-1': { status: 200, body: { ok: true, link: link(), share: { agents: [] }, counts: {} } } });
  await t.mount();
  const chip = all(t.host, '.nl-state')[0];
  const expl = all(t.host, '.nl-expl')[0];
  assert.strictEqual(chip.getAttribute('role'), 'button'); assert.strictEqual(chip.getAttribute('tabindex'), '0');
  assert.strictEqual(expl.hidden, true); assert.strictEqual(chip.getAttribute('aria-expanded'), 'false');
  await chip.click();
  assert.strictEqual(expl.hidden, false); assert.strictEqual(chip.getAttribute('aria-expanded'), 'true');
  assert.ok(expl.textContent.includes('You paused this link'));
  const key = (k) => chip.listeners.keydown[0]({ key: k, preventDefault() {}, stopPropagation() {} });
  key('Enter'); assert.strictEqual(expl.hidden, true);
  key(' '); assert.strictEqual(expl.hidden, false);
  key('a'); assert.strictEqual(expl.hidden, false, 'another key does nothing');
  assert.strictEqual(t.calls.filter((c) => c.url.includes('/links/')).length, 0, 'no link was opened');
});

// ---- add a link ------------------------------------------------------------------------------------------------------------
const listRoute = { 'GET /api/net/links': { status: 200, body: { ok: true, links: [] } } };

test('add: step 1 asks what to link; step 2 the two choices; open posts {kind, name} and shows the code, the invite, Copy and the time left', async () => {
  const t = setup({ ...listRoute, 'POST /api/net/pair/open': OPEN, 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'open', role: 'listener', expiresAt: NOW + 9 * 60000 } } });
  await t.mount();
  await press(t.host, 'Add a link');
  assert.ok(t.host.textContent.includes('What do you want to link?'));
  assert.ok(btnByText(t.host, 'Another Maestro') && btnByText(t.host, 'A device'));
  await press(t.host, 'Another Maestro');
  assert.ok(btnByText(t.host, 'This Maestro waits for the other side') && btnByText(t.host, 'I have an invite from the other side'));
  await press(t.host, 'This Maestro waits for the other side');
  const name = all(t.host, 'input')[0]; name.value = '  Kitchen hub ';
  await press(t.host, 'Show the code');
  const open = t.calls.find((c) => c.url === '/api/net/pair/open');
  assert.strictEqual(open.method, 'POST'); assert.deepStrictEqual(open.body, { kind: 'install', name: 'Kitchen hub' });
  const text = t.host.textContent;
  assert.ok(text.includes('K7QX-92MD') && text.includes('mmnet://192.0.2.20:7443/K7QX92MD'));
  assert.ok(text.includes('About 9 minutes left.'));
  assert.ok(text.includes('On the other side, open Settings, Tools and connections, Links, Add a link'));
  assert.ok(!btnByText(t.host, 'Copy code'), 'one thing to hand over: the invite (the code is only a typed-by-hand fallback)');
  await press(t.host, 'Copy invite');
  assert.deepStrictEqual(t.copied, ['mmnet://192.0.2.20:7443/K7QX92MD']);
  assert.strictEqual(all(t.host, '.nl-copy').filter((b) => b.textContent.includes('Copied')).length, 1);
  assert.ok(btnByText(t.host, 'Cancel'));
  assert.strictEqual(t.timers.pending().length, 1, 'it polls');
  assert.strictEqual(t.timers.pending()[0].ms, 1500);
});

test('add: the invite line may break only after ":" and "/" — no break-all/anywhere, a wbr after each, and Copy still copies the exact line', async () => {
  const t = setup({ ...listRoute, 'POST /api/net/pair/open': OPEN, 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'open', role: 'listener', expiresAt: NOW + 9 * 60000 } } });
  const INVITE = 'mmnet://192.0.2.20:7443/K7QX92MD';
  await t.mount();
  await press(t.host, 'Add a link');
  await press(t.host, 'Another Maestro');
  await press(t.host, 'This Maestro waits for the other side');
  const name = all(t.host, 'input')[0]; name.value = 'Kitchen hub';
  await press(t.host, 'Show the code');
  const line = all(t.host, '.nl-copy')[0].querySelector('span.nl-big');
  assert.ok(line, 'the invite line is there');
  assert.strictEqual(line.style.wordBreak, 'normal', 'the line does not use break-all');
  assert.strictEqual(line.style.overflowWrap, 'normal', 'the line does not use overflow-wrap anywhere');
  assert.strictEqual(line.style.whiteSpace, 'normal');
  // the sequence in the line is the original letters as text nodes, each wbr right after a ":" or a "/" (its text node ends with that char)
  const seq = [...line.children];
  let i = 0, buf = '';
  for (const ch of INVITE) {
    if (ch === ':' || ch === '/') {
      assert.strictEqual(seq[i] && seq[i].textContent, buf + ch, 'the text node before the wbr ends with "' + ch + '": ' + (seq[i] ? seq[i].textContent : ''));
      i += 1; buf = '';
      assert.strictEqual(seq[i] && seq[i].tagName, 'WBR', 'a wbr right after "' + ch + '" at child ' + i);
      i += 1;
    } else buf += ch;
  }
  if (buf) { assert.strictEqual(seq[i] && seq[i].textContent, buf, 'the last piece: ' + buf); i += 1; }
  assert.strictEqual(i, seq.length, 'nothing extra in the line: ' + seq.map((k) => k.tagName + '=' + k.textContent).join(' | '));
  assert.strictEqual(line.textContent, INVITE, 'the letters are exactly the invite');
  await press(t.host, 'Copy invite');
  assert.deepStrictEqual(t.copied, [INVITE], 'Copy copies the original line, not the wbr-mangled element text');
});

test('add: a device, and an error from open is shown in place', async () => {
  const t = setup({ ...listRoute, 'POST /api/net/pair/open': { status: 409, body: { error: 'A pairing is already going on. Finish or cancel it first.', code: 'busy' } } });
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'A device'); await press(t.host, 'This Maestro waits for the other side'); await press(t.host, 'Show the code');
  assert.deepStrictEqual(t.calls.find((c) => c.url === '/api/net/pair/open').body, { kind: 'device', name: '' });
  assert.ok(t.host.textContent.includes('A pairing is already going on. Finish or cancel it first.'));
  assert.ok(btnByText(t.host, 'Show the code'), 'the form stays');
  assert.strictEqual(t.timers.pending().length, 0);
});

test('add: the other way, with an invite: redeem posts {invite, name}; an empty invite is not sent', async () => {
  const t = setup({ ...listRoute, 'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging', role: 'dialer', expiresAt: NOW + 600000 } } });
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'I have an invite from the other side');
  await press(t.host, 'Connect');
  assert.ok(t.host.textContent.includes('Paste the invite from the other side first.'));
  assert.strictEqual(t.calls.filter((c) => c.url.includes('redeem')).length, 0);
  const inputs = all(t.host, 'input');
  inputs[0].value = ' mmnet://10.0.0.5:7443/ABCD ';
  inputs[1].value = 'Workshop robot';
  await press(t.host, 'Connect');
  assert.deepStrictEqual(t.calls.find((c) => c.url.includes('redeem')).body, { invite: 'mmnet://10.0.0.5:7443/ABCD', name: 'Workshop robot' });
  assert.ok(t.host.textContent.includes('Connecting to the other side…'));
  assert.strictEqual(t.timers.pending().length, 1);
});

test('add: polling shows the fingerprint and the two buttons; They match asks for the account check; a 403 stepUp keeps the fields and shows its error; Confirm posts {password, code}; linked goes back to the list', async () => {
  let pair = { ok: true, state: 'exchanging', role: 'dialer' };
  let confirmStatus = 403;
  let refusal = 'That password is not right.';
  const t = setup({
    ...listRoute,
    'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging', role: 'dialer' } },
    'GET /api/net/pair': () => ({ status: 200, body: pair }),
    'POST /api/net/pair/confirm': () => (confirmStatus === 403 ? { status: 403, body: { error: refusal, stepUp: true } } : { status: 200, body: { ok: true, state: 'waiting-peer', role: 'dialer', fingerprint: 'K7QX 92MD 4HZT 0ABC 11PQ RSTV WX2Y' } }),
  });
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'I have an invite from the other side');
  all(t.host, 'input')[0].value = 'mmnet://x/AB';
  await press(t.host, 'Connect');
  assert.ok(t.host.textContent.includes('Connecting to the other side…'));
  pair = { ok: true, state: 'compare', role: 'dialer', fingerprint: 'k7qx 92md 4hzt 0abc 11pq rstv wx2y' };
  await t.timers.tick();
  const fp = all(t.host, '.nl-fp')[0];
  assert.strictEqual(fp.textContent, 'K7QX 92MD 4HZT 0ABC 11PQ RSTV WX2Y');
  assert.ok(t.host.textContent.includes('Check that the other screen shows exactly the same letters and numbers.'));
  assert.ok(btnByText(t.host, 'They match') && btnByText(t.host, 'They do not match') && btnByText(t.host, 'Cancel'));
  assert.strictEqual(all(t.host, 'input').length, 0, 'no password asked before They match');
  await press(t.host, 'They match');
  // the shared account check (as on the share card): the password only, under the step 'Confirm it is you'
  assert.strictEqual(all(t.host, 'h5')[0].textContent, 'Confirm it is you');
  assert.ok(t.host.textContent.includes('This links the other side to your Maestro. Nothing is shared until you choose it.') && t.host.textContent.includes('First, your Maestro checks it is you.'));
  assert.strictEqual(all(t.host, '.su-check').length, 1);
  const inputs = all(t.host, 'input');
  assert.strictEqual(inputs.length, 1, 'no two-factor box for an account without it');
  assert.strictEqual(inputs[0].type, 'password');
  assert.ok(!t.host.textContent.includes('Two-factor'));
  inputs[0].value = 'wrong';
  await t.timers.tick();   // a poll with the same status must not wipe the field
  assert.strictEqual(all(t.host, 'input')[0], inputs[0]);
  assert.strictEqual(inputs[0].value, 'wrong');
  await press(t.host, 'Confirm');
  const conf = () => t.calls.filter((c) => c.url === '/api/net/pair/confirm');
  assert.deepStrictEqual(conf()[0].body, { password: 'wrong', code: '', fingerprint: 'k7qx 92md 4hzt 0abc 11pq rstv wx2y' });
  const err = all(t.host, '.su-error')[0];
  assert.strictEqual(err.textContent, 'That password is not right.');
  const kids = all(t.host, '.su-check')[0].children;
  assert.strictEqual(kids[Array.prototype.indexOf.call(kids, all(t.host, '.su-field')[0]) + 1], err, 'the sentence sits under the password box');
  assert.strictEqual(all(t.host, 'input')[0], inputs[0], 'same field');
  assert.strictEqual(inputs[0].value, '', 'the password is emptied after every send');
  assert.ok(t.host.textContent.includes('K7QX 92MD'), 'the fingerprint stays');
  // a refusal about the code adds the code box, with the sentence under it
  refusal = 'Enter the code from your two-factor app.';
  inputs[0].value = 'right';
  await press(t.host, 'Confirm');
  const both = all(t.host, 'input');
  assert.strictEqual(both.length, 2);
  assert.ok(t.host.textContent.includes('Two-factor code'));
  confirmStatus = 200;
  both[0].value = 'right'; both[1].value = ' 123456 ';
  await press(t.host, 'Confirm');
  assert.deepStrictEqual(conf()[2].body, { password: 'right', code: '123456', fingerprint: 'k7qx 92md 4hzt 0abc 11pq rstv wx2y' });
  assert.ok(t.host.textContent.includes('Waiting for the other side to confirm'));
  assert.strictEqual(all(t.host, 'input').length, 0);
  pair = { ok: true, state: 'linked', role: 'dialer', linkId: 'ln-9' };
  await t.timers.tick();
  assert.ok(t.host.textContent.includes('Nothing is shared yet. To let the other side use one of your agents, ask Maestro to share it.') && btnByText(t.host, 'Ask Maestro to share an agent'));
  assert.strictEqual(t.timers.pending().length, 0, 'polling stopped');
  const before = t.calls.filter((c) => c.url === '/api/net/links').length;
  await press(t.host, 'Back to links');
  assert.strictEqual(t.calls.filter((c) => c.url === '/api/net/links').length, before + 1);
  assert.ok(t.host.textContent.includes('No links yet.'));
});

test('add: They do not match cancels and says so; Cancel posts cancel and goes back to the list; polling stops with the view', async () => {
  let pair = { ok: true, state: 'compare', fingerprint: 'AAAA BBBB' };
  const routes = { ...listRoute, 'POST /api/net/pair/open': OPEN, 'GET /api/net/pair': () => ({ status: 200, body: pair }), 'POST /api/net/pair/cancel': { status: 200, body: { ok: true, state: 'cancelled' } } };
  const t = setup(routes);
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'This Maestro waits for the other side'); await press(t.host, 'Show the code');
  await t.timers.tick();
  await press(t.host, 'They do not match');
  assert.ok(t.calls.some((c) => c.method === 'POST' && c.url === '/api/net/pair/cancel'));
  assert.ok(t.host.textContent.includes('Pairing stopped. Someone may be in the middle: try again on a network you trust.'));
  assert.strictEqual(t.timers.pending().length, 0);

  const t2 = setup(routes);
  await t2.mount();
  await press(t2.host, 'Add a link'); await press(t2.host, 'Another Maestro'); await press(t2.host, 'This Maestro waits for the other side'); await press(t2.host, 'Show the code');
  assert.strictEqual(t2.timers.pending().length, 1);
  await press(t2.host, 'Cancel');
  assert.ok(t2.calls.some((c) => c.method === 'POST' && c.url === '/api/net/pair/cancel'));
  assert.ok(t2.host.textContent.includes('No links yet.'));
  assert.deepStrictEqual(t2.timers.pending().map((x) => x.ms), [N.REFRESH_MS], 'the pairing poll is gone; only the open list re-reads');
});

test('add: failed and cancelled show the server sentence or "The pairing ended." with Start again; paused says when', async () => {
  let pair = { ok: true, state: 'failed', error: 'The code is not right.' };
  const t = setup({ ...listRoute, 'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging' } }, 'GET /api/net/pair': () => ({ status: 200, body: pair }) });
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'I have an invite from the other side');
  all(t.host, 'input')[0].value = 'mmnet://x/AB'; await press(t.host, 'Connect');
  await t.timers.tick();
  assert.ok(t.host.textContent.includes('The code is not right.'));
  assert.ok(btnByText(t.host, 'Start again'));
  assert.strictEqual(t.timers.pending().length, 0);
  await press(t.host, 'Start again');
  assert.ok(t.host.textContent.includes('What do you want to link?'));

  pair = { ok: true, state: 'cancelled' };
  const t2 = setup({ ...listRoute, 'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging' } }, 'GET /api/net/pair': () => ({ status: 200, body: pair }) });
  await t2.mount();
  await press(t2.host, 'Add a link'); await press(t2.host, 'Another Maestro'); await press(t2.host, 'I have an invite from the other side');
  all(t2.host, 'input')[0].value = 'mmnet://x/AB'; await press(t2.host, 'Connect');
  await t2.timers.tick();
  assert.ok(t2.host.textContent.includes('The pairing ended.'));

  pair = { ok: true, state: 'paused', pausedUntil: NOW + 3 * 60000 };
  const t3 = setup({ ...listRoute, 'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging' } }, 'GET /api/net/pair': () => ({ status: 200, body: pair }) });
  await t3.mount();
  await press(t3.host, 'Add a link'); await press(t3.host, 'Another Maestro'); await press(t3.host, 'I have an invite from the other side');
  all(t3.host, 'input')[0].value = 'mmnet://x/AB'; await press(t3.host, 'Connect');
  await t3.timers.tick();
  assert.ok(t3.host.textContent.includes('Pairing is paused after too many wrong codes. You can try again in about 3 minutes.'));
});

// ---- one link --------------------------------------------------------------------------------------------------------------
const detail = (over = {}, extra = {}) => ({ status: 200, body: { ok: true, link: link(over), share: { agents: [{ agent: 'helper', display: 'Helper', level: 'look', knowledge: false }, { agent: 'cook', display: 'Cook', level: 'answer' }], models: 0, files: false }, counts: { day: { total: 12, completed: 11, failed: 1, refused: 0 }, week: { total: 40, completed: 38, failed: 1, refused: 1 } }, ...extra } });

test('link view: name, kind, state with its explanation, last connected, the share, the counts, and the buttons by state', async () => {
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } }, 'GET /api/net/links/ln-1': detail({ connected: true, connectedSince: NOW - 60000 }) });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  assert.ok(t.calls.some((c) => c.method === 'GET' && c.url === '/api/net/links/ln-1'));
  const text = t.host.textContent;
  for (const w of ['Kitchen hub', 'Another Maestro', 'Connected', 'Connected since 1 min ago', 'Helper: answer questions and look things up (read-only tools)', 'Cook: answer questions only', 'Ask Maestro to change which agents are shared.', 'In the last day: 12 requests, 1 failed, 0 refused', 'In the last week: 40 requests, 1 failed, 1 refused']) assert.ok(text.includes(w), w);
  const chip = all(t.host, '.nl-state')[0]; await chip.click();
  assert.ok(all(t.host, '.nl-expl')[0].textContent.includes('working'));
  assert.ok(btnByText(t.host, 'Pause') && btnByText(t.host, 'Remove') && btnByText(t.host, 'Back to links'));
  assert.ok(!btnByText(t.host, 'Resume'));
  assert.strictEqual(all(t.host, 'input').length, 0, 'read only: the share cannot be edited here');
});

test('link view: Pause posts and the view reloads; Resume for a paused link; no body proof is asked', async () => {
  let state = 'active';
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } },
    'GET /api/net/links/ln-1': () => detail({ state }),
    'POST /api/net/links/ln-1/pause': () => { state = 'paused'; return { status: 200, body: { ok: true } }; },
    'POST /api/net/links/ln-1/resume': () => { state = 'active'; return { status: 200, body: { ok: true } }; },
  });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  await press(t.host, 'Pause');
  const p = t.calls.find((c) => c.url === '/api/net/links/ln-1/pause');
  assert.strictEqual(p.method, 'POST'); assert.ok(!p.body.password && !p.body.code);
  assert.ok(t.host.textContent.includes('Paused') && btnByText(t.host, 'Resume') && !btnByText(t.host, 'Pause'));
  await press(t.host, 'Resume');
  assert.ok(t.calls.some((c) => c.method === 'POST' && c.url === '/api/net/links/ln-1/resume'));
  assert.ok(btnByText(t.host, 'Pause'));
});

test('link view: a refused Pause shows the server text in place', async () => {
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } },
    'GET /api/net/links/ln-1': detail(),
    'POST /api/net/links/ln-1/pause': { status: 409, body: { error: 'Only a connected link can be paused.' } },
  });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  await press(t.host, 'Pause');
  assert.ok(t.host.textContent.includes('Only a connected link can be paused.'));
});

test('link view: Remove asks once, in place, with what removal does; then posts remove and goes back to the list', async () => {
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } },
    'GET /api/net/links/ln-1': detail(),
    'POST /api/net/links/ln-1/remove': { status: 200, body: { ok: true } },
  });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  const box = all(t.host, '.nl-confirm')[0];
  assert.strictEqual(box.hidden, true);
  await press(t.host, 'Remove');
  assert.strictEqual(box.hidden, false);
  assert.strictEqual(box.querySelector('.nl-remove-text').textContent, 'Removing ends this link at once. Everything shared over it stops: the agents and models you share with them, the agents and models they share with you, and asks in both directions. Its keys are destroyed, its conversations are deleted and its own agents are archived. Its usage history is kept. To link again you pair again.');
  assert.ok(!t.calls.some((c) => c.url.endsWith('/remove')), 'nothing posted before the confirm');
  await press(t.host, 'Keep it');
  assert.strictEqual(box.hidden, true);
  await press(t.host, 'Remove'); await press(t.host, 'Remove this link');
  assert.strictEqual(t.calls.filter((c) => c.method === 'POST' && c.url === '/api/net/links/ln-1/remove').length, 1);
  assert.ok(all(t.host, '.nl-row').length === 1 && btnByText(t.host, 'Add a link'), 'back on the list');
});

test('link view: a removed link has no Pause, Resume or Remove; an attention state says why; an unknown link says not found', async () => {
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'removed' })] } }, 'GET /api/net/links/ln-1': detail({ state: 'removed' }) });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  assert.ok(!btnByText(t.host, 'Pause') && !btnByText(t.host, 'Resume') && !btnByText(t.host, 'Remove') && btnByText(t.host, 'Back to links'));
  const t2 = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'flagged' })] } }, 'GET /api/net/links/ln-1': detail({ state: 'flagged' }) });
  await t2.mount();
  await all(t2.host, '.nl-row')[0].click(); await flush();
  assert.ok(t2.host.textContent.includes('Two computers used this link at the same time, so it was stopped.'));
  const t3 = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } }, 'GET /api/net/links/ln-1': { status: 404, body: { error: 'not_found' } } });
  await t3.mount();
  await all(t3.host, '.nl-row')[0].click(); await flush();
  assert.ok(t3.host.textContent.includes('This link was not found.'));
});

test('no innerHTML anywhere in the page script, and no characters that must not be written', () => {
  const src = read('lib/ui-net-links.js');
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(src));
  const banned = [String.fromCharCode(0xFE0F), String.fromCharCode(0x200D), 'open' + 'claw'];
  assert.ok(!banned.some((b) => src.toLowerCase().includes(b)));
});

// ---- the page wiring ----------------------------------------------------------------------------------------------------
test('wiring: app.js draws the Links section for admins only and loads it; the group lists it; static-files maps it; index.html loads it after ui-refusals.js', () => {
  const app = read('app.js');
  const i = app.indexOf('id="st-links-section"');
  assert.ok(i > 0);
  assert.ok(/if \(isHubAdmin\(\)\) \{\s*html \+= `<div class="st-section" id="st-links-section"><h4>Links<\/h4>[\s\S]{0,700}setTimeout\(stLinksLoad, 0\);\s*\}/.test(app));
  // changed on purpose (S2 part 2): a sharing notice's change id rides along (focusChange), used once
  assert.ok(/function stLinksLoad\(\) \{[\s\S]{0,400}window\.hubNetLinks[\s\S]{0,500}\.mount\(host, \{ doc: document, fetch: \(u, o\) => fetch\(u, o\), \.\.\.\(focusChange \? \{ focusChange \} : \{\}\) \}\)/.test(app));
  const groupSrc = read('lib/ui-settings-groups.js');
  assert.ok(/id: 'tools'[\s\S]{0,400}'st-links-section'/.test(groupSrc));
  assert.ok(/id: 'tools'[^\n]*sub: '[^']*links/.test(groupSrc));
  const { resolve } = require('../lib/static-files');
  const r = resolve('/ui-net-links.js', root);
  assert.ok(r && r.endsWith(path.join('lib', 'ui-net-links.js')));
  const idx = read('index.html');
  const a = idx.indexOf('<script src="/ui-refusals.js"></script>'); const b = idx.indexOf('<script src="/ui-net-links.js"></script>');
  assert.ok(a > 0 && b > a);
});

test('list: a pairing still going on is offered again (Go back to it / Cancel it); an old window says its code is not shown again', async () => {
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [] } },
    'GET /api/net/pair': { status: 200, body: { ok: true, state: 'open', role: 'listener', expiresAt: NOW + 5 * 60000 } },
    'POST /api/net/pair/cancel': { status: 200, body: { ok: true, state: 'cancelled' } },
  });
  await t.mount(); await flush();
  assert.ok(t.host.textContent.includes(N.ONGOING_TEXT));
  await press(t.host, 'Go back to it');
  assert.ok(t.host.textContent.includes(N.CODE_GONE));
  assert.ok(btnByText(t.host, 'Cancel'));
  const t2 = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [] } },
    'GET /api/net/pair': { status: 200, body: { ok: true, state: 'idle' } },
  });
  await t2.mount(); await flush();
  assert.ok(!t2.host.textContent.includes(N.ONGOING_TEXT), 'nothing going on: nothing offered');
});

test('link view: a link stopped for safety offers Resume; a copied or restored one shows the account check under the red box with one button "Confirm this is the live Maestro" (confirm-live)', async () => {
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'flagged' })] } },
    'GET /api/net/links/ln-1': detail({ state: 'flagged' }),
  });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  assert.ok(btnByText(t.host, 'Resume…') && !btnByText(t.host, 'Resume'), 'stopped for safety: Resume opens the account check');
  let posted = null;
  const t2 = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'needs-confirm' })] } },
    'GET /api/net/links/ln-1': detail({ state: 'needs-confirm' }),
    'POST /api/net/confirm-live': (b) => { posted = b; return { status: 403, body: { error: 'The password is not right.', stepUp: true } }; },
  });
  await t2.mount();
  await all(t2.host, '.nl-row')[0].click(); await flush();
  assert.ok(!btnByText(t2.host, 'Resume'));
  assert.ok(!btnByText(t2.host, 'This is the live Maestro'), 'no second bright button: the check is open under the red box');
  assert.ok(t2.host.textContent.includes(N.LIVE_TEXT));
  const inputs = all(t2.host, 'input');
  inputs[0].value = 'pw-1'; inputs[1].value = '123456';
  await press(t2.host, 'Confirm this is the live Maestro');
  assert.deepStrictEqual(posted, { password: 'pw-1', code: '123456' });
  assert.ok(t2.host.textContent.includes('The password is not right.'));
  assert.strictEqual(all(t2.host, 'input')[0].value, 'pw-1', 'the fields keep what was typed');
});

test('add: "They match" belongs to the fingerprint it was said of: a new fingerprint (another exchange) takes it back and asks again', async () => {
  let pair = { ok: true, state: 'compare', role: 'listener', fingerprint: 'AAAA BBBB CCCC' };
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [] } },
    'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging', role: 'dialer' } },
    'GET /api/net/pair': () => ({ status: 200, body: pair }),
  });
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'I have an invite from the other side');
  all(t.host, 'input')[0].value = 'mmnet://192.0.2.20:47414/K7QX-92MD-T4WP';
  await press(t.host, 'Connect');
  await t.timers.tick();
  await press(t.host, 'They match');
  assert.ok(btnByText(t.host, 'Confirm'));
  pair = { ok: true, state: 'compare', role: 'listener', fingerprint: 'DDDD EEEE FFFF' };
  await t.timers.tick();
  assert.ok(!btnByText(t.host, 'Confirm'), 'the account check is gone');
  assert.ok(btnByText(t.host, 'They match') && t.host.textContent.includes('DDDD'), 'the new fingerprint is shown and asked about');
});

test('an active link whose connection is not known (connected null) never reads "Not connected": it reads "Set up", with no connection line', async () => {
  assert.strictEqual(N.stateWords('active', null), 'Set up');
  assert.ok(!/not connected/i.test(N.stateExplain('active', null)));
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ connected: null, connectedSince: null })] } } });
  await t.mount(); await flush();
  const row = all(t.host, '.nl-row')[0].textContent;
  assert.ok(row.includes('Set up') && !/not connected|connected since|last connected/i.test(row), row);
});

test('Easel round 1: the account check says nothing is shared; the remove question puts Keep it first; They do not match is not red; each way to link says when to pick it; the Ask buttons ask Maestro', async () => {
  const asked = [];
  const t = setup({ ...listRoute, 'GET /api/net/links': { status: 404, body: { error: 'not_found' } } }, { askLead: (x) => { asked.push(x); return true; } });
  await t.mount();
  await press(t.host, 'Ask Maestro to turn on links');
  assert.deepStrictEqual(asked, ['Turn on links.']);
  const src = read('lib/ui-net-links.js');
  assert.ok(src.includes("'This links the other side to your Maestro. Nothing is shared until you choose it. First, your Maestro checks it is you.'"));
  assert.ok(!src.includes('This gives the other side access'));
  assert.ok(src.indexOf("btn('Keep it'") < src.indexOf("btn('Remove this link'"), 'Keep it comes first');
  assert.ok(/btn\('They do not match', ''/.test(src), 'a plain outline: red is for stop or delete');
  assert.ok(src.includes('Start here if nobody has made an invite yet.') && src.includes('Choose this if the other side sent you an invite.'));
});

test('link view: resuming a link stopped for safety asks for the account check and posts it; a refusal keeps the fields', async () => {
  const posted = [];
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'flagged' })] } },
    'GET /api/net/links/ln-1': detail({ state: 'flagged' }),
    'POST /api/net/links/ln-1/resume': (b) => { posted.push(b); return { status: 403, body: { error: 'That password is not right.', stepUp: true } }; },
  });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  await press(t.host, 'Resume…');
  assert.ok(t.host.textContent.includes(N.RESUME_SAFE_TEXT));
  const inputs = all(t.host, 'input'); inputs[0].value = 'pw-2'; inputs[1].value = '654321';
  await press(t.host, 'Resume this link');
  assert.deepStrictEqual(posted, [{ password: 'pw-2', code: '654321' }]);
  assert.ok(t.host.textContent.includes('That password is not right.'));
  assert.strictEqual(all(t.host, 'input')[0].value, 'pw-2');
});

test('remove: when some clean-up is kept (the server says cleanupPending), the list says it is tried again at the next start, with no card for the removed link', async () => {
  let removed = false;
  const t = setup({
    'GET /api/net/links': () => ({ status: 200, body: removed ? { ok: true, links: [], cleanupPending: true } : { ok: true, links: [link()], cleanupPending: false } }),
    'GET /api/net/links/ln-1': detail(),
    'POST /api/net/links/ln-1/remove': () => { removed = true; return { status: 200, body: { ok: true, removed: true, failed: 2 } }; },
  });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  await press(t.host, 'Remove');
  await press(t.host, 'Remove this link'); await flush();
  assert.ok(t.host.textContent.includes(N.REMOVED_RETRY));
  assert.strictEqual(all(t.host, '.nl-row').length, 0);
  assert.ok(!t.host.textContent.includes('Removed'));
});

// ---- S2 part 2: recent sharing changes on a link's screen, Undo, and the notice link ---------------------------------------
const CH = (over = {}) => ({ id: '0a1b2c3d4e5f', at: NOW - 5 * 60000, by: 'lead', byDisplay: 'Maestro', action: 'narrow', link: 'ln-1', words: ['Helper (agent: helper), what it may do: answer questions and look things up (read-only tools) -> answer questions only'], canUndo: true, ...over });
const linkRoutes = (changes, extra = {}) => ({
  'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } },
  'GET /api/net/links/ln-1': detail(),
  'GET /api/net/share-changes': { status: 200, body: { entries: changes } },
  ...extra,
});
const openLink = async (t) => { await t.mount(); await all(t.host, '.nl-row')[0].click(); await flush(); };

test('changes: the section lists this link\'s changes newest first, in the server\'s words, with when and who; Undo only when canUndo', async () => {
  const older = CH({ id: '000000000001', at: NOW - 2 * 3600000, words: ['The link was paused.'], action: 'pause', canUndo: false });
  const other = CH({ id: '000000000002', link: 'ln-9', words: ['Not this link.'] });
  const t = setup(linkRoutes([older, other, CH()]));
  await openLink(t);
  const text = t.host.textContent;
  assert.ok(text.includes(N.CHANGES_TITLE));
  const rows = all(t.host, '.nl-change');
  assert.deepStrictEqual(rows.map((r) => r.getAttribute('data-change')), ['0a1b2c3d4e5f', '000000000001'], 'this link only, newest first');
  assert.ok(rows[0].textContent.includes('5 min ago · Asked by Maestro'));
  // drawn as its head and two lines, Before and Now (no arrow)
  assert.ok(rows[0].textContent.includes('Helper (agent: helper), what it may do:Before: answer questions and look things up (read-only tools)Now: answer questions only'));
  assert.ok(!rows[0].textContent.includes('->'));
  assert.ok(!text.includes('Not this link.'));
  assert.ok(btnByText(rows[0], 'Undo'));
  assert.strictEqual(all(rows[1], 'button').length, 0, 'no Undo once it cannot be undone');
  assert.doesNotMatch(text, /\{|"agents"/, 'no JSON');
});

test('changes: none yet says so; an owner undo reads "Done by you"', async () => {
  const t = setup(linkRoutes([]));
  await openLink(t);
  assert.ok(t.host.textContent.includes(N.CHANGES_NONE));
  assert.strictEqual(N.whoWords({ by: 'owner', action: 'undo' }), 'Done by you');
  assert.strictEqual(N.whoWords({ by: 'lead', byDisplay: 'Maestro' }), 'Asked by Maestro');
});

test('undo: 200 says what was put back and the link screen reloads', async () => {
  let undone = false;
  const t = setup(linkRoutes([CH()], { 'POST /api/net/share-changes/undo': (b) => { undone = b && b.id === '0a1b2c3d4e5f' && !('password' in b); return { status: 200, body: { ok: true, text: 'Undone.' } }; } }));
  await openLink(t);
  const before = t.calls.filter((c) => c.url === '/api/net/links/ln-1').length;
  await press(t.host, 'Undo');
  assert.ok(undone, 'the change id, no password');
  assert.ok(t.calls.filter((c) => c.url === '/api/net/links/ln-1').length > before, 'the link screen reloads');
  assert.ok(t.host.textContent.includes('Undone.'));
});

test('undo: 409 shows the server\'s sentence and keeps the row', async () => {
  const t = setup(linkRoutes([CH()], { 'POST /api/net/share-changes/undo': { status: 409, body: { error: 'It changed since, so it was not undone.' } } }));
  await openLink(t);
  await press(t.host, 'Undo');
  const row = all(t.host, '.nl-change')[0];
  assert.ok(row.querySelector('.nl-err') && row.textContent.includes('It changed since, so it was not undone.'));
  assert.strictEqual(all(t.host, 'input').length, 0);
});

test('undo: 403 with stepUp opens the account check in the row; the same Undo resends with the password, which is emptied', async () => {
  const sent = [];
  const t = setup(linkRoutes([CH()], { 'POST /api/net/share-changes/undo': (b) => { sent.push(b); return sent.length === 1 ? { status: 403, body: { error: 'Undoing this gives back more than a card allows: enter your password (and two-factor code).', stepUp: true } } : sent.length === 2 ? { status: 403, body: { error: 'That password is not right.', stepUp: true } } : { status: 200, body: { ok: true, text: 'Undone.' } }; } }));
  await openLink(t);
  await press(t.host, 'Undo');
  const row = all(t.host, '.nl-change')[0];
  const check = row.querySelector('.su-check');
  assert.ok(check, 'the check opens in the row');
  assert.ok(check.textContent.includes('First, your Maestro checks it is you. Then it puts this change back.'));
  const pw = all(check, 'input').find((i) => i.type === 'password' || i.getAttribute('type') === 'password');
  pw.value = 'wrong';
  await press(row, 'Undo');
  assert.deepStrictEqual(sent[1], { id: '0a1b2c3d4e5f', password: 'wrong', code: '' });
  assert.strictEqual(pw.value, '', 'emptied after sending');
  assert.ok(row.querySelector('.su-error').textContent === 'That password is not right.');
  pw.value = 'right';
  await press(row, 'Undo');
  assert.deepStrictEqual(sent[2], { id: '0a1b2c3d4e5f', password: 'right', code: '' });
  assert.ok(t.host.textContent.includes('Undone.'));
});

test('notice link: changeFromLocation reads /?links=1#<id> only', () => {
  assert.strictEqual(N.changeFromLocation('?links=1', '#0a1b2c3d4e5f'), '0a1b2c3d4e5f');
  assert.strictEqual(N.changeFromLocation('?links=1&desktop=once', '#0a1b2c3d4e5f'), '0a1b2c3d4e5f');
  assert.strictEqual(N.changeFromLocation('', '#0a1b2c3d4e5f'), '');
  assert.strictEqual(N.changeFromLocation('?links=1', '#settings-for=OPT-1110'), '');
  assert.strictEqual(N.changeFromLocation('?links=1', '#0A1B'), '');
});

test('notice link: mount with focusChange opens that change\'s link with the change marked and scrolled to; a gone change says so', async () => {
  const t = setup(linkRoutes([CH()]), {});
  t.env.focusChange = '0a1b2c3d4e5f';
  await N.mount(t.host, t.env); await flush();
  const row = all(t.host, '.nl-change')[0];
  assert.ok(row && row.classList.contains('nl-change-focus'));
  assert.ok(row.scrolled > 0);
  const t2 = setup(linkRoutes([]));
  t2.env.focusChange = 'ffffffffffff';
  await N.mount(t2.host, t2.env); await flush();
  assert.ok(t2.host.textContent.includes(N.CHANGE_GONE));
  assert.ok(all(t2.host, '.nl-row').length === 1, 'the list');
});

test('notice link wiring: /links goes to /?links=1; the desktop and the phone frame hand the change to the Links screen', () => {
  assert.match(read('server.js'), /pathname === '\/links'\) \{[\s\S]{0,300}res\.writeHead\(302, \{ Location: '\/\?links=1', 'Cache-Control': 'no-store' \}\)/);
  const app = read('app.js');
  assert.match(app, /netLinksDoorStart\(\);   \/\/ \/\?links=1#<change id>[^\n]*\n\s+settingsDoorStart\(\);/);
  assert.match(app, /if \(typeof netLinksDoorStart === 'function'\) netLinksDoorStart\(\);[^\n]*\n\s+if \(isHubAdmin\(\) && typeof settingsDoorStart === 'function'\) settingsDoorStart\(\);/);
  assert.match(app, /N\.mount\(host, \{ doc: document, fetch: \(u, o\) => fetch\(u, o\), \.\.\.\(focusChange \? \{ focusChange \} : \{\}\) \}\)/);
  const mob = read('mobile.js');
  assert.match(mob, /settingsNetChangeNext = netChange;[^\n]*\n\s+settingsSheetOpen\('OPT-1110'\);/);
  // caught when the script loads: the start-up routing reads the hash as a route before the Settings door runs
  assert.match(mob, /let netChangeLoadUrl = \(typeof location !== 'undefined'\) \? netChangeFromLocation\(location\.search, location\.hash\) : '';/);
  assert.match(mob, /let netChangeAtLoad = netChangeLoadUrl \|\| \(\(typeof location !== 'undefined'\) \? netChangeKept\(\) : ''\);/);
  // only an id from the address is kept; a kept id that was used is not kept again (review r3)
  assert.match(mob, /if \(fromUrl\) \{ try \{ sessionStorage\.setItem\(NET_CHANGE_KEY, JSON\.stringify\(\{ id: fromUrl, at: Date\.now\(\) \}\)\);/);
  // kept for a minute across the one reload a new service worker causes; this tab only; cleared when read
  const kept = new Function('sessionStorage', 'Date', mob.slice(mob.indexOf("const NET_CHANGE_KEY"), mob.indexOf('\n}\n', mob.indexOf('function netChangeKept(')) + 2) + '\nreturn netChangeKept;');
  const store = (v) => { const m = new Map(v === undefined ? [] : [['mm-net-change', v]]); return { getItem: (k) => (m.has(k) ? m.get(k) : null), removeItem: (k) => m.delete(k), m }; };
  const at = (t) => ({ now: () => t });
  const s1 = store(JSON.stringify({ id: '0a1b2c3d4e5f', at: 1000 }));
  assert.strictEqual(kept(s1, at(30000))(), '0a1b2c3d4e5f');
  assert.strictEqual(s1.m.size, 0, 'cleared when read');
  assert.strictEqual(kept(store(JSON.stringify({ id: '0a1b2c3d4e5f', at: 1000 })), at(70000))(), '', 'older than a minute: dropped');
  assert.strictEqual(kept(store(JSON.stringify({ id: 'x"><img', at: 1000 })), at(2000))(), '', 'not 12 hex: dropped');
  assert.strictEqual(kept(store(), at(2000))(), '');
  assert.match(mob, /const fromUrl = netChangeFromLocation\(location\.search, location\.hash\) \|\| netChangeLoadUrl;[^\n]*\n\s+const netChange = fromUrl \|\| netChangeAtLoad;/);
  assert.match(mob, /if \(s\.netChange\) s\.frame\.src = s\.frame\.src\.replace\('\?', '\?netchange=' \+ s\.netChange \+ '&'\);/);
  // the phone keeps the same rule as the Links module
  const fn = new Function(mob.slice(mob.indexOf('function netChangeFromLocation('), mob.indexOf('\n}\n', mob.indexOf('function netChangeFromLocation(')) + 2) + '\nreturn netChangeFromLocation;')();
  for (const [s, h] of [['?links=1', '#0a1b2c3d4e5f'], ['', '#0a1b2c3d4e5f'], ['?links=1', '#x']]) assert.strictEqual(fn(s, h), N.changeFromLocation(s, h));
});

test('notice link: a change older than the newest ten of its link is still shown and marked; a failed read says so', async () => {
  const many = [];
  for (let i = 0; i < 12; i++) many.push(CH({ id: 'aaaaaaaaaa' + String(i).padStart(2, '0'), at: NOW - (20 - i) * 60000, canUndo: false }));
  const t = setup(linkRoutes(many));
  t.env.focusChange = 'aaaaaaaaaa00';   // the oldest: outside the newest ten
  await N.mount(t.host, t.env); await flush();
  const rows = all(t.host, '.nl-change');
  assert.strictEqual(rows.length, 11);
  assert.ok(rows[10].getAttribute('data-change') === 'aaaaaaaaaa00' && rows[10].classList.contains('nl-change-focus'));
  const t2 = setup({ ...linkRoutes([]), 'GET /api/net/share-changes': { status: 500, body: { error: 'Something went wrong.' } } });
  t2.env.focusChange = 'aaaaaaaaaa00';
  await N.mount(t2.host, t2.env); await flush();
  assert.ok(t2.host.textContent.includes('Something went wrong.'));
  assert.ok(!t2.host.textContent.includes(N.CHANGE_GONE));
});

test('changes: a damaged line whose "by" is not a string still draws, as "Asked by an agent"', async () => {
  assert.strictEqual(N.whoWords({ by: { toString: null }, byDisplay: '' }), 'Asked by an agent');
  const t = setup(linkRoutes([CH({ by: { toString: null }, byDisplay: '' })]));
  await openLink(t);
  assert.ok(all(t.host, '.nl-change')[0].textContent.includes('Asked by an agent'));
});

test('undo words: the check says what the undo gives back; an undone change is marked; Undone. sits on its row; Cancel closes the check', async () => {
  assert.strictEqual(N.undoThen({ undoWords: ['Helper (agent: helper), what it may do: answer questions only -> answer questions and look things up (read-only tools)'] }), 'Then Helper may again answer questions and look things up.');
  assert.strictEqual(N.undoThen({ undoWords: ['The link is active again.'] }), 'Then the link is active again.');
  assert.strictEqual(N.undoThen({ undoWords: [] }), 'Then it puts this change back.');
  assert.strictEqual(N.undoThen({ undoWords: ['Scout (agent: scout): added (answer questions only)', 'Link limits: a -> b'] }), 'Then it puts back: Scout: added (answer questions only); Link limits: b.');
  const undoW = ['Helper (agent: helper), what it may do: answer questions only -> answer questions and look things up (read-only tools)'];
  const t = setup(linkRoutes([CH({ undoWords: undoW })], { 'POST /api/net/share-changes/undo': { status: 403, body: { error: 'Undoing this gives back more than a card allows: enter your password (and two-factor code).', stepUp: true } } }));
  await openLink(t);
  await press(t.host, 'Undo');
  const row = all(t.host, '.nl-change')[0];
  assert.ok(row.querySelector('.su-check').textContent.includes('First, your Maestro checks it is you. Then Helper may again answer questions and look things up.'));
  await press(row, 'Cancel');
  assert.strictEqual(row.querySelector('.su-check'), null, 'Cancel closes the check');
  assert.ok(!btnByText(row, 'Cancel'));
  // after an undo: the undone change is greyed with "Undone by you"; the server's words sit on that row
  const done = CH({ canUndo: false });
  const back = CH({ id: '0a1b2c3d4e60', at: NOW - 60000, by: 'owner', byDisplay: '', action: 'undo', undoes: '0a1b2c3d4e5f', words: ['Put back: x'], canUndo: false });
  const t2 = setup(linkRoutes([done, back]), {});
  t2.env.focusChange = '0a1b2c3d4e5f';
  await N.mount(t2.host, t2.env); await flush();
  const r0 = all(t2.host, '.nl-change').find((r) => r.getAttribute('data-change') === '0a1b2c3d4e5f');
  assert.ok(r0.classList.contains('nl-change-undone') && r0.textContent.includes('Undone by you'));
});

test('undo success: "Undone." is shown on the row that was pressed', async () => {
  let n = 0;
  const t = setup(linkRoutes([CH()], { 'POST /api/net/share-changes/undo': () => { n++; return { status: 200, body: { ok: true, text: 'Undone.' } }; } }));
  await openLink(t);
  await press(t.host, 'Undo');
  assert.strictEqual(n, 1);
  const row = all(t.host, '.nl-change').find((r) => r.getAttribute('data-change') === '0a1b2c3d4e5f');
  assert.ok(row && row.textContent.includes('Undone.'));
});

test('undo in flight: Cancel cannot close the check until the answer is back (review r3)', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const t = setup(linkRoutes([CH({ undoWords: ['The link is active again.'] })]));
  const f0 = t.env.fetch;
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  t.env.fetch = async (u, o) => {
    if (String(u) === '/api/net/share-changes/undo') {
      calls++;
      if (calls === 1) return json(403, { error: 'Enter your password.', stepUp: true });
      await gate;
      return json(409, { error: 'It changed since, so it was not undone.' });
    }
    return f0(u, o);
  };
  await openLink(t);
  await press(t.host, 'Undo');
  const row = all(t.host, '.nl-change')[0];
  assert.ok(btnByText(row, 'Cancel'), 'the check is open with Cancel');
  const pending = btnByText(row, 'Undo').click();
  await flush();
  assert.strictEqual(btnByText(row, 'Cancel').disabled, true, 'Cancel is off while the undo is on its way');
  release(); await pending; await flush();
  assert.strictEqual(btnByText(row, 'Cancel').disabled, false, 'back on once the answer came and the check stays');
  assert.ok(row.textContent.includes('It changed since, so it was not undone.'));
});

test('the marked row is found in a browser-like collection (an HTMLCollection has no find)', async () => {
  const t = setup(linkRoutes([CH()]));
  // the fake list's children become an array-like with no .find, as in a browser
  t.env.focusChange = '0a1b2c3d4e5f';
  const doc = t.doc;
  const make = doc.createElement;
  doc.createElement = (tag) => {
    const e = make(tag);
    if (String(tag).toLowerCase() === 'ul') {
      const real = e.children;
      Object.defineProperty(e, 'children', { get() { const a = { length: real.length }; real.forEach((x, i) => { a[i] = x; }); return a; }, set(v) { /* the El keeps its own */ } });
      e.appendChild = (c) => { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = e; real.push(c); return c; };
      e.walk = function* () { for (const c of real) { yield c; yield* c.walk(); } };
    }
    return e;
  };
  await N.mount(t.host, t.env); await flush();
  const rows = t.host.querySelectorAll('.nl-change');
  assert.ok(rows.length === 1 && rows[0].classList.contains('nl-change-focus'), 'marked without Array methods on the collection');
});

test('a new step brings its heading into view (nearest); the first paint and a repaint of the same step do not scroll', async () => {
  const t = setup({ ...listRoute, 'POST /api/net/pair/open': OPEN, 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'open', role: 'listener', expiresAt: NOW + 9 * 60000 } } });
  const scrolled = [];
  const make = t.doc.createElement;
  t.doc.createElement = (tag) => { const e = make(tag); e.scrollIntoView = (o) => { scrolled.push([e.textContent, o && o.block]); }; return e; };
  await t.mount();
  assert.deepStrictEqual(scrolled, [], 'opening Settings never jumps to the Links section');
  await press(t.host, 'Add a link');
  assert.deepStrictEqual(scrolled, [['What do you want to link?', 'nearest']]);
  await press(t.host, 'Another Maestro');
  await press(t.host, 'This Maestro waits for the other side');
  await press(t.host, 'Show the code');
  const n = scrolled.length;
  assert.ok(n >= 3);
  await t.timers.tick();
  await t.timers.tick();
  assert.strictEqual(scrolled.length, n, 'polling repaints the same step without scrolling');
});

test('a reload of the same link (Pause, its Loading paint between) does not scroll; the account check of a pairing brings Confirm into view', async () => {
  let state = 'active';
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } },
    'GET /api/net/links/ln-1': () => detail({ state }),
    'POST /api/net/links/ln-1/pause': () => { state = 'paused'; return { status: 200, body: { ok: true } }; },
  });
  const scrolled = [];
  const make = t.doc.createElement;
  t.doc.createElement = (tag) => { const e = make(tag); e.scrollIntoView = (o) => { scrolled.push([e.tagName || tag, e.textContent, o && o.block]); }; return e; };
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  const n = scrolled.length;
  await press(t.host, 'Pause');
  assert.ok(t.calls.some((c) => c.url === '/api/net/links/ln-1/pause'));
  assert.strictEqual(scrolled.length, n, 'the same link screen again: no scroll');
});

test('pairing: They match puts the cursor in the password box and brings Confirm to the middle of the screen', async () => {
  const t = setup({ ...listRoute, 'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'compare', role: 'dialer', fingerprint: 'k7qx 92md 4hzt 0abc 11pq rstv wx2y' } }, 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'compare', role: 'dialer', fingerprint: 'k7qx 92md 4hzt 0abc 11pq rstv wx2y' } } });
  const scrolled = [];
  const make = t.doc.createElement;
  t.doc.createElement = (tag) => { const e = make(tag); e.scrollIntoView = (o) => { scrolled.push([e.textContent, o && o.block]); }; return e; };
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'I have an invite from the other side');
  all(t.host, 'input')[0].value = 'mmnet://x/AB';
  await press(t.host, 'Connect');
  await t.timers.tick();
  scrolled.length = 0;
  await press(t.host, 'They match');
  assert.deepStrictEqual(scrolled[scrolled.length - 1], ['Confirm', 'center']);
});

// ---- S3: ended-by-peer and the stale hint ------------------------------------------------------------------------------
test('ended-by-peer: the words and the explanation, with the peer named or unnamed', () => {
  assert.strictEqual(N.stateWords('ended-by-peer'), 'Ended by the other side');
  assert.strictEqual(N.stateExplain('ended-by-peer', false, 'Office Maestro'), 'Office Maestro removed this link on their Maestro, so nothing can pass over it any more. Your share and the link\'s records are still here until you remove it.');
  assert.ok(N.stateExplain('ended-by-peer', false, '').startsWith('The other side removed this link'));
  assert.ok(N.stateExplain('ended-by-peer', false, undefined).startsWith('The other side removed this link'));
});

test('staleHint: the hint for an active, disconnected link not reached for over a day', () => {
  const l = (over) => ({ state: 'active', connected: false, ...over });
  assert.strictEqual(N.staleHint(l({ lastConnected: NOW - 25 * 3600000 }), NOW), N.STALE_TEXT);
  assert.strictEqual(N.STALE_TEXT, 'If the other side removed this link, you can remove it here too.');
  assert.strictEqual(N.staleHint(l({ lastConnected: NOW - 23 * 3600000 }), NOW), '');
  assert.strictEqual(N.staleHint(l({ connected: true, lastConnected: NOW - 25 * 3600000 }), NOW), '');
  assert.strictEqual(N.staleHint(l({ connected: null, lastConnected: NOW - 25 * 3600000 }), NOW), '');
  assert.strictEqual(N.staleHint({ state: 'paused', connected: false, lastConnected: NOW - 25 * 3600000 }, NOW), '');
  assert.strictEqual(N.staleHint({ state: 'ended-by-peer', connected: false, lastConnected: NOW - 25 * 3600000 }, NOW), '');
  // no recorded connected moment: no hint, however old the link
  assert.strictEqual(N.staleHint(l({ created: NOW - 2 * 86400000 }), NOW), '');
  assert.strictEqual(N.staleHint(l({ created: NOW - 3600000 }), NOW), '');
});

test('mount: the list says what ended the link and marks the stale ones', async () => {
  const links = [
    link({ id: 'e', name: 'Office Maestro', state: 'ended-by-peer', connected: false, peerName: 'Office Maestro' }),
    link({ id: 's', name: 'Cabin', state: 'active', connected: false, lastConnected: NOW - 2 * 86400000 }),
    link({ id: 'f', name: 'Fresh', state: 'active', connected: false, lastConnected: NOW - 600000 }),
  ];
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links } } });
  await t.mount();
  const rows = all(t.host, '.nl-row');
  assert.strictEqual(rows.length, 3);
  assert.ok(rows[0].textContent.includes('Ended by the other side'), rows[0].textContent);
  assert.ok(!rows[0].textContent.includes('right now'), 'an ended row never says Not connected right now');
  assert.ok(rows[1].textContent.includes(N.STALE_TEXT), rows[1].textContent);
  assert.ok(!rows[2].textContent.includes(N.STALE_TEXT), rows[2].textContent);
});

test('link view: an ended-by-peer link says at once what happened, with only Remove link left', async () => {
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'ended-by-peer', connected: false, name: 'Office Maestro', peerName: 'Office Maestro' })] } },
    'GET /api/net/links/ln-1': detail({ state: 'ended-by-peer', connected: false, name: 'Office Maestro', peerName: 'Office Maestro' }),
    'POST /api/net/links/ln-1/remove': { status: 200, body: { ok: true, removed: true } },
  });
  await t.mount();
  await all(t.host, '.nl-row')[0].click(); await flush();
  const expl = all(t.host, '.nl-expl')[0];
  assert.strictEqual(expl.hidden, false, 'the explanation is open at once');
  assert.ok(expl.textContent.includes('removed this link on their Maestro'), expl.textContent);
  assert.ok(btnByText(t.host, 'Remove link'));
  for (const b of ['Pause', 'Resume', 'Resume…', 'Remove', 'Ask Maestro to share an agent']) assert.ok(!btnByText(t.host, b), 'no ' + b);
  assert.ok(!t.host.textContent.includes('Ask Maestro to change which agents are shared'), 'no sharing changes for an ended link');
  assert.ok(!t.host.textContent.includes('right now') && !t.host.textContent.includes('Last connected'), 'an ended link never says when it may connect');
  assert.ok(t.host.textContent.includes('What was shared') && !t.host.textContent.includes('What is shared'));
  await press(t.host, 'Remove link');
  const box = all(t.host, '.nl-confirm')[0];
  assert.strictEqual(box.hidden, false);
  assert.ok(btnByText(t.host, 'Keep it') && btnByText(t.host, 'Remove this link'));
  assert.strictEqual(all(t.host, '.nl-remove-text')[0].textContent, N.REMOVE_ENDED_TEXT);
  assert.ok(!N.REMOVE_ENDED_TEXT.includes('at once'));
});

// ---- S4: an open list or link screen re-reads itself every REFRESH_MS ------------------------------------------------------
const counts = (n) => ({ counts: { day: { total: n, completed: n, failed: 0, refused: 0 }, week: { total: n, completed: n, failed: 0, refused: 0 } } });
const linkGets = (t) => t.calls.filter((c) => c.method === 'GET' && c.url === '/api/net/links/ln-1').length;

test('refresh: the list shows a changed state without reopening, and re-arms its timer at REFRESH_MS', async () => {
  let l = link({ connected: false });
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links: [l] } }) });
  await t.mount(); await flush();
  assert.ok(!all(t.host, '.nl-row')[0].textContent.includes('Connected'));
  assert.strictEqual(t.timers.pending()[0].ms, N.REFRESH_MS);
  l = link({ connected: true, connectedSince: NOW - 60000 });
  await t.timers.tick();
  assert.ok(all(t.host, '.nl-row')[0].textContent.includes('Connected'), all(t.host, '.nl-row')[0].textContent);
  assert.strictEqual(t.timers.pending().length, 1);
  assert.strictEqual(t.timers.pending()[0].ms, N.REFRESH_MS);
});

test('refresh: a link screen shows changed counts without reopening; unchanged data does not redraw', async () => {
  let n = 0;
  const t = setup(linkRoutes([], { 'GET /api/net/links/ln-1': () => detail({}, counts(n)) }));
  await openLink(t);
  assert.ok(t.host.textContent.includes('In the last day: 0 requests, 0 failed, 0 refused'));
  const title = all(t.host, 'h5')[0];
  await t.timers.tick();
  assert.strictEqual(all(t.host, 'h5')[0], title, 'same data: the same node, no redraw');
  assert.strictEqual(t.timers.pending()[0].ms, N.REFRESH_MS);
  n = 3;
  await t.timers.tick();
  assert.ok(t.host.textContent.includes('In the last day: 3 requests, 0 failed, 0 refused'), t.host.textContent);
  assert.notStrictEqual(all(t.host, 'h5')[0], title);
});

test('refresh: no fetch and no redraw while the remove confirm box is open', async () => {
  let n = 0;
  const t = setup(linkRoutes([], { 'GET /api/net/links/ln-1': () => detail({}, counts(n)) }));
  await openLink(t);
  await press(t.host, 'Remove');
  const box = all(t.host, '.nl-confirm')[0];
  assert.strictEqual(box.hidden, false);
  n = 5;
  const before = linkGets(t);
  await t.timers.tick();
  assert.strictEqual(linkGets(t), before, 'no GET while the box is open');
  assert.strictEqual(all(t.host, '.nl-confirm')[0], box);
  assert.strictEqual(box.hidden, false);
  assert.ok(t.host.textContent.includes('In the last day: 0 requests'));
  assert.strictEqual(t.timers.pending().length, 1, 'it keeps waiting');
});

test('refresh: no redraw while the resume check of a flagged link is open or has typed text', async () => {
  let n = 0;
  const t = setup(linkRoutes([], { 'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state: 'flagged' })] } }, 'GET /api/net/links/ln-1': () => detail({ state: 'flagged' }, counts(n)) }));
  await openLink(t);
  await press(t.host, 'Resume…');
  const input = all(t.host, 'input')[0];
  input.value = 'typed-pw';
  n = 7;
  const before = linkGets(t);
  await t.timers.tick();
  assert.strictEqual(linkGets(t), before);
  assert.strictEqual(all(t.host, 'input')[0], input, 'same node');
  assert.strictEqual(input.value, 'typed-pw');
  assert.ok(!t.host.textContent.includes('In the last day: 7 requests'));
});

test('refresh: the focused button and the scroll position of an ancestor are kept across a redraw', async () => {
  let n = 0;
  const t = setup(linkRoutes([], { 'GET /api/net/links/ln-1': () => detail({}, counts(n)) }));
  const wrap = t.doc.createElement('div'); t.doc.body.appendChild(wrap); wrap.appendChild(t.host);
  wrap.scrollTop = 120;
  await openLink(t);
  const oldBack = btnByText(t.host, 'Back to links');
  oldBack.focus();
  n = 4;
  await t.timers.tick();
  const back = btnByText(t.host, 'Back to links');
  assert.ok(t.host.textContent.includes('In the last day: 4 requests'), 'it did redraw');
  assert.notStrictEqual(back, oldBack);
  assert.strictEqual(t.doc.activeElement, back);
  assert.strictEqual(t.doc.activeElement.tagName, 'BUTTON');
  assert.ok(t.host.contains(t.doc.activeElement), 'the new tree');
  assert.strictEqual(wrap.scrollTop, 120);
});

test('refresh: a state explanation the owner opened on the list stays open across a redraw', async () => {
  let l = link({ connected: false });
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links: [l] } }) });
  await t.mount(); await flush();
  await all(t.host, '.nl-state')[0].click();
  assert.strictEqual(all(t.host, '.nl-expl')[0].hidden, false);
  l = link({ connected: true, connectedSince: NOW - 60000 });
  await t.timers.tick();
  assert.ok(all(t.host, '.nl-row')[0].textContent.includes('Connected'), 'redrawn');
  assert.strictEqual(all(t.host, '.nl-expl')[0].hidden, false);
  assert.strictEqual(all(t.host, '.nl-state')[0].getAttribute('aria-expanded'), 'true');
});

test('refresh: the timer stops when the screen is gone (host no longer connected)', async () => {
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } } });
  await t.mount(); await flush();
  assert.strictEqual(t.host.isConnected, true);
  assert.strictEqual(t.timers.pending().length, 1);
  t.doc.body.removeChild(t.host);
  assert.strictEqual(t.host.isConnected, false);
  const before = t.calls.length;
  await t.timers.tick();
  assert.strictEqual(t.calls.length, before, 'no GET');
  assert.strictEqual(t.timers.pending().length, 0, 'no timer left');
});

test('refresh: removed links: the list says the clean-up is kept once, at the top, with no row for a link the answer leaves out; a link screen answering 404 goes back to the list', async () => {
  let body = { ok: true, links: [link({ id: 'a', name: 'Alpha' }), link({ id: 'b', name: 'Beta' })] };
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body }) });
  await t.mount(); await flush();
  assert.strictEqual(all(t.host, '.nl-row').length, 2);
  body = { ok: true, links: [link({ id: 'a', name: 'Alpha' })], cleanupPending: true };
  await t.timers.tick();
  assert.strictEqual(all(t.host, '.nl-row').length, 1);
  assert.ok(!t.host.textContent.includes('Beta'));
  assert.strictEqual(all(t.host, '.nl-cleanup').length, 1);
  assert.strictEqual(all(t.host, '.nl-cleanup')[0].textContent, N.REMOVED_RETRY);
  assert.ok(t.host.querySelector('.nl-root').children[2] === all(t.host, '.nl-cleanup')[0], 'at the top: after the links switch row and the (empty) name slot');
  assert.strictEqual(t.host.textContent.split(N.REMOVED_RETRY).length - 1, 1, 'once');
  let gone = false;
  const t3 = setup(linkRoutes([], { 'GET /api/net/links/ln-1': () => (gone ? { status: 404, body: { error: 'not_found' } } : detail()) }));
  await openLink(t3);
  assert.ok(t3.host.textContent.includes('Recent requests'));
  gone = true;
  await t3.timers.tick(); await flush();
  assert.ok(!t3.host.textContent.includes('Recent requests'), 'the link screen is gone');
  assert.ok(all(t3.host, '.nl-row').length === 1 && btnByText(t3.host, 'Add a link'), 'back on the list without a click');
});

test('ended-by-peer: the sentence names the peer only when it is a real, different name', async () => {
  for (const peerName of ['Test Maestro', '', 'Another Maestro']) {
    const lk = { name: 'Test Maestro', peerName };
    assert.ok(N.stateExplain('ended-by-peer', false, N.endedPeer(lk)).startsWith('The other side removed this link'), 'peerName ' + JSON.stringify(peerName));
  }
  assert.ok(N.stateExplain('ended-by-peer', false, N.endedPeer({ name: 'Office link', peerName: 'Studio Maestro' })).startsWith('Studio Maestro removed this link'));
  const same = { state: 'ended-by-peer', connected: false, name: 'Test Maestro', peerName: 'Test Maestro' };
  const t = setup({
    'GET /api/net/links': { status: 200, body: { ok: true, links: [link(same)] } },
    'GET /api/net/links/ln-1': detail(same),
  });
  await openLink(t);
  assert.strictEqual(all(t.host, '.nl-expl')[0].textContent, 'The other side removed this link on their Maestro, so nothing can pass over it any more. Your share and the link\'s records are still here until you remove it.');
});

// ---- S4 review round 1 ----
test('refresh: the pairing offer is read again with the list; a stale offer cancels nothing and the list is read again', async () => {
  let pair = { ok: true, state: 'open', role: 'listener', windowId: 'w1', expiresAt: NOW + 60000 };
  const t = setup({ ...listRoute, 'GET /api/net/pair': () => ({ status: 200, body: pair }), 'POST /api/net/pair/cancel': { status: 200, body: { ok: true } } });
  await t.mount();
  assert.strictEqual(all(t.host, '.nl-ongoing').length, 1);
  pair = { ok: true, state: 'idle' };
  await t.timers.tick();
  assert.strictEqual(all(t.host, '.nl-ongoing').length, 0, 'a finished pairing loses its offer');
  pair = { ok: true, state: 'open', role: 'listener', windowId: 'w2', expiresAt: NOW + 90000 };
  await t.timers.tick();
  assert.strictEqual(all(t.host, '.nl-ongoing').length, 1, 'one offer, for the pairing as it is now');
  // the offer shows w2; a newer pairing w3 starts elsewhere before Cancel is pressed
  pair = { ok: true, state: 'open', role: 'listener', windowId: 'w3', expiresAt: NOW + 120000 };
  await press(t.host, 'Cancel it'); await flush();
  assert.ok(!t.calls.some((c) => c.method === 'POST' && c.url === '/api/net/pair/cancel'), 'nothing cancelled');
  // pressed on the offer that is current: it cancels
  await press(t.host, 'Cancel it'); await flush();
  assert.ok(t.calls.some((c) => c.method === 'POST' && c.url === '/api/net/pair/cancel'));
});

test('refresh: links switched off meanwhile (404) shows the off state; refused (403) shows the refusal; neither re-arms the timer', async () => {
  let st = 200;
  const t = setup({ 'GET /api/net/links': () => (st === 200 ? { status: 200, body: { ok: true, links: [link()] } } : st === 404 ? { status: 404, body: { error: 'off' } } : { status: 403, body: { error: 'Only an admin can see links.' } }) });
  await t.mount();
  st = 404;
  await t.timers.tick();
  assert.ok(t.host.textContent.includes(N.OFF_TEXT.slice(0, 30)), t.host.textContent);
  assert.strictEqual(all(t.host, '.nl-row').length, 0);
  assert.strictEqual(t.timers.pending().length, 0);
  st = 200;
  const t2 = setup({ 'GET /api/net/links': () => (st === 200 ? { status: 200, body: { ok: true, links: [link()] } } : { status: 403, body: { error: 'Only an admin can see links.' } }) });
  await t2.mount();
  st = 403;
  await t2.timers.tick();
  assert.ok(t2.host.textContent.includes('Only an admin can see links.'));
  assert.strictEqual(all(t2.host, '.nl-row').length, 0);
  assert.strictEqual(t2.timers.pending().length, 0);
});

test('refresh: words that change with time alone are redrawn though the data is the same (the over-a-day hint appears)', async () => {
  let clock = NOW;
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ connected: false, lastConnected: NOW - 23 * 3600000 })] } } }, { now: () => clock });
  await t.mount();
  assert.ok(!t.host.textContent.includes(N.STALE_TEXT));
  clock = NOW + 2 * 3600000;
  await t.timers.tick();
  assert.ok(t.host.textContent.includes(N.STALE_TEXT));
});

test('refresh: an opened explanation stays with its link when the list order changes', async () => {
  let links = [link({ id: 'a', name: 'A link' }), link({ id: 'b', name: 'B link' })];
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links } }) });
  await t.mount();
  const rowB = all(t.host, '.nl-row').find((r) => r.getAttribute('data-id') === 'b');
  await rowB.querySelector('.nl-state').click(); await flush();
  links = [link({ id: 'c', name: 'C link' }), ...links];
  await t.timers.tick();
  const open = all(t.host, '.nl-row').map((r) => [r.getAttribute('data-id'), r.querySelector('.nl-expl').hidden === false]);
  assert.deepStrictEqual(open, [['c', false], ['a', false], ['b', true]]);
});

test('invite screen: one row per inviteList entry with a label and its own Copy; invites[] fallback; no_address and loopback_invite words', () => {
  const src = read('lib/ui-net-links.js');
  for (const l of ['Same home network', 'Over Tailscale', 'Other address']) assert.ok(src.includes(l), l);
  assert.ok(/w\.inviteList/.test(src) && /w\.invites/.test(src), 'inviteList read, invites[] as the fallback');
  assert.ok(/for \(const row of rows\) nodes\.push\(copyBlock\(/.test(src), 'each row has its own copy block (Copy button)');
  assert.ok(src.includes("code === 'no_address'") && src.includes('could not find an address another computer can reach'));
  assert.ok(src.includes("code === 'loopback_invite'"));
});

// ---- live: refresh survives a throw; the links_changed hook ---------------------------------------------------------------
test('live: a draw that throws once does not end the refresh loop', async () => {
  let l = link({ connected: false });
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links: [l] } }) });
  await t.mount(); await flush();
  const real = t.doc.createElement.bind(t.doc);
  let boom = true;
  t.doc.createElement = (tag) => { if (boom && tag === 'div') { boom = false; throw new Error('draw broke'); } return real(tag); };
  l = link({ connected: true, connectedSince: NOW - 60000 });
  await t.timers.tick();
  assert.strictEqual(boom, false, 'the draw threw');
  assert.strictEqual(t.timers.pending().length, 1, 'the timer is armed again');
  await t.timers.tick();
  assert.ok(all(t.host, '.nl-row')[0].textContent.includes('Connected'), 'the next tick ran and drew');
});

const pairGets = (t) => t.calls.filter((c) => c.method === 'GET' && c.url === '/api/net/pair').length;
const listGets = (t) => t.calls.filter((c) => c.method === 'GET' && c.url === '/api/net/links').length;

test('live: onEvent linked while a pairing view shows: one /api/net/pair read, the Linked step names the peer', async () => {
  let pair = { ok: true, state: 'waiting-peer', role: 'dialer', fingerprint: 'AAAA' };
  const t = setup({ ...listRoute, 'POST /api/net/pair/redeem': { status: 200, body: { ok: true, state: 'exchanging' } }, 'GET /api/net/pair': () => ({ status: 200, body: pair }) });
  await t.mount();
  await press(t.host, 'Add a link'); await press(t.host, 'Another Maestro'); await press(t.host, 'I have an invite from the other side');
  all(t.host, 'input')[0].value = 'mmnet://x/AB'; await press(t.host, 'Connect');
  const before = pairGets(t);
  pair = { ok: true, state: 'linked', role: 'dialer' };
  assert.strictEqual(N.onEvent({ kind: 'linked', linkId: 'ln-1', peerName: 'Kitchen hub', role: 'dialer' }), true);
  await flush();
  assert.strictEqual(pairGets(t) - before, 1);
  assert.strictEqual(all(t.host, 'h5')[0].textContent, 'Linked with Kitchen hub');
  assert.ok(btnByText(t.host, 'Ask Maestro to share an agent') && btnByText(t.host, 'Back to links'));
});

test('live: onEvent linked on the list re-reads now and shows the notice with the name as text', async () => {
  let links = [];
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links } }), 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'idle' } } });
  await t.mount(); await flush();
  const before = listGets(t);
  links = [link()];
  assert.strictEqual(N.onEvent({ kind: 'linked', linkId: 'ln-1', peerName: '<b>x</b>\u0007', role: 'listener' }), true);
  await flush();
  assert.strictEqual(listGets(t) - before, 1, 'one immediate re-read');
  assert.ok(all(t.host, '.nl-row').length === 1);
  const n = all(t.host, '.nl-linked')[0];
  assert.ok(n && n.getAttribute('role') === 'status' && n.className.includes('nl-msg'));
  assert.strictEqual(n.textContent, 'Linked with <b>x</b> . Nothing is shared yet: choose what to share by asking Maestro to share an agent.'.replace('</b> .', '</b>.'));
  assert.strictEqual(all(t.host, 'b').length, 0, 'no element made from the name');
  await t.timers.tick();   // a later redraw keeps it
  assert.ok(all(t.host, '.nl-linked').length <= 1);
  assert.ok(t.host.textContent.includes('Linked with <b>x</b>'));
  await press(t.host, 'Add a link');
  assert.strictEqual(all(t.host, '.nl-linked').length, 0, 'leaving the list clears it');
});

test('live: changed/peer_shared keep the linked notice until the re-read shows something shared; removed clears it', async () => {
  let links = [];
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links } }), 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'idle' } } });
  await t.mount(); await flush();
  const before = listGets(t);
  links = [link()];
  assert.strictEqual(N.onEvent({ kind: 'linked', linkId: 'ln-1', peerName: 'Kitchen hub', role: 'listener' }), true);
  await flush();
  assert.strictEqual(listGets(t) - before, 1, 'one immediate re-read');
  assert.ok(all(t.host, '.nl-linked').length === 1 && t.host.textContent.includes('Nothing is shared yet'), 'the notice is shown');
  // a changed event (the connection opening) whose re-read still shows nothing shared: the notice stays
  N.onEvent({ kind: 'changed', linkId: 'ln-1' }); await flush();
  assert.ok(t.host.textContent.includes('Nothing is shared yet: choose what to share'), 'a changed with nothing shared keeps the notice');
  await t.timers.tick();
  assert.ok(t.host.textContent.includes('Nothing is shared yet: choose what to share'), 'a later redraw keeps the notice');
  // a changed whose re-read shows our side now shares something: the notice goes on the redraw
  links = [link({ share: { agents: [{ agent: 'a', level: 'answer' }] } })];
  N.onEvent({ kind: 'changed', linkId: 'ln-1' }); await flush();
  assert.ok(!t.host.textContent.includes('Nothing is shared yet: choose what to share'), 'a changed that shows a share removes the notice');
  // re-link with nothing shared again, then a peer_shared whose re-read shows the other side shares something
  links = [link()];
  N.onEvent({ kind: 'linked', linkId: 'ln-1', peerName: 'Kitchen hub', role: 'listener' }); await flush();
  assert.ok(t.host.textContent.includes('Nothing is shared yet: choose what to share'), 'the notice is shown again');
  links = [link({ theirs: [{ name: 'guide' }] })];
  N.onEvent({ kind: 'peer_shared', linkId: 'ln-1', peerName: 'Kitchen hub', added: ['guide'] }); await flush();
  assert.ok(!t.host.textContent.includes('Nothing is shared yet: choose what to share'), 'a peer_shared that shows theirs removes the notice');
  // a removed clears the notice at once
  links = [link()];
  N.onEvent({ kind: 'linked', linkId: 'ln-1', peerName: 'Kitchen hub', role: 'listener' }); await flush();
  assert.ok(t.host.textContent.includes('Nothing is shared yet: choose what to share'), 'shown again for removed');
  links = [];
  N.onEvent({ kind: 'removed', linkId: 'ln-1' }); await flush();
  assert.ok(!t.host.textContent.includes('Nothing is shared yet: choose what to share'), 'removed for the same link clears it');
});

test('live: unknown peer name reads "the other Maestro"; removed re-reads now', async () => {
  let links = [link()];
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links } }), 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'idle' } } });
  await t.mount(); await flush();
  let before = listGets(t);
  assert.strictEqual(N.onEvent({ kind: 'linked', linkId: 'ln-1', peerName: '' }), true); await flush();
  assert.ok(t.host.textContent.includes('Linked with the other Maestro.'));
  before = listGets(t);
  links = [];
  N.onEvent({ kind: 'removed', linkId: 'ln-1' }); await flush();
  assert.strictEqual(listGets(t) - before, 1);
  assert.ok(t.host.textContent.includes('No links yet.'));
  assert.strictEqual(N.cleanName('a'.repeat(200)).length, 80);
});

test('live: onEvent is false for a bad event or with nothing on screen', async () => {
  const key = require.resolve('../lib/ui-net-links.js');
  const saved = require.cache[key]; delete require.cache[key];
  const F = require('../lib/ui-net-links.js');   // a fresh module: no screens left over from the tests above
  require.cache[key] = saved;
  assert.strictEqual(F.onEvent({ kind: 'removed', linkId: 'a' }), false, 'nothing mounted');
  assert.strictEqual(F.onEvent(null), false);
  assert.strictEqual(F.onEvent({ kind: 'nope' }), false);
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [] } }, 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'idle' } } });
  await F.mount(t.host, t.env); await flush();
  t.doc.hidden = true;
  assert.strictEqual(F.onEvent({ kind: 'removed', linkId: 'a' }), false, 'hidden: not on screen');
  t.doc.hidden = false;
  t.doc.documentElement.removeChild(t.doc.body);   // Settings closed: its contents are gone
  assert.strictEqual(F.onEvent({ kind: 'removed', linkId: 'a' }), false);
});

// ---- peer_shared notice and the "Shared with you" section ------------------------------------------------------------------
test('peerSharedText: one, two, three names; removed only; outside text stays literal', () => {
  const W = ' with you: answer questions only. You can talk to it under Linked in your agent list.';
  assert.strictEqual(N.peerSharedText({ kind: 'peer_shared', peerName: 'Bo', added: ['A'], removed: [] }), 'Bo shared A' + W);
  assert.strictEqual(N.peerSharedText({ kind: 'peer_shared', peerName: 'Bo', added: ['A', 'B'] }), 'Bo shared A and B' + W);
  assert.strictEqual(N.peerSharedText({ kind: 'peer_shared', peerName: 'Bo', added: ['A', 'B', 'C'] }), 'Bo shared A, B and C' + W);
  assert.strictEqual(N.peerSharedText({ kind: 'peer_shared', peerName: 'Bo', added: [], removed: ['A', 'B'] }), 'Bo stopped sharing A and B with you.');
  assert.strictEqual(N.peerSharedText({ kind: 'peer_shared', peerName: '', added: ['<b>x</b>\u0007'] }), 'the other Maestro shared <b>x</b>' + W);
  assert.strictEqual(N.peerSharedText({ kind: 'peer_shared', peerName: 'Bo', added: [], removed: [] }), '');
  const many = Array.from({ length: 30 }, (_, i) => 'n' + i);
  assert.ok(!N.peerSharedText({ kind: 'peer_shared', peerName: 'Bo', added: many }).includes('n20'), 'capped at 20');
});

test('live: peer_shared on the list re-reads and shows the notice as text; it stays on redraw and clears on leaving', async () => {
  const t = setup({ 'GET /api/net/links': () => ({ status: 200, body: { ok: true, links: [link()] } }), 'GET /api/net/pair': { status: 200, body: { ok: true, state: 'idle' } } });
  await t.mount(); await flush();
  const before = listGets(t);
  assert.strictEqual(N.onEvent({ kind: 'peer_shared', linkId: 'ln-1', peerName: 'Bo', added: ['<b>x</b>'], removed: [] }), true);
  await flush();
  assert.strictEqual(listGets(t) - before, 1);
  const n = all(t.host, '.nl-peer-shared')[0];
  assert.ok(n && n.getAttribute('role') === 'status' && n.className.includes('nl-msg'));
  assert.strictEqual(n.textContent, 'Bo shared <b>x</b> with you: answer questions only. You can talk to it under Linked in your agent list.');
  assert.strictEqual(all(t.host, 'b').length, 0);
  await t.timers.tick();
  assert.ok(t.host.textContent.includes('Bo shared <b>x</b> with you'));
  await press(t.host, 'Add a link');
  assert.strictEqual(all(t.host, '.nl-peer-shared').length, 0);
});

test('live: peer_shared on that link\'s view shows the notice and keeps it on redraw', async () => {
  let theirs = [];
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } }, 'GET /api/net/links/ln-1': () => detail({}, { theirs }) });
  await t.mount(); await flush();
  await all(t.host, '.nl-row')[0].click(); await flush();
  assert.ok(t.host.textContent.includes('Nothing is shared with you yet.'));
  theirs = [{ name: '<i>Tester</i>', state: 'on' }];
  N.onEvent({ kind: 'peer_shared', linkId: 'ln-1', peerName: 'Bo', added: ['Tester'], removed: [] });
  await flush();
  assert.ok(t.host.textContent.includes('Bo shared Tester with you: answer questions only.'));
  assert.ok(t.host.textContent.includes('Shared with you'));
  assert.ok(t.host.textContent.includes('<i>Tester</i>: answer questions only'));
  assert.strictEqual(all(t.host, 'i').length, 0);
  await t.timers.tick();
  assert.ok(t.host.textContent.includes('Bo shared Tester with you'), 'kept on redraw');
});

test('link view: Shared with you lists theirs; empty says nothing is shared; linkKey sees theirs change', async () => {
  let theirs = [{ name: 'Cook', state: 'on' }, { name: 'Helper', state: 'on' }];
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [link()] } }, 'GET /api/net/links/ln-1': () => detail({}, { theirs }) });
  await t.mount(); await flush();
  await all(t.host, '.nl-row')[0].click(); await flush();
  assert.ok(all(t.host, 'h5').some((h) => h.textContent === 'Shared with you'));
  const li = all(t.host, '.nl-theirs li');
  assert.deepStrictEqual(li.map((x) => x.textContent), ['Cook: answer questions only', 'Helper: answer questions only']);
  theirs = [];
  await t.timers.tick();   // the 5 s re-read redraws because theirs changed
  assert.ok(t.host.textContent.includes('Nothing is shared with you yet.'));
  assert.strictEqual(all(t.host, '.nl-theirs li').length, 0);
});

test('linkKey source includes theirs', () => {
  assert.match(read('lib/ui-net-links.js'), /function linkKey\(j\)[\s\S]{0,300}j\.theirs/);
});

// ---- list row: both directions, one wording per fact ----------------------------------------------------------------------
async function rowOf(l) {
  const t = setup({ 'GET /api/net/links': { status: 200, body: { ok: true, links: [l] } } });
  await t.mount();
  return all(t.host, '.nl-row')[0];
}
const shareLines = (row) => all(row, '.nl-share').map((x) => x.textContent);

test('list row: theirs and ours show two lines, each in its own direction', async () => {
  const row = await rowOf(link({ theirs: [{ name: 'guide', state: 'idle' }], share: { agents: [{ agent: 'helper', display: 'Helper', level: 'answer' }] } }));
  assert.deepStrictEqual(shareLines(row), ['Shared with you: guide (answer questions only)', 'You share: Helper, answer questions only']);
});
test('list row: theirs only shows only the Shared with you line', async () => {
  const row = await rowOf(link({ theirs: [{ name: 'guide' }] }));
  assert.deepStrictEqual(shareLines(row), ['Shared with you: guide (answer questions only)']);
  assert.ok(!row.textContent.includes('Nothing shared yet'));
});
test('list row: ours only shows only the You share line', async () => {
  const row = await rowOf(link({ theirs: [], share: { agents: [{ agent: 'helper', display: 'Helper', level: 'look' }] } }));
  assert.deepStrictEqual(shareLines(row), ['You share: Helper, answer questions and look things up (read-only tools)']);
});
test('list row: neither shows Nothing shared yet, once', async () => {
  const row = await rowOf(link({ theirs: [] }));
  assert.deepStrictEqual(shareLines(row), ['Nothing shared yet']);
});
test('list row: theirs names are cleaned, literal, at most 5 then +N more', async () => {
  const row = await rowOf(link({ theirs: [{ name: '<b>x</b>' }, { name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }, { name: 'e' }, { name: 'f' }] }));
  assert.deepStrictEqual(shareLines(row), ['Shared with you: <b>x</b>, a, b, c, d, +2 more (answer questions only)']);
  assert.strictEqual(all(row, 'b').length, 0);
});
test('list row: the state chip and the trailing words never repeat Not connected', async () => {
  const row = await rowOf(link({ connected: false }));
  assert.ok(!/Not connected.*Not connected/.test(row.textContent), row.textContent);
  assert.ok(!row.textContent.includes('Not connected right now'));
  const row2 = await rowOf(link({ connected: false, lastConnected: NOW - 600000 }));
  assert.ok(row2.textContent.includes('Last connected 10 min ago'));
});

// ---- sharing models on a link: list, Stop sharing, the Share a model form, the review card and the account check ----------
const MODELS = [{ id: 'm-big', display: 'Big model', limits: { concurrent: 2, tokensPerDay: 1500000, rpm: 30 } }];
const LOCALS = [{ id: 'm-big', display: 'Big model' }, { id: 'm-small', display: 'Small model' }, { id: 'm-tiny', display: 'Tiny model' }];
const DEFAULTS = { concurrent: 1, tokensPerDay: 100000, rpm: 10 };
const modelRoutes = (over = {}, extra = {}, state = 'active') => ({
  'GET /api/net/links': { status: 200, body: { ok: true, links: [link({ state })] } },
  'GET /api/net/links/ln-1': detail({ state }, { models: MODELS, localModels: LOCALS, modelDefaults: DEFAULTS, ...over }),
  'GET /api/net/share-changes': { status: 200, body: { entries: [] } },
  ...extra,
});
const SM = '/api/net/links/ln-1/share-models';
const smCalls = (t) => t.calls.filter((c) => c.method === 'POST' && c.url === SM);
const tick = async (cb) => { cb.checked = true; await cb.click(); };

test('models: an active link lists each shared model with its limits and a Stop sharing button', async () => {
  const t = setup(modelRoutes());
  await openLink(t);
  const rows = all(t.host, '.nl-model');
  assert.strictEqual(rows.length, 1);
  assert.ok(rows[0].textContent.includes('Big model — 2 at a time, 1,500,000 tokens a day, 30 calls a minute'));
  assert.ok(btnByText(rows[0], 'Stop sharing'));
  assert.ok(btnByText(t.host, 'Share a model'));
  assert.ok(btnByText(t.host, 'Ask Maestro to share an agent'), 'the agent button stays');
});

test('models: the form says Models on this computer, notes the Claude plan or API key under a name, and a ChatGPT plan model under its name', async () => {
  const locals = [
    { id: 'claude-sdk/claude-opus-5-5', display: 'Opus 5.5', kind: 'subscription', available: true },
    { id: 'openai/gpt-6.2', display: 'gpt-6.2', kind: 'api', available: true },
    { id: 'local/m-1', display: 'm-1', kind: 'local', available: true },
    { id: 'codex-cli/gpt-6', display: 'gpt-6', kind: 'subscription', available: false, why: "can't be shared yet" },
  ];
  const t = setup(modelRoutes({ localModels: locals }));
  await openLink(t);
  await press(t.host, 'Share a model');
  const form = all(t.host, '.nl-models-form')[0];
  const text = form.textContent;
  assert.ok(text.includes('Models on this computer'));
  assert.ok(text.includes('Opus 5.5'));
  assert.strictEqual(all(form, '.nl-model-cost').map((n) => n.textContent).join('|'), 'Uses your Claude plan|Billed to your API key|Uses your ChatGPT plan');
  assert.ok(text.includes("gpt-6 (can't be shared yet)"));
  const boxes = all(form, 'input').filter((i) => i.getAttribute('type') === 'checkbox');
  assert.strictEqual(boxes.length, 4);
  assert.strictEqual(boxes.filter((b) => b.disabled).length, 1, 'the ChatGPT one is shown, never tickable');
});

test('models: Stop sharing posts the removal and redraws the link', async () => {
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': { status: 200, body: { ok: true, text: 'Stopped sharing Big model.' } } }));
  await openLink(t);
  const gets = linkGets(t);
  await press(all(t.host, '.nl-model')[0], 'Stop sharing');
  assert.deepStrictEqual(smCalls(t).map((c) => c.body), [{ models: { remove: ['m-big'] } }]);
  assert.ok(linkGets(t) > gets, 'redrawn');
  assert.ok(t.host.textContent.includes('Stopped sharing Big model.'));
});

test('models: after a confirmed share change the page keeps its place: the scroll comes back and the re-rendered models part is brought into view; no focus steals the scroll', async () => {
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': { status: 200, body: { ok: true, text: 'Stopped sharing Big model.' } } }));
  t.doc.body.scrollTop = 420;   // the Settings page (or the phone sheet) is scrolled down to this link
  const focusArgs = [];
  El.prototype.focus = function (o) { focusArgs.push(o); this.ownerDocument.activeElement = this; };
  const seenScrolls = [];
  const orig = El.prototype.scrollIntoView;
  El.prototype.scrollIntoView = function (o) { seenScrolls.push({ cls: this.className, o }); this.scrolled++; };
  try {
    await openLink(t);
    seenScrolls.length = 0; focusArgs.length = 0;
    await press(all(t.host, '.nl-model')[0], 'Stop sharing');
    assert.strictEqual(t.doc.body.scrollTop, 420, 'the page scroll is put back');
    const head = all(t.host, '.nl-models-h')[0];
    assert.ok(head && head.scrolled >= 1, 'the re-rendered models part was brought into view');
    assert.ok(seenScrolls.some((s) => /nl-models-h/.test(s.cls) && s.o && s.o.block === 'nearest'));
    assert.ok(focusArgs.every((o) => o && o.preventScroll === true), 'every focus() after the change passes preventScroll');
  } finally { El.prototype.scrollIntoView = orig; delete El.prototype.focus; El.prototype.focus = function () { this.ownerDocument.activeElement = this; }; }
});

test('models: each shared model row has an Edit limits button; the form is prefilled; Cancel closes it and posts nothing', async () => {
  const t = setup(modelRoutes());
  await openLink(t);
  const row = all(t.host, '.nl-model')[0];
  assert.ok(btnByText(row, 'Edit limits') && btnByText(row, 'Stop sharing'));
  await press(row, 'Edit limits');
  const form = all(t.host, '.nl-models-form')[0];
  assert.strictEqual(form.hidden, false);
  const nums = all(form, 'input').filter((i) => i.getAttribute('type') === 'number');
  assert.deepStrictEqual(nums.map((i) => i.value), ['2', '1500000', '30']);
  for (const w of ['At a time', 'Tokens a day', 'Calls a minute']) assert.ok(form.textContent.includes(w));
  assert.ok(btnByText(form, 'Save') && btnByText(form, 'Cancel'));
  await press(form, 'Cancel');
  assert.strictEqual(all(t.host, 'input').length, 0);
  assert.strictEqual(smCalls(t).length, 0);
});

test('models: Edit limits Save posts a limits-only body, then the review card (Save) confirms with expect', async () => {
  const seen = [];
  const card = { title: 'Change limits?', rows: [{ label: 'Model limits', value: 'Limits for m-big: 2 at a time -> 4 at a time' }], stepUp: false };
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': (b) => { seen.push(b); return b.expect ? { status: 200, body: { ok: true, text: 'Limits changed.' } } : { status: 200, body: { needsConfirm: true, card, expect: 'tok-2' } }; } }));
  await openLink(t);
  await press(all(t.host, '.nl-model')[0], 'Edit limits');
  const form = all(t.host, '.nl-models-form')[0];
  all(form, 'input').filter((i) => i.getAttribute('type') === 'number')[0].value = '4';
  await press(form, 'Save');
  assert.deepStrictEqual(seen[0], { models: { limits: { 'm-big': { concurrent: 4, tokensPerDay: 1500000, rpm: 30 } } } });
  const panel = all(t.host, '.nl-models-form')[0];
  assert.ok(panel.textContent.includes('Change limits?'));
  await press(panel, 'Save');
  assert.strictEqual(seen[1].expect, 'tok-2');
  assert.deepStrictEqual(seen[1].models, seen[0].models);
  assert.ok(t.host.textContent.includes('Limits changed.'));
});

test('models: Edit limits with bad numbers shows a plain message and posts nothing', async () => {
  const t = setup(modelRoutes());
  await openLink(t);
  await press(all(t.host, '.nl-model')[0], 'Edit limits');
  const bad = [['0', 0], ['9', 0], ['1.5', 0], ['', 0], ['999', 1], ['1000000000', 1], ['601', 2], ['-1', 2]];
  for (const [v, i] of bad) {
    const form = all(t.host, '.nl-models-form')[0];
    const nums = all(form, 'input').filter((x) => x.getAttribute('type') === 'number');
    nums.forEach((x, k) => { x.value = ['2', '1500000', '30'][k]; });
    nums[i].value = v;
    await press(form, 'Save');
    assert.ok(/must be a whole number from/.test(t.host.textContent), 'message for ' + v);
  }
  assert.strictEqual(smCalls(t).length, 0);
  assert.ok(btnByText(t.host, 'Save'), 'the form stays');
});

test('models: a paused link has no Edit limits button', async () => {
  const t = setup(modelRoutes({}, {}, 'paused'));
  await openLink(t);
  assert.ok(!btnByText(t.host, 'Edit limits'));
});

test('models: Share a model lists only the unshared local models, with the defaults filled in', async () => {
  const t = setup(modelRoutes());
  await openLink(t);
  await press(t.host, 'Share a model');
  const form = all(t.host, '.nl-models-form')[0];
  const boxes = all(form, 'input').filter((i) => i.getAttribute('type') === 'checkbox');
  assert.deepStrictEqual(boxes.map((b) => b.getAttribute('aria-label')), ['Small model', 'Tiny model']);
  const nums = all(form, 'input').filter((i) => i.getAttribute('type') === 'number');
  assert.strictEqual(nums.length, 6);
  assert.deepStrictEqual(nums.slice(0, 3).map((i) => i.value), ['1', '100000', '10']);
  for (const w of ['At a time', 'Tokens a day', 'Calls a minute']) assert.ok(form.textContent.includes(w));
  assert.ok(btnByText(form, 'Review') && btnByText(form, 'Cancel'));
  await press(form, 'Cancel');
  assert.strictEqual(all(t.host, 'input').length, 0);
});

test('models: each model is one label holding its checkbox and its name, on one line', async () => {
  const t = setup(modelRoutes());
  await openLink(t);
  await press(t.host, 'Share a model');
  const labels = all(all(t.host, '.nl-models-form')[0], '.nl-model-check');
  assert.strictEqual(labels.length, 2);
  for (const l of labels) {
    assert.strictEqual(l.children.length, 2);
    assert.strictEqual(l.children[0].getAttribute('type'), 'checkbox');
    assert.ok(['Small model', 'Tiny model'].includes(l.children[1].textContent));
  }
});

test('models: a model that is not available is shown with a disabled box and never sent', async () => {
  const t = setup(modelRoutes({ localModels: [{ id: 'm-small', display: 'Small model', available: false, why: 'gone' }, { id: 'm-tiny', display: 'Tiny model' }] },
    { 'POST /api/net/links/ln-1/share-models': { status: 200, body: { needsConfirm: true, card: card0, expect: 'a.b' } } }));
  await openLink(t);
  await press(t.host, 'Share a model');
  const form = all(t.host, '.nl-models-form')[0];
  const boxes = all(form, 'input').filter((i) => i.getAttribute('type') === 'checkbox');
  assert.deepStrictEqual(boxes.map((b) => b.disabled === true), [true, false]);
  assert.ok(form.textContent.includes('Small model (not available on this computer)'));
  assert.ok(!form.textContent.includes('Tiny model (not available'));
  boxes[0].checked = true; await boxes[0].click();   // even forced on, it is not sent
  await press(form, 'Review');
  assert.strictEqual(smCalls(t).length, 0);
  assert.ok(t.host.textContent.includes('Choose a model to share.'));
});

test('models: with a send pending, Share a model does not replace the open panel', async () => {
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': (b) => (b.expect ? { status: 200, body: { ok: true, text: 'Now sharing.' } } : { status: 200, body: { needsConfirm: true, card: card0, expect: 'a.b' } }) }));
  const gate = holdPost(t);
  const panel = await openReviewCard(t);
  gate.hold();
  const first = btnByText(panel, 'Share').click(); await flush();
  await btnByText(t.host, 'Share a model').click(); await flush();
  assert.ok(btnByText(panel, 'Share'), 'the review card is still open');
  assert.strictEqual(all(panel, 'input').filter((i) => i.getAttribute('type') === 'checkbox').length, 0, 'the form did not come back');
  gate.release(); await first; await flush();
});

test('detail: with no agent shared the screen says No agents shared yet.', async () => {
  const t = setup(modelRoutes({}, { 'GET /api/net/links/ln-1': detail({ state: 'active' }, { share: { agents: [] }, models: MODELS, localModels: LOCALS, modelDefaults: DEFAULTS }) }));
  await openLink(t);
  assert.ok(t.host.textContent.includes('No agents shared yet.'));
  assert.ok(!t.host.textContent.includes('Nothing shared yet.'));
});

test('models: nothing left to share says so', async () => {
  const t = setup(modelRoutes({ localModels: [{ id: 'm-big', display: 'Big model' }] }));
  await openLink(t);
  await press(t.host, 'Share a model');
  assert.ok(t.host.textContent.includes('No models on this computer to share.'));
  assert.ok(!btnByText(t.host, 'Review'));
});

test('models: Review shows the card; with stepUp the password field; Share resends with expect and the password; ok redraws', async () => {
  const seen = [];
  const card = { title: 'Share Small model with Kitchen hub?', rows: [{ label: 'Model', value: 'Small model' }, { label: 'At a time', value: '3' }], stepUp: true };
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': (b) => { seen.push(b); return b.expect ? { status: 200, body: { ok: true, text: 'Now sharing Small model.' } } : { status: 200, body: { needsConfirm: true, card, expect: 'tok-1' } }; } }));
  await openLink(t);
  await press(t.host, 'Share a model');
  const form = all(t.host, '.nl-models-form')[0];
  const boxes = all(form, 'input').filter((i) => i.getAttribute('type') === 'checkbox');
  await tick(boxes[0]);
  const nums = all(form, 'input').filter((i) => i.getAttribute('type') === 'number');
  nums[0].value = '3';
  await press(form, 'Review');
  assert.deepStrictEqual(seen[0], { models: { add: ['m-small'], limits: { 'm-small': { concurrent: 3, tokensPerDay: 100000, rpm: 10 } } } });
  const panel = all(t.host, '.nl-models-form')[0];
  assert.ok(panel.textContent.includes('Share Small model with Kitchen hub?'));
  assert.ok(panel.textContent.includes('Model: Small model') && panel.textContent.includes('At a time: 3'));
  const pw = all(panel, 'input').find((i) => i.type === 'password');
  assert.ok(pw, 'password field');
  pw.value = 'secret';
  const gets = linkGets(t);
  await press(panel, 'Share');
  assert.strictEqual(seen[1].expect, 'tok-1');
  assert.strictEqual(seen[1].password, 'secret');
  assert.deepStrictEqual(seen[1].models, seen[0].models);
  assert.strictEqual(pw.value, '', 'emptied after sending');
  assert.ok(linkGets(t) > gets);
  assert.ok(t.host.textContent.includes('Now sharing Small model.'));
});

test('models: 403 stepUp shows the server\'s sentence under the password', async () => {
  const card = { title: 'Share?', rows: [{ label: 'Model', value: 'Small model' }], stepUp: true };
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': (b) => (b.expect ? { status: 403, body: { error: 'That password is not right.', stepUp: true } } : { status: 200, body: { needsConfirm: true, card, expect: 'tok-1' } }) }));
  await openLink(t);
  await press(t.host, 'Share a model');
  await tick(all(t.host, '.nl-models-form')[0].querySelectorAll('input').find((i) => i.getAttribute('type') === 'checkbox'));
  await press(t.host, 'Review');
  await press(all(t.host, '.nl-models-form')[0], 'Share');
  assert.strictEqual(all(t.host, '.su-error')[0].textContent, 'That password is not right.');
  assert.ok(all(t.host, '.su-check').length === 1, 'the check stays open');
});

test('models: a 400 shows its sentence in the form', async () => {
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': { status: 400, body: { error: 'That model is not available.' } } }));
  await openLink(t);
  await press(t.host, 'Share a model');
  await tick(all(t.host, '.nl-models-form')[0].querySelectorAll('input').find((i) => i.getAttribute('type') === 'checkbox'));
  await press(t.host, 'Review');
  assert.ok(t.host.textContent.includes('That model is not available.'));
  assert.ok(btnByText(t.host, 'Review'), 'the form stays');
});

test('models: a paused link shows its models without any control; a link with none shows no Models part', async () => {
  const t = setup(modelRoutes({}, {}, 'paused'));
  await openLink(t);
  assert.ok(t.host.textContent.includes('Big model — 2 at a time, 1,500,000 tokens a day, 30 calls a minute'));
  assert.ok(!btnByText(t.host, 'Stop sharing') && !btnByText(t.host, 'Share a model'));
  const t2 = setup(modelRoutes({ models: [] }, {}, 'paused'));
  await openLink(t2);
  assert.ok(!t2.host.textContent.includes('Models'));
});

test('models: the use lines (today, last 7 days) with plan and API words; hidden with no calls or no modelUse; shown with nothing shared', async () => {
  const use = (o) => ({ calls: 0, inputTokens: 0, outputTokens: 0, planUsd: 0, moneyUsd: 0, ...o });
  const t = setup(modelRoutes({ modelUse: { today: use({ calls: 3, inputTokens: 1000, outputTokens: 234, planUsd: 0.456 }), week: use({ calls: 12, inputTokens: 20000, outputTokens: 5000, planUsd: 1.2, moneyUsd: 0.5 }) } }, {}, 'paused'));
  await openLink(t);
  const x = t.host.textContent;
  assert.ok(x.includes('Use by this link today: 3 calls, 1,234 tokens, about $0.46 of your Claude plan'), x);
  assert.ok(x.includes('Last 7 days: 12 calls, 25,000 tokens, about $1.20 of your Claude plan, $0.50 billed to your API keys'), x);
  assert.ok(!x.includes('Claude plan, $'.slice(0, 0) + 'today: 3 calls, 1,234 tokens, about $0.46 of your Claude plan, $'), 'no money part when 0');
  const t2 = setup(modelRoutes({ modelUse: { today: use({}), week: use({}) } }, {}, 'paused'));
  await openLink(t2);
  assert.ok(!t2.host.textContent.includes('Use by this link') && !t2.host.textContent.includes('Last 7 days'));
  const t3 = setup(modelRoutes({ models: [], modelUse: { today: use({}), week: use({ calls: 2, inputTokens: 5 }) } }, {}, 'paused'));
  await openLink(t3);
  assert.ok(t3.host.textContent.includes('Models') && t3.host.textContent.includes('Use by this link today: 0 calls, 0 tokens') && t3.host.textContent.includes('Last 7 days: 2 calls, 5 tokens'));
});

// a share-models POST held until `release()`: the first answer is given by `answer`
const holdPost = (t) => {
  const real = t.env.fetch; let release = () => {}; let holding = false;
  t.env.fetch = async (url, o) => { if (holding && o && o.method === 'POST' && String(url) === SM) await new Promise((r) => { release = r; }); return real(url, o); };
  return { hold: () => { holding = true; }, release: () => { holding = false; release(); } };
};
const openReviewCard = async (t) => {
  await openLink(t);
  await press(t.host, 'Share a model');
  await tick(all(t.host, '.nl-models-form')[0].querySelectorAll('input').find((i) => i.getAttribute('type') === 'checkbox'));
  await press(t.host, 'Review');
  return all(t.host, '.nl-models-form')[0];
};
const card0 = { title: 'Share?', rows: [{ label: 'Model', value: 'Small model' }], stepUp: false };

test('models: a stale answer (409) shows the server\'s sentence and redraws the link with no review card', async () => {
  const sentence = 'The share changed since you reviewed it. Review the change again.';
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': (b) => (b.expect ? { status: 409, body: { error: sentence, stale: true } } : { status: 200, body: { needsConfirm: true, card: card0, expect: 'a.b' } }) }));
  const panel = await openReviewCard(t);
  const gets = linkGets(t);
  await press(panel, 'Share');
  assert.ok(linkGets(t) > gets, 'redrawn');
  assert.ok(t.host.textContent.includes(sentence));
  assert.ok(all(t.host, '.nl-models-form')[0].hidden === true || all(t.host, '.nl-models-form')[0].children.length === 0, 'the review card is gone');
});

test('models: Share clicked twice while the first send is pending sends once; Cancel is disabled meanwhile', async () => {
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': (b) => (b.expect ? { status: 200, body: { ok: true, text: 'Now sharing.' } } : { status: 200, body: { needsConfirm: true, card: card0, expect: 'a.b' } }) }));
  const gate = holdPost(t);
  const panel = await openReviewCard(t);
  gate.hold();
  const share = btnByText(panel, 'Share');
  const first = share.click(); await flush();
  const second = share.click(); await flush();
  assert.strictEqual(btnByText(panel, 'Cancel').disabled, true, 'Cancel disabled while pending');
  assert.strictEqual(share.disabled, true);
  await btnByText(panel, 'Cancel').click();   // even if it were clicked, the panel stays
  assert.ok(btnByText(panel, 'Share'), 'the card is still there');
  gate.release(); await first; await second; await flush();
  assert.strictEqual(smCalls(t).filter((c) => c.body.expect).length, 1, 'one confirming POST');
});

test('models: after a 403 the review card\'s buttons work again', async () => {
  const t = setup(modelRoutes({}, { 'POST /api/net/links/ln-1/share-models': (b) => (b.expect ? { status: 403, body: { error: 'Only a signed-in admin can do this.' } } : { status: 200, body: { needsConfirm: true, card: card0, expect: 'a.b' } }) }));
  const panel = await openReviewCard(t);
  await press(panel, 'Share');
  assert.ok(t.host.textContent.includes('Only a signed-in admin can do this.'));
  assert.ok(all(panel, 'button').length >= 2 && all(panel, 'button').every((b) => b.disabled !== true), 'enabled again');
});
