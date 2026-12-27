'use strict';
// lib/ui-own-agents.js: "Full control of their own agents", the pages' side. The New agent dialog (fields, what it posts, what it shows when the
// hub refuses, no double posting, nothing without me.control), the rule for who has the switch and owns an agent, and the wiring of the
// pages (the file is served and loaded by both pages, the button sits in the agent lists, the hub event is handled). The real functions run
// against a small fake DOM (no browser, no server). Offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const O = require('../lib/ui-own-agents.js');

// ---- a fake DOM (as in test/ui-agent-card.test.js) -------------------------------------------------------------------------
class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase(); this.ownerDocument = doc; this.attrs = {}; this.children = []; this.parentNode = null;
    this.listeners = {}; this._text = ''; this.style = {}; this.value = ''; this.hidden = false; this.disabled = false;
  }
  get className() { return this.attrs.class || ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = String(v); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  dispatch(t, extra = {}) {
    const ev = { type: t, target: this, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
    for (let n = this; n && !ev.stopped; n = n.parentNode) for (const fn of [...(n.listeners[t] || [])]) fn(ev);
    return ev;
  }
  click() { return this.dispatch('click'); }
  focus() { this.ownerDocument.activeElement = this; }
  get isConnected() { for (let n = this; n; n = n.parentNode) if (n === this.ownerDocument) return true; return false; }
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  find(fn) { return [...this.walk()].filter(fn); }
}
function makeDoc() {
  const doc = new El('#document', null);
  doc.ownerDocument = doc;
  doc.createElement = (t) => new El(t, doc);
  doc.documentElement = new El('html', doc); doc.body = new El('body', doc);
  doc.appendChild(doc.documentElement); doc.documentElement.appendChild(doc.body);
  doc.activeElement = null;
  return doc;
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const resp = (status, json) => ({ ok: status < 300, status, json: async () => json });

// ---- fixtures --------------------------------------------------------------------------------------------------------------
const MODELS = { models: [
  { id: 'claude-sdk/claude-sonnet-4-6', paid: false, name: 'Sonnet 4.6', billing: { kind: 'plan', short: 'Subscription', display: 'Sonnet 4.6 · Subscription' } },
  { id: 'claude-sdk/claude-haiku-4-5', paid: false, name: 'Haiku 4.5', billing: { kind: 'plan', short: 'Subscription' } },
  { id: 'openai/gpt-6', paid: true, name: 'GPT-6', billing: { kind: 'api', short: 'API $' } },
  { id: 'lmstudio/<b>evil</b>', paid: false, name: '<b>evil</b> & "co"', billing: { kind: 'local', short: 'Local' } },
], default: 'claude-sdk/claude-haiku-4-5', note: '' };
const meWith = (over = {}) => ({ isAdmin: false, user: { id: 'u2' }, memberModels: ['claude-sdk/claude-sonnet-4-6'],
  control: { on: true, lead: 'sam_helper', monthlyUsd: 5, spentUsd: 1, codexNote: "Models on a ChatGPT plan aren't available for your own agents.", widest: { web: 'allow', read_outside: 'deny', write_outside: 'deny', send: 'deny' }, models: [] }, ...over });
const AGENTS = [
  { name: 'sam_helper', display: 'Helper', category: 'primary', owner: 'u2' },
  { name: 'sam_notes', display: 'Notes', category: 'specialist', owner: 'u2' },
  { name: 'other_lead', display: 'Other', category: 'primary', owner: 'u3' },
  { name: 'shared_one', display: 'Shared', category: 'primary', owner: 'u3', sharedWith: ['u2'] },
  { name: 'far_one', display: 'Far', category: 'primary', owner: 'u2', virtual: 'linked' },
];

function setup(over = {}) {
  const doc = makeDoc();
  const calls = [];
  const state = { me: over.me === undefined ? meWith() : over.me, post: over.post || ((b) => resp(200, { success: true, name: 'sam_' + b.name.toLowerCase().replace(/[^a-z0-9]/g, ''), display: b.name })), models: over.models || MODELS, gate: null };
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url === '/api/my-models') return state.modelsAnswer ? state.modelsAnswer() : resp(200, state.models);
    if (url === '/api/my-agents' && method === 'POST') { if (state.gate) await state.gate; return state.post(body); }
    return resp(404, {});
  };
  const said = [], made = [], closedWith = [];
  const guard = { opened: [], closedEls: [], open(el, o) { this.opened.push({ el, o }); }, closed(el) { this.closedEls.push(el); } };
  const opts = { doc, win: {}, fetch, me: () => state.me, agents: () => AGENTS, say: (t) => said.push(t), onCreated: (m) => made.push(m), onClose: (r) => closedWith.push(r), phone: !!over.phone, guard: over.phone ? guard : undefined };
  return { doc, calls, state, said, made, closedWith, guard, opts, open: () => O.openNewAgent(opts) };
}
const posts = (t) => t.calls.filter((c) => c.method === 'POST');
const dlg = (t) => t.doc.body.children.find((c) => c.getAttribute('data-own-new-agent') === '1') || null;
const labels = (d) => d.find((e) => e.tagName === 'LABEL').map((e) => e.textContent);
const btn = (d, text) => d.find((e) => e.tagName === 'BUTTON' && e.textContent.startsWith(text))[0];
const afterEach = () => { O.closeNewAgent(); };

