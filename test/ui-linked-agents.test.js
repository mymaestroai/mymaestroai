'use strict';
// Linked agents (agents another install shares) on the pages: the Linked group, 'on <peer>', the offline dot, the chat header,
// the Teams sections, the card's people editor and the 'May ask linked agents' switch (password dialog). Offline; reads no data/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const app = read('app.js');
const mobile = read('mobile.js');
const AgentDot = require('../lib/ui-agent-dot.js');
const Teams = require('../lib/ui-teams.js');
const Card = require('../lib/ui-agent-card.js');
const Basics = require('../lib/ui-agent-card-basics.js');
const StepUp = require('../lib/ui-step-up-card.js');

function fnText(src, header) {
  const at = src.indexOf(header);
  assert.ok(at >= 0, 'not found: ' + header);
  const open = src.indexOf('{', src.indexOf(')', at));
  let depth = 0, i = open;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(at, i + 1);
}
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const LINKED = { name: 'ln_0123456789', display: 'Ledger', blurb: 'Keeps the books', icon: '🔗', category: 'linked', type: 'normal', model: 'peer/Peer A', modelStatus: 'ok', owner: null, sharedWith: [], virtual: 'linked', readOnly: true, linked: { id: 'linked:l1/ledger', linkId: 'l1', slug: 'ledger', peer: 'Peer A', state: 'idle' } };
const OFFLINE = { ...LINKED, modelStatus: 'offline', linked: { ...LINKED.linked, state: 'offline' } };

test('AgentDot: peer, marker, tooltip and the offline words of a linked agent', () => {
  assert.strictEqual(AgentDot.isLinked(LINKED), true);
  assert.strictEqual(AgentDot.isLinked({ name: 'x' }), false);
  assert.strictEqual(AgentDot.onPeer(LINKED), 'on Peer A');
  assert.strictEqual(AgentDot.onPeer({ virtual: 'linked', model: 'peer/Peer B' }), 'on Peer B');
  assert.strictEqual(AgentDot.linkedTip('Keeps the books', LINKED), 'Keeps the books (lives on Peer A)');
  const lv = (l) => ({ ...LINKED, linked: { ...LINKED.linked, level: l } });
  assert.strictEqual(AgentDot.onPeerLevel(lv('answer')), 'on Peer A · answers questions');
  assert.strictEqual(AgentDot.onPeerLevel(lv('look')), 'on Peer A · answers and reads shared files');
  assert.strictEqual(AgentDot.onPeerLevel(LINKED), 'on Peer A', 'unknown level: just the peer');
  assert.strictEqual(AgentDot.linkedTip('Keeps the books', lv('look')), 'Keeps the books (lives on Peer A, answers and reads shared files)');
  assert.strictEqual(AgentDot.offlineWords(LINKED, { busy: false }), '');
  assert.strictEqual(AgentDot.offlineWords(LINKED, { offline: true, linked: true }), "offline: Peer A isn't connected");
  assert.strictEqual(AgentDot.offlineWords(OFFLINE, null), "offline: Peer A isn't connected");
  assert.strictEqual(AgentDot.offlineWords({ ...OFFLINE, linked: { ...OFFLINE.linked, state: 'paused' } }, { paused: true, offline: true }), 'paused');
  assert.strictEqual(AgentDot.offlineWords({ name: 'x', modelStatus: 'offline' }, { offline: true }), '', 'a local agent is never "linked offline"');
});

