'use strict';
// A linked agent's list dot (desktop sidebar and phone) and its chat header read ONE state (AgentDot.linkedState / linkedWords):
// idle is green with 'Idle', a link that is down is the grey offline look with the same words in both. Offline; reads no data/.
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

const GUIDE = { name: 'ln_guide0001', display: 'Guide', blurb: 'Answers questions', icon: '🔗', category: 'linked', type: 'normal', model: 'peer/Sam', modelStatus: 'ok', owner: null, sharedWith: [], virtual: 'linked', readOnly: true, linked: { id: 'linked:l1/guide', linkId: 'l1', slug: 'guide', peer: 'Sam', state: 'idle' } };
const DOWN = { ...GUIDE, modelStatus: 'offline', linked: { ...GUIDE.linked, state: 'offline' } };
const LOCAL = { name: 'owner', display: 'Owner', model: 'claude-sdk/sonnet', virtual: undefined };

function desktop(rec, status, statusKnown = true) {
  const src = fnText(app, 'function agentLiveState(name)');
  const ctx = vm.createContext({
    AgentDot, window: { AgentDot }, AGENTS: [rec], agentStatus: { [rec.name]: status }, localBusy: new Map(), isHubAdmin: () => true,
    chatViewActivityWord: (x) => x || '', elapsedLabel: () => '', agentStateWords: (k) => k, agentDoingNow: () => ({ words: 'busy', detail: '' }), busyRun: {}, statusKnown, simpleOn: () => false,
  });
  return vm.runInContext('(' + src.replace(/^function agentLiveState/, 'function') + ')', ctx)(rec.name);
}
function phone(rec, live, statusKnown = true) {
  const src = fnText(mobile, 'function agentRowHtml(a, opts)');
  const ctx = vm.createContext({
    AgentDot, esc, unread: {}, live: { [rec.name]: live }, isBusy: () => !!(live && live.busy), isAdmin: () => true, statusKnown,
    bgStateOf: () => 'free', bgCountOf: () => 0, busyText: () => 'busy', shortModel: (m) => String(m || '').split('/').pop(), modelWords: (a) => String((a && a.model) || '').split('/').pop(), refusalsMark: undefined,
    activeJobTitle: () => '', activeJobLead: () => '', activeJobTail: () => '', buildTeamBtnHtml: () => '', buildSubHtml: () => '', worksAlone: () => false, Date,
  });
  return vm.runInContext('(' + src.replace(/^function agentRowHtml/, 'function') + ')', ctx)(rec, {});
}

test('AgentDot.linkedState: one state and one set of words for a linked agent', () => {
  assert.strictEqual(AgentDot.linkedState(GUIDE, { busy: false, linked: true }, true), 'idle');
  assert.strictEqual(AgentDot.linkedWords(GUIDE, { busy: false }, true), 'Idle');
  assert.strictEqual(AgentDot.linkedState(GUIDE, { busy: true }, true), 'busy');
  assert.strictEqual(AgentDot.linkedState(GUIDE, { busy: true, pendingQuestion: true }, true), 'question');
  assert.strictEqual(AgentDot.linkedState(DOWN, { busy: false, offline: true }, true), 'offline');
  assert.strictEqual(AgentDot.linkedWords(DOWN, { offline: true }, true), "offline: Sam isn't connected");
  assert.strictEqual(AgentDot.linkedState(LOCAL, { busy: false }, true), '', 'a local agent is never linked');
  assert.strictEqual(AgentDot.linkedState(GUIDE, undefined, false), '', 'nothing known yet');
});

test('desktop list: a linked agent that is idle gets the green Idle dot; a downed link the offline look', () => {
  const idle = desktop(GUIDE, { busy: false, linked: true });
  assert.match(idle.dotCls, /live-linked-idle/);
  assert.strictEqual(idle.tip, AgentDot.linkedWords(GUIDE, { busy: false }, true));
  const down = desktop(DOWN, { busy: false, offline: true, linked: true });
  assert.match(down.dotCls, /live-offline/);
  assert.ok(!/live-linked-idle/.test(down.dotCls));
  assert.strictEqual(down.tip, AgentDot.linkedWords(DOWN, { offline: true }, true));
  assert.ok(!/live-linked-idle/.test(desktop(LOCAL, { busy: false }).dotCls), 'a local idle agent keeps its grey dot');
  assert.match(desktop(GUIDE, { busy: true, linked: true }).dotCls, /live-busy/);
});

test('phone list: a linked agent that is idle gets the green Idle dot; a downed link the offline look', () => {
  const idle = phone(GUIDE, { busy: false, linked: true });
  assert.match(idle, /data-linked-state="idle"/);
  assert.match(idle, /title="Idle"/);
  const down = phone(DOWN, { busy: false, offline: true, linked: true });
  assert.ok(!/data-linked-state/.test(down));
  assert.match(down, /class="dot idle offline"/);
  assert.match(down, /offline: Sam isn&#39;t connected/);
  assert.ok(!/data-linked-state/.test(phone(LOCAL, { busy: false })), 'a local agent is unchanged');
});

test('headers and styles read the same source', () => {
  assert.match(fnText(app, 'function paintAgentStatus(name)'), /AgentDot\.linkedState\(rec, agentStatus\[name\], statusKnown\)/);
  assert.match(fnText(mobile, 'function paintChatStatus()'), /AgentDot\.linkedWords\(a, live\[current\], statusKnown\)/);
  assert.match(read('index.html'), /\.live-idle\.live-linked-idle \{ background: var\(--success\)/);
  assert.match(read('mobile.html'), /\.dot\.idle\[data-linked-state="idle"\] \{ background: var\(--success\)/);
});