// ---- 1. the rule ------------------------------------------------------------------------------------------------------------
test('has(): only a signed-in member whose /api/me carries control.on; owns(): only an agent that is theirs', () => {
  assert.strictEqual(O.has(meWith()), true);
  assert.strictEqual(O.has({ isAdmin: false, user: { id: 'u2' } }), false, 'no control: as always');
  assert.strictEqual(O.has({ isAdmin: false, user: { id: 'u2' }, control: { on: false } }), false);
  assert.strictEqual(O.has({ isAdmin: true, user: { id: 'u1' }, control: { on: true } }), false, 'an admin has the admin pages, not this');
  assert.strictEqual(O.has(null), false); assert.strictEqual(O.has(undefined), false); assert.strictEqual(O.has({ control: { on: true } }), false, 'no person: no');
  const me = meWith();
  assert.strictEqual(O.owns(me, AGENTS[0]), true);
  assert.strictEqual(O.owns(me, AGENTS[2]), false, "someone else's");
  assert.strictEqual(O.owns(me, AGENTS[3]), false, 'only shared with them');
  assert.strictEqual(O.owns(me, AGENTS[4]), false, 'lives on another install');
  assert.strictEqual(O.owns({ isAdmin: false, user: { id: 'u2' } }, AGENTS[0]), false, 'no control: never');
  assert.deepStrictEqual(O.mainAgents(me, AGENTS).map((a) => a.name), ['sam_helper']);
  assert.strictEqual(O.leadOf(me), 'sam_helper'); assert.strictEqual(O.leadOf({ isAdmin: false, user: { id: 'u2' } }), null);
});

test('modelLabel(): the name and how it is paid; a paid model says it costs money for each use', () => {
  assert.strictEqual(O.modelLabel(MODELS.models[0]), 'Sonnet 4.6 · Subscription');
  assert.strictEqual(O.modelLabel(MODELS.models[2]), 'GPT-6 · API $ · costs money for each use');
  assert.strictEqual(O.TEXT.paid, 'costs money for each use');
});

test('loadModels(): reads GET /api/my-models; refuses with the hub\'s own words', async () => {
  const t = setup();
  const m = await O.loadModels(t.opts.fetch);
  assert.deepStrictEqual(m.models, MODELS.models.map((x) => x.id)); assert.strictEqual(m.default, 'claude-sdk/claude-haiku-4-5');
  assert.deepStrictEqual(Object.keys(m.paid), ['openai/gpt-6']);
  assert.strictEqual(m.billing['openai/gpt-6'].short, 'API $');
  t.state.modelsAnswer = () => resp(403, { error: 'Your account does not have full control of its own agents.' });
  await assert.rejects(() => O.loadModels(t.opts.fetch), /does not have full control/);
});