test('desktop: renderAgents has a Linked group after the others', () => {
  const body = fnText(app, 'function renderAgents()');
  assert.match(body, /\{ key: 'linked', label: '🔗 Linked'/);
  assert.ok(body.indexOf("key: 'linked'") > body.indexOf("key: 'experimental'"), 'Linked comes last');
  assert.match(body, /grouped = \{[^}]*linked: \[\]/);
});

test('desktop: the row shows the name, "on <peer>" where the model goes, and the tooltip says where it lives', () => {
  const src = fnText(app, 'function agentButton(agent)');
  const ctx = vm.createContext({ AgentDot, window: { AgentDot }, hubEsc: esc, modelTail: (m) => String(m || '').split('/').pop(), capName: (s) => s, agentRowNameAttrs: () => '', buildLineHtml: () => '', refusalsMarkHtml: undefined });
  const html = vm.runInContext('(' + src.replace(/^function agentButton/, 'function') + ')', ctx)(LINKED);
  assert.match(html, />Ledger</);
  assert.match(html, /on Peer A/);
  assert.ok(!/>[^<]*linked\/Peer A/.test(html), 'the model id is not shown as text (data-model keeps it for startSoloChat)');
  assert.match(html, /title="Keeps the books \(lives on Peer A\)"/);
  const off = vm.runInContext('(' + src.replace(/^function agentButton/, 'function') + ')', ctx)(OFFLINE);
  assert.ok(!off.includes('model-offline') && !off.includes('OFFLINE'), 'no yellow model badge: the dot and the row line say it');
});

function liveStateOf(rec, status, opts = {}) {
  const src = fnText(app, 'function agentLiveState(name)');
  const ctx = vm.createContext({
    AgentDot, window: { AgentDot }, AGENTS: [rec], agentStatus: { [rec.name]: status }, localBusy: new Map(), isHubAdmin: () => true,
    chatViewActivityWord: (x) => x || '', elapsedLabel: () => '', agentStateWords: (k) => k, agentDoingNow: () => ({ words: 'busy', detail: '' }), busyRun: {}, statusKnown: true, simpleOn: () => false,
  });
  return vm.runInContext('(' + src.replace(/^function agentLiveState/, 'function') + ')', ctx)(rec.name);
}
test('desktop: an offline status entry paints the grey offline look and the line, never a Cancel', () => {
  const st = liveStateOf(LINKED, { busy: false, offline: true, linked: true });
  assert.match(st.dotCls, /live-idle/);
  assert.match(st.dotCls, /live-offline/);
  assert.strictEqual(st.line, "offline: Peer A isn't connected");
  assert.strictEqual(st.offline, true);
  const idle = liveStateOf(LINKED, { busy: false, linked: true });
  assert.strictEqual(idle.offline, false);
  assert.ok(!/offline/.test(idle.dotCls));
  const busy = liveStateOf(LINKED, { busy: true, linked: true });
  assert.match(busy.dotCls, /live-busy/, 'busy as for a local agent');
  const paint = fnText(app, 'function paintAgentStatus(name)');
  assert.match(paint, /const stoppable = \(busy \|\| question\) && !st\.offline/, 'Cancel is hidden when offline');
  assert.match(paint, /if \(busy \|\| question \|\| st\.offline\)/, 'the row line shows when offline');
  assert.match(fnText(app, 'function statusPatchOf(s, keepMissing)'), /'offline', 'linked'/);
});

test('desktop: a linked agent is read-only in the chat (canChangeAgent false; the model and effort pickers are hidden)', () => {
  const src = fnText(app, 'function canChangeAgent(agent)');
  const ctx = vm.createContext({ window: { hubMe: { isAdmin: true, accounts: true } }, AGENTS: [LINKED] });
  const can = vm.runInContext('(' + src.replace(/^function canChangeAgent/, 'function') + ')', ctx);
  assert.strictEqual(can(LINKED), false);
  assert.strictEqual(can(LINKED.name), false);
  assert.strictEqual(can({ name: 'local', owner: null }), true);
  const paint = fnText(app, 'function ownerOnlyPaint(chatId)');
  assert.match(paint, /m\.hidden = true/);
  assert.match(paint, /\$\{chat\.display \|\| capName\(chat\.agent\)\}, \$\{AgentDot\.onPeer\(linkedRec\)\}/, "the header reads '<display>, on <peer>'");
});

test('phone: the Linked group, the "on <peer>" marker, modelText and the header name', () => {
  assert.match(mobile, /\{ key: 'linked', title: 'Linked' \}/);
  const ctx = vm.createContext({ AgentDot, _modelNames: {}, shortModel: (m) => String(m || '').split('/').pop(), a: LINKED });
  vm.runInContext(fnText(mobile, 'function modelWords(a)') + '\n' + fnText(mobile, 'function modelText(a)') + '\n' + fnText(mobile, 'function chatNameText(a, name)'), ctx);
  assert.strictEqual(vm.runInContext('modelText(a)', ctx), 'on Peer A');
  assert.strictEqual(vm.runInContext('chatNameText(a, "x")', ctx), 'Ledger, on Peer A');
  assert.strictEqual(vm.runInContext('modelText({ model: "claude-sdk/sonnet" })', ctx), 'sonnet');
  assert.match(fnText(mobile, 'function canChangeAgent(agent)'), /virtual === 'linked'\) return false/);
});

function phoneRow(rec, live, statusKnown = true) {
  const src = fnText(mobile, 'function agentRowHtml(a, opts)');
  const ctx = vm.createContext({
    AgentDot, esc, unread: {}, live: { [rec.name]: live }, isBusy: (n) => !!(live && live.busy), isAdmin: () => true, statusKnown,
    bgStateOf: () => 'free', bgCountOf: () => 0, busyText: () => 'busy', shortModel: (m) => String(m || '').split('/').pop(), refusalsMark: undefined,
    activeJobTitle: () => '', activeJobLead: () => '', activeJobTail: () => '', buildTeamBtnHtml: () => '', buildSubHtml: () => '', worksAlone: () => false, Date,
  });
  return vm.runInContext('(' + src.replace(/^function agentRowHtml/, 'function') + ')', ctx)(rec, {});
}
test('phone: a linked row says "on <peer>" in the model spot; offline gets the grey dot and the words', () => {
  const idle = phoneRow(LINKED, { busy: false });
  assert.match(idle, /on Peer A/);
  assert.ok(!idle.includes('linked/'));
  assert.match(idle, /class="dot idle"/);
  const off = phoneRow(OFFLINE, { busy: false, offline: true, linked: true });
  assert.match(off, /class="dot idle offline"/, 'the offline dot class');
  assert.match(off, /offline: Peer A isn&#39;t connected/);
  const busy = phoneRow(LINKED, { busy: true });
  assert.match(busy, /class="dot busy"/);
  assert.match(fnText(mobile, 'function paintChatStatus()'), /if \(live\[current\] && live\[current\]\.offline\) stopBtn\.hidden = true;   \/\/ a linked agent that is offline never shows Stop/);   // its own line: the pinned `stopBtn.hidden = !working && !own;` stays byte-identical
  assert.match(mobile, /for \(const k of \['offline', 'linked'\]\)/, 'the phone keeps the offline key from the status map');
});

test('Teams: linked agents are grouped under a section per peer, "On <peer>", after the others', () => {
  const agents = [{ name: 'lead', display: 'Lead', category: 'primary', lead: true }, LINKED, { ...LINKED, name: 'ln_b', display: 'Auditor' }, { ...LINKED, name: 'ln_c', display: 'Scribe', model: 'peer/Peer B', linked: { ...LINKED.linked, peer: 'Peer B' } }];
  const t = Teams.tree(agents, {});
  assert.strictEqual(t.size, agents.length, 'every agent once');
  const secs = Teams.sections(t);
  const titles = secs.map((s) => s.title);
  assert.deepStrictEqual(titles, ['Solo agents', 'On Peer A', 'On Peer B']);
  assert.strictEqual(secs[1].count, 2);
  assert.ok(secs.every((s) => /^[a-z0-9-]+$/.test(s.key)), 'keys are safe in an attribute');
  assert.notStrictEqual(secs[1].key, secs[2].key);
});

// ---- the agent card ----
function makeDoc() {
  class El {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.attrs = {}; this.children = []; this.listeners = {}; this._text = ''; this.className = ''; this.value = ''; this.hidden = false; this.parentNode = null; }
    setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    set textContent(v) { this._text = String(v); this.children = []; } get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
    insertBefore(c, ref) { c.parentNode = this; const i = this.children.indexOf(ref); if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    click() { for (const f of this.listeners.click || []) f({}); }
    focus() {} scrollIntoView() {}
    *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
    find(pred) { return [...this.walk()].find(pred); }
  }
  const doc = { createElement: (t) => new El(t), getElementById: () => null, head: new El('head'), body: new El('body') };
  return doc;
}
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const jres = (status, json) => ({ ok: status < 300, status, json: async () => json });

test('the card: a linked agent shows only "Lives on <peer>" and, for admins, the people editor; a normal agent keeping data here gets the switch', () => {
  const adm = Basics.linkedRecords(LINKED, true).map((r) => r.id);
  assert.deepStrictEqual(adm, ['LNK-LIVES', 'LNK-PEOPLE']);
  assert.deepStrictEqual(Basics.linkedRecords(LINKED, false).map((r) => r.id), ['LNK-LIVES']);
  assert.deepStrictEqual(Basics.linkedRecords({ name: 'm', keptOnBox: true }, true).map((r) => r.id), ['LNK-ASK']);
  assert.deepStrictEqual(Basics.linkedRecords({ name: 'm', isolated: true }, true).map((r) => r.id), ['LNK-ASK']);
  assert.deepStrictEqual(Basics.linkedRecords({ name: 'm', wallet: true }, true).map((r) => r.id), ['LNK-ASK']);
  assert.deepStrictEqual(Basics.linkedRecords({ name: 'm' }, true), [], 'an ordinary agent has no such switch');
  assert.deepStrictEqual(Basics.linkedRecords({ name: 'm', keptOnBox: true }, false), [], 'admins only');
  assert.strictEqual(Basics.ROWS['LNK-LIVES'].get(LINKED).display, 'Lives on Peer A');
  assert.strictEqual(Basics.ROWS['LNK-ASK'].visible({ name: 'm', keptOnBox: true }, { isAdmin: true }), true);
  assert.strictEqual(Basics.ROWS['LNK-ASK'].visible({ name: 'm' }, { isAdmin: true }), false);
  assert.strictEqual(Basics.ROWS['LNK-PEOPLE'].visible(LINKED, { isAdmin: false }), false);
});

test('the card: the people editor saves with POST /api/net/linked-agents/<name>/people { sharedWith }', async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return jres(200, { sharedWith: ['sam'] }); };
  const r = await Basics.ROWS['LNK-PEOPLE'].save(LINKED, ['sam'], { name: LINKED.name, fetch, isAdmin: true });
  assert.deepStrictEqual(r, { ok: true });
  assert.strictEqual(calls[0].url, '/api/net/linked-agents/' + LINKED.name + '/people');
  assert.strictEqual(calls[0].init.method, 'POST');
  assert.deepStrictEqual(JSON.parse(calls[0].init.body), { sharedWith: ['sam'] });
  const bad = await Basics.ROWS['LNK-PEOPLE'].save(LINKED, ['sam'], { name: LINKED.name, fetch: async () => jres(409, { error: 'nope' }), isAdmin: true });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'nope');
});