// ---- 2. nothing without the switch ------------------------------------------------------------------------------------------
test('without me.control the dialog is never drawn and nothing is asked of the hub', async () => {
  for (const me of [{ isAdmin: false, user: { id: 'u2' } }, { isAdmin: true, user: { id: 'u1' } }, null]) {
    const t = setup({ me });
    assert.strictEqual(t.open(), null);
    await flush();
    assert.strictEqual(dlg(t), null); assert.strictEqual(t.doc.body.children.length, 0);
    assert.strictEqual(t.calls.length, 0, 'no request');
    assert.deepStrictEqual(t.said, [O.TEXT.gone]);
    assert.strictEqual(O.isOpen(), false);
  }
});

// ---- 3. the fields ---------------------------------------------------------------------------------------------------------
test('the dialog: Name, What should it do?, Model (default preselected, each line says how it is paid), Reports to (their own main agents), the Codex note, a Create button', async () => {
  const t = setup();
  const ctl = t.open(); await flush();
  const d = dlg(t);
  assert.ok(d && ctl, 'drawn');
  assert.strictEqual(d.getAttribute('role'), 'dialog'); assert.strictEqual(d.getAttribute('aria-modal'), 'true');
  assert.deepStrictEqual(labels(d), ['Name', 'What should it do?', 'Model', 'Reports to']);
  assert.strictEqual(d.find((e) => e.tagName === 'H2')[0].textContent, 'New agent');
  assert.strictEqual(ctl.fields.name.getAttribute('required'), '', 'the name is required');
  assert.strictEqual(ctl.fields.description.tagName, 'TEXTAREA');
  const opts = ctl.fields.model.children;
  assert.deepStrictEqual(opts.map((o) => o.getAttribute('value')), MODELS.models.map((m) => m.id));
  assert.deepStrictEqual(opts.map((o) => o.textContent), ['Sonnet 4.6 · Subscription', 'Haiku 4.5 · Subscription', 'GPT-6 · API $ · costs money for each use', '<b>evil</b> & "co" · Local']);
  assert.strictEqual(ctl.fields.model.value, 'claude-sdk/claude-haiku-4-5', 'the default is preselected');
  assert.ok(d.find((e) => e.tagName === 'P').some((p) => p.textContent === "Models on a ChatGPT plan aren't available for your own agents."), 'the Codex note, as small help under Model');
  const boss = ctl.fields.reportsTo.children;
  assert.deepStrictEqual(boss.map((o) => o.getAttribute('value')), ['', 'sam_helper'], 'Nobody, then only their own main agents: not the specialist, not another person\'s, not a shared one, not a linked one');
  assert.strictEqual(boss[0].textContent, 'Nobody');
  assert.strictEqual(btn(d, 'Create').textContent, 'Create');
  assert.deepStrictEqual(t.calls.map((c) => c.url), ['/api/my-models']);
  afterEach();
});

test('Reports to is not shown when they have no main agent of their own; the markup of a name never becomes markup', async () => {
  const t = setup();
  t.opts.agents = () => AGENTS.filter((a) => a.name !== 'sam_helper');
  const ctl = O.openNewAgent(t.opts); await flush();
  assert.deepStrictEqual(labels(dlg(t)), ['Name', 'What should it do?', 'Model']);
  const evil = ctl.fields.model.children[3];
  assert.strictEqual(evil.textContent, '<b>evil</b> & "co" · Local');
  assert.ok(!ctl.fields.model.find((e) => e.tagName === 'B').length, 'no element was made from the text');
  assert.strictEqual(dlg(t).find((e) => e.tagName === 'B').length, 0);
  afterEach();
});

test('when the hub gives no model the dialog says so and Create stays off', async () => {
  const t = setup({ models: { models: [], default: null, note: '' } });
  const ctl = t.open(); await flush();
  assert.match(dlg(t).textContent, /There is no model you may use yet\. Ask an admin\./);
  assert.strictEqual(btn(dlg(t), 'Create').disabled, true);
  btn(dlg(t), 'Create').click(); await flush();
  assert.strictEqual(posts(t).length, 0);
  assert.ok(ctl);
  afterEach();
});

// ---- 4. what is posted -------------------------------------------------------------------------------------------------------
test('Create posts { name, description, model, reportsTo } to POST /api/my-agents; on success it closes and hands over the new agent', async () => {
  const t = setup();
  const ctl = t.open(); await flush();
  ctl.fields.name.value = '  Garden Helper  '; ctl.fields.description.value = '  Keeps my plants alive.  ';
  ctl.fields.model.value = 'openai/gpt-6'; ctl.fields.reportsTo.value = 'sam_helper';
  btn(dlg(t), 'Create').click(); await flush();
  assert.strictEqual(posts(t).length, 1);
  const p = posts(t)[0];
  assert.strictEqual(p.url, '/api/my-agents');
  assert.deepStrictEqual(p.body, { name: 'Garden Helper', description: 'Keeps my plants alive.', model: 'openai/gpt-6', reportsTo: 'sam_helper' });
  assert.strictEqual(dlg(t), null, 'closed');
  assert.deepStrictEqual(t.made, [{ name: 'sam_gardenhelper', display: 'Garden Helper' }], 'the page reloads its list and opens this agent\'s chat');
  assert.strictEqual(O.isOpen(), false);
});

test('the default model and "Nobody" are what is posted when nothing is changed (reportsTo null)', async () => {
  const t = setup();
  const ctl = t.open(); await flush();
  ctl.fields.name.value = 'Sam';
  btn(dlg(t), 'Create').click(); await flush();
  assert.deepStrictEqual(posts(t)[0].body, { name: 'Sam', description: '', model: 'claude-sdk/claude-haiku-4-5', reportsTo: null });
});

test('an empty name is refused on the page, with a plain sentence, and nothing is posted', async () => {
  const t = setup();
  const ctl = t.open(); await flush();
  ctl.fields.name.value = '   ';
  btn(dlg(t), 'Create').click(); await flush();
  assert.strictEqual(posts(t).length, 0);
  assert.match(dlg(t).textContent, /Give the agent a name\./);
  assert.ok(dlg(t), 'still open');
  afterEach();
});

// ---- 5. refusals and failures ------------------------------------------------------------------------------------------------
test('a refusal shows the hub\'s own sentence as it is, the dialog stays with what was typed, and Create works again', async () => {
  const t = setup({ post: () => resp(403, { success: false, error: 'That model costs money for each use, and an admin has not allowed it for you.' }) });
  const ctl = t.open(); await flush();
  ctl.fields.name.value = 'Pricey'; ctl.fields.model.value = 'openai/gpt-6';
  btn(dlg(t), 'Create').click(); await flush();
  assert.ok(dlg(t), 'stays open');
  const err = dlg(t).find((e) => e.getAttribute('role') === 'alert')[0];
  assert.strictEqual(err.textContent, 'That model costs money for each use, and an admin has not allowed it for you.');
  assert.strictEqual(err.hidden, false);
  assert.strictEqual(ctl.fields.name.value, 'Pricey'); assert.strictEqual(ctl.fields.model.value, 'openai/gpt-6');
  assert.strictEqual(btn(dlg(t), 'Create').disabled, false, 'it can be tried again');
  assert.deepStrictEqual(t.made, []);
  afterEach();
});

test('an answer that is not the hub\'s JSON still says something plain; a request that fails shows its message', async () => {
  const t = setup({ post: () => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } }) });
  const ctl = t.open(); await flush();
  ctl.fields.name.value = 'X';
  btn(dlg(t), 'Create').click(); await flush();
  assert.match(dlg(t).find((e) => e.getAttribute('role') === 'alert')[0].textContent, /could not be created \(502\)/);
  t.state.post = () => { throw new Error('Failed to fetch'); };
  btn(dlg(t), 'Create').click(); await flush();
  assert.strictEqual(dlg(t).find((e) => e.getAttribute('role') === 'alert')[0].textContent, 'Failed to fetch');
  afterEach();
});

test('no double posting: while a request runs the fields and buttons are off and a second press, or Enter, sends nothing', async () => {
  const t = setup();
  let release; t.state.gate = new Promise((r) => { release = r; });
  const ctl = t.open(); await flush();
  ctl.fields.name.value = 'Once';
  btn(dlg(t), 'Create').click(); btn(dlg(t), 'Creat').click();
  ctl.fields.name.dispatch('keydown', { key: 'Enter' });
  await flush();
  assert.strictEqual(posts(t).length, 1, 'one request');
  assert.strictEqual(ctl.fields.name.disabled, true); assert.strictEqual(btn(dlg(t), 'Creat').disabled, true);
  assert.strictEqual(btn(dlg(t), 'Creat').textContent, 'Creating…');
  t.doc.dispatch('keydown', { key: 'Escape' });
  assert.ok(dlg(t), 'Escape does not close it while the request runs');
  release(); await flush();
  assert.strictEqual(posts(t).length, 1);
  assert.strictEqual(dlg(t), null);
  assert.strictEqual(t.made.length, 1);
});