test('the card: turning "May ask linked agents" on needs the password dialog; a wrong password keeps it open; off needs none', async () => {
  const doc = makeDoc();
  const calls = [];
  const answers = [jres(403, { error: 'That password is not right.', stepUp: true }), jres(200, { success: true, mayAskLinked: ['maestro'] })];
  const fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return answers.shift(); };
  const ctx = { name: 'maestro', doc, win: { hubStepUpCard: StepUp }, me: { user: { totpEnabled: true } }, fetch, isAdmin: true };
  const agent = { name: 'maestro', display: 'Maestro', keptOnBox: true };
  const pending = Basics.ROWS['LNK-ASK'].save(agent, true, ctx);
  await flush();
  assert.strictEqual(calls.length, 0, 'nothing is sent before the password is typed');
  const overlay = doc.body.children[0];
  assert.ok(overlay, 'the dialog is open');
  const inputs = [...overlay.walk()].filter((e) => e.tagName === 'INPUT');
  assert.strictEqual(inputs.length, 2, 'password and two-factor code fields');
  const confirm = overlay.find((e) => e.tagName === 'BUTTON' && e.textContent === 'Confirm');
  inputs[0].value = 'wrong'; inputs[1].value = '123456';
  confirm.click(); await flush();
  assert.deepStrictEqual(calls[0], { url: '/api/agents/maestro/may-ask-linked', body: { allow: true, password: 'wrong', code: '123456' } });
  assert.ok(doc.body.children.includes(overlay), 'a 403 stepUp keeps the dialog open');
  assert.match(overlay.textContent, /That password is not right\./);
  assert.strictEqual(inputs[0].value, '', 'the password is emptied after the send');
  inputs[0].value = 'right'; inputs[1].value = '654321';
  confirm.click(); await flush();
  assert.deepStrictEqual(calls[1].body, { allow: true, password: 'right', code: '654321' });
  assert.deepStrictEqual(await pending, { ok: true, data: { success: true, mayAskLinked: ['maestro'] } });
  assert.strictEqual(doc.body.children.length, 0, 'the dialog closes on success');
  // turning it off: no dialog, no password
  const off = [];
  const r = await Basics.ROWS['LNK-ASK'].save(agent, false, { ...ctx, doc: makeDoc(), fetch: async (url, init) => { off.push(JSON.parse(init.body)); return jres(200, { success: true }); } });
  assert.deepStrictEqual(off, [{ allow: false }]);
  assert.strictEqual(r.ok, true);
});