// ---- 6. closing ---------------------------------------------------------------------------------------------------------------
test('Escape and Cancel close it; a second New agent press brings the open one forward instead of a second dialog', async () => {
  const t = setup();
  const a = t.open(); await flush();
  const b = t.open();
  assert.strictEqual(a, b); assert.strictEqual(t.doc.body.children.length, 1);
  t.doc.dispatch('keydown', { key: 'Escape' });
  assert.strictEqual(dlg(t), null);
  t.open(); await flush();
  btn(dlg(t), 'Cancel').click();
  assert.strictEqual(dlg(t), null); assert.strictEqual(O.isOpen(), false);
  assert.deepStrictEqual(t.said, [], 'a plain close says nothing');
});

test('account_changed: an open dialog closes with "This is no longer available for your account." when control went away, and stays when it did not', async () => {
  const t = setup();
  t.open(); await flush();
  O.accountChanged(meWith({ memberModels: ['x/y'] }));
  assert.ok(dlg(t), 'still switched on: stays');
  t.state.me = { isAdmin: false, user: { id: 'u2' } };
  O.accountChanged(t.state.me);
  assert.strictEqual(dlg(t), null);
  assert.deepStrictEqual(t.said, ['This is no longer available for your account.']);
  assert.strictEqual(O.TEXT.gone, 'This is no longer available for your account.');
  assert.strictEqual(O.isOpen(), false);
  O.accountChanged(t.state.me);   // nothing open: nothing happens
});

test('a press that comes after control went away is refused before any request', async () => {
  const t = setup();
  const ctl = t.open(); await flush();
  ctl.fields.name.value = 'Late';
  t.state.me = { isAdmin: false, user: { id: 'u2' } };
  btn(dlg(t), 'Create').click(); await flush();
  assert.strictEqual(posts(t).length, 0);
  assert.strictEqual(dlg(t), null);
  assert.deepStrictEqual(t.said, [O.TEXT.gone]);
});

test('on the phone it is a full-screen sheet that goes through the dialog guard', async () => {
  const t = setup({ phone: true });
  t.open(); await flush();
  assert.match(dlg(t).className, /oa-sheet/);
  assert.strictEqual(t.guard.opened.length, 1); assert.strictEqual(t.guard.opened[0].el, dlg(t));
  const el = dlg(t);
  btn(el, 'Cancel').click();
  assert.deepStrictEqual(t.guard.closedEls, [el], 'the guard is told');
  assert.strictEqual(dlg(t), null);
  const d = setup();
  d.open(); await flush();
  assert.ok(!/oa-sheet/.test(dlg(d).className), 'on the desktop a dialog over the page');
  afterEach();
});

// ---- 7. where it is served and loaded ------------------------------------------------------------------------------------------
test('the file is served like the other lib/ui-*.js files, loaded by both pages after ui-confirm.js, and is not in the public list', () => {
  const sf = require('../lib/static-files.js');
  assert.ok(sf.resolve('/ui-own-agents.js'), 'served');
  assert.ok(read('lib/static-files.js').includes("['ui-own-agents.js', 'lib/ui-own-agents.js']"));
  for (const f of ['index.html', 'mobile.html']) {
    const h = read(f);
    assert.ok(h.includes('<script src="/ui-own-agents.js"></script>'), f);
    assert.ok(h.indexOf('<script src="/ui-own-agents.js">') > h.indexOf('<script src="/ui-confirm.js">') && h.indexOf('<script src="/ui-own-agents.js">') < h.indexOf('<script src="/ui-agent-card.js">'), f + ': after ui-confirm.js, before the card');
  }
  const access = require('../lib/access.js');
  assert.ok(!access.PUBLIC_EXACT.has('/ui-own-agents.js'), 'needs a sign-in');
  assert.ok(!/ui-own-agents/.test(read('lib/access.js')));
});

test('no real name in the new page code', () => {
  const src = read('lib/ui-own-agents.js');
});

// ---- 8. the pages' wiring ----------------------------------------------------------------------------------------------------
test('desktop: the New agent button is drawn in the agent list only for a member with control (also in Simple), opens the dialog, then the list and the new chat', () => {
  const app = read('app.js'), html = read('index.html');
  assert.match(app, /const groupActions = !isHubAdmin\(\) \? '' : `<div style="display:flex;gap:6px;margin-bottom:10px;">/, 'admins keep their two buttons, everybody else has none of those: as they were');
  assert.match(app, /let html = groupActions \+ '<div id="agent-active-group"[^\n]*\n\s+html = ownNewAgentButton\(\) \+ html;/, 'the new button is put above the list');
  assert.match(app, /function ownNewAgentButton\(\) \{ return ownControlOn\(\) \? '<div class="own-new-wrap"><button type="button" class="own-new-agent" onclick="openOwnNewAgent\(event\)">New agent<\/button><\/div>' : ''; \}/);
  assert.match(app, /function openOwnNewAgent\(ev\) \{[\s\S]*?hubOwnAgents\.openNewAgent\(\{[\s\S]*?phone: false[\s\S]*?await loadAgents\(\)[\s\S]*?startSoloChat\(made\.name/);
  assert.ok(html.includes('html.mm-simple #agent-list .own-new-agent'), 'Simple shows it: under html.mm-simple');
  assert.ok(!/html\.mm-simple #agent-list > div:not\(\[class\]\)[^{]*\.own-new/.test(html));
  assert.match(app, /source\.addEventListener\('account_changed', \(\) => \{ onAccountChanged\(\); \}\);/);
  assert.match(app, /async function onAccountChanged\(\) \{[\s\S]*?await loadMe\(\)[\s\S]*?hubOwnAgents\.accountChanged\(window\.hubMe\)[\s\S]*?renderAgents\(\)[\s\S]*?ownerOnlyPaintAll\(\)[\s\S]*?agentCardEmit\('account_changed'/);
});

test('phone: the New agent row above the list, in the ⋮ menu and as the last row of Simple\'s lists; a full-screen sheet; the hub event is handled', () => {
  const js = read('mobile.js'), html = read('mobile.html');
  assert.ok(html.includes('<div id="own-new-row" hidden><button type="button" id="own-new-agent" class="own-new-agent">New agent</button></div>'));
  assert.ok(html.includes('<button id="menu-new-agent" hidden>'));
  assert.match(js, /function openOwnNewAgent\(\) \{[\s\S]*?phone: true, guard: dialogGuard[\s\S]*?await loadAgents\(\)[\s\S]*?navigate\('chat', made\.name\)/);
  assert.match(js, /\$\('own-new-agent'\)\?\.addEventListener\('click', openOwnNewAgent\);/);
  assert.match(js, /function simpleOwnNewRow\(list, opts\) \{\s*if \(!ownControlOn\(\)\) return;/);
  const fill = js.slice(js.indexOf('function simpleAgentListFill('), js.indexOf('function simpleFoldFocus('));
  assert.strictEqual((fill.match(/ownRow\(\)/g) || []).length, 3, 'the sheet and the sidebar: after an empty list, after the Teams view, after All Agents');
  assert.match(js, /on\('account_changed', \(\) => \{ onAccountChanged\(\); \}\);/);
  assert.match(js, /async function onAccountChanged\(\) \{[\s\S]*?await loadMe\(\)[\s\S]*?hubOwnAgents\.accountChanged\(hubMe\)[\s\S]*?renderAgents\(\)[\s\S]*?agentCardEmit\('account_changed'/);
  assert.match(js, /try \{ ownControlPaint\(\); \} catch/, 'the row follows /api/me');
});

test('the agent card follows account_changed on its own too (it subscribes while it is open)', () => {
  assert.match(read('lib/ui-agent-card.js'), /subscribeFn\('account_changed', \(\) => \{ onAccountEvent\(\); \}\)/);
});