test('the card: cancelling the password dialog sends nothing', async () => {
  const doc = makeDoc();
  const calls = [];
  const pending = Basics.ROWS['LNK-ASK'].save({ name: 'm', keptOnBox: true }, true, { name: 'm', doc, win: { hubStepUpCard: StepUp }, me: {}, fetch: async (u, i) => { calls.push(u); return jres(200, {}); }, isAdmin: true });
  await flush();
  doc.body.children[0].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Cancel').click();
  const r = await pending;
  assert.strictEqual(r.declined, true);
  assert.strictEqual(calls.length, 0);
});

test('busy wording: "busy on <peer>" reads "Busy on <peer>" (never "a Maestro task") in the lib and in both pages; a turn started here keeps its words', () => {
  const V = require('../lib/ui-chat-view.js');
  const fns = [V.chatViewBusyText];
  for (const src of [app, mobile]) fns.push(new Function(fnText(src, 'function chatViewBusyText(') + '; return chatViewBusyText;')());
  for (const f of fns) {
    assert.equal(f(null, 'busy on peer-a'), 'Busy on peer-a');
    assert.equal(f(null, 'waiting for peer-a'), 'Waiting for peer-a');
    assert.doesNotMatch(f(null, 'busy on peer-a'), /Maestro task/);
    assert.equal(f({ kind: 'user' }, 'busy on peer-a'), 'Replying to your message');   // the local origin wins
    assert.equal(f({ kind: 'consultation', from: 'sam' }, null), 'Answering a consultation from Sam');
    assert.equal(f(null, 'working'), 'Working on a Maestro task');
  }
  // neither page appends a timer to the peer-busy line
  assert.match(app, /const peerBusy = \/\^Busy on \/\.test\(st\.text\)/);
  assert.match(mobile, /const peerBusy = \/\^Busy on \/\.test\(info\.text\)/);
});

test('the card core adds the linked records (a linked agent: only its own) and knows the switch row', () => {
  assert.strictEqual(typeof Card.setLinkedRecords, 'function');
  assert.match(read('lib/ui-agent-card.js'), /'LNK-ASK': 'OPT-1106'/);
  assert.match(read('lib/ui-agent-card.js'), /if \(got\.agent\.virtual === 'linked'\) records = extra\.map/);
});
