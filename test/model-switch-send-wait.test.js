'use strict';
// A message sent while a model change for that agent is still being tested or saved waits for the change, so it runs on the
// model just picked and not on the old one (desktop app.js and phone mobile.js). The model-change queue counts its pending
// changes (modelChangePending / modelChangeSettled); sendSoloMessage (desktop) and sendMessage (phone) wait on them.
// The tests run the pages' real functions in a scope of stand-ins; a name the scope does not have is a no-op.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const mob = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
// A function's source: desktop functions are indented four spaces, the phone's are top level ('' when the page has none).
// A one-line function (`function f(x) { ... }` on its line) is taken as that line.
const fnIn = (src, pad) => (name) => {
  const one = src.match(new RegExp(`\\n${pad}(?:async )?function ${name}\\([^)\\n]*\\) \\{[^\\n]*\\}\\n`));
  if (one) return one[0];
  return (src.match(new RegExp(`\\n${pad}(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n${pad}\\}\\n`)) || [''])[0];
};
const fnApp = fnIn(app, '    ');
const fnMob = fnIn(mob, '');
const tick = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

// Runs the named functions inside `with (scope)`: the scope's own names are used, any other name a page function reads is a no-op.
function load(fn, names, base) {
  const scope = new Proxy(base, {
    has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)),
    get: (t, k) => (k in t ? t[k] : (typeof k === 'string' ? () => undefined : undefined)),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const code = "const modelChanges = {}; const AUTO_PICK = '__auto__';\n" + names.map(fn).join('\n');
  return new Function('scope', 'with (scope) { ' + code + '\nreturn { ' + names.join(', ') + ', modelChanges }; }')(scope);
}
// A model change the test settles: applyModelChange POSTs the model and waits until released (ok) or failed (rejects).
function gate() {
  let release, fail;
  const p = new Promise((res, rej) => { release = res; fail = rej; });
  return { p, release: async (v = true) => { release(v); await tick(); }, fail: async (e) => { fail(e || new Error('refused')); await tick(); } };
}

const QUEUE_APP = ['expectAutoAfter', 'reserveModelChange', 'holdModelChange', 'queueModelChange', 'modelChangePending', 'modelChangeSettled'];
const QUEUE_MOB = QUEUE_APP;

// ── Desktop ──
// The chat's preview area (image-preview-c1) as a small DOM: each waiting send's own line (modelWaitLine) is a div in it, found by its
// data-wait-id. status logs every text a line shows, and '' when a line goes (as the chatFileStatus stand-in logs its texts).
function fakeEl(tag, status) {
  const el = { tag, attrs: {}, kids: [], style: {}, className: '', text: '', parent: null,
    setAttribute(k, v) { el.attrs[k] = String(v); },
    appendChild(c) { el.kids.push(c); },
    remove() { if (!el.parent) return; el.parent.kids = el.parent.kids.filter(k => k !== el); el.parent = null; if (tag === 'div') status.push(''); },
    get textContent() { return el.text + el.kids.map(k => k.textContent).join(''); },
    set textContent(t) { el.text = t; el.kids = []; if (tag === 'div') status.push(t); },
  };
  return el;
}
function previewArea() {
  const area = { kids: [] };
  area.querySelector = (sel) => { const m = /data-wait-id="([^"]+)"/.exec(sel); return m ? area.kids.find(k => k.attrs['data-wait-id'] === m[1]) || null : null; };
  area.querySelectorAll = (sel) => (/:not\(\[data-wait-done\]\)/.test(sel) ? area.kids.filter(k => k.attrs['data-wait-id'] && !k.attrs['data-wait-done'])
    : /data-wait-done/.test(sel) ? area.kids.filter(k => k.attrs['data-wait-done'])
    : /data-wait-id/.test(sel) ? area.kids.filter(k => k.attrs['data-wait-id']) : []);
  // As in a page: setting innerHTML takes every element out of the area (renderImagePreviews redraws the pictures this way).
  Object.defineProperty(area, 'innerHTML', { get: () => area.html || '', set: (h) => { for (const k of area.kids) k.parent = null; area.kids = []; area.html = String(h); } });
  area.appendChild = (el) => { el.parent = area; area.kids.push(el); };
  area.lines = () => area.kids.map(k => k.text);   // each line's words (its Cancel button aside)
  area.cancelOf = (i) => (area.kids[i] && area.kids[i].kids.find(k => k.textContent === 'Cancel')) || null;
  return area;
}
function desktop() {
  const calls = [], status = [], bodies = [];
  const input = { value: 'hello there', style: {}, placeholder: '', readOnly: false };
  const btn = { disabled: false };
  const chats = { c1: { id: 'c1', agent: 'alice', display: 'Alice', status: 'idle', messages: [], pendingImages: [], model: 'claude-sdk/sonnet' } };
  const gates = [], toasts = [];
  const area = previewArea();
  const store = memStore();
  const base = {
    localStorage: store,
    chats, agentStatus: {}, skipInterjectOnce: new Set(), pendingImages: [], tzSentAt: 0, MODEL_WAIT_MS: 120000, MODEL_READBACK_MS: 15000, modelWaitCancels: {}, modelWaitSeq: 0,
    voiceDraftGeneration: 0,   // the page's `var voiceDraftGeneration = 0` (bumped by voiceDraftForgetAll on sign-out)
    document: { getElementById: (id) => (id === 'input-c1' ? input : id === 'send-c1' ? btn : id === 'image-preview-c1' ? area : null), createElement: (tag) => fakeEl(tag, status) },
    hubToast: (t) => toasts.push(t), modelTail: (m) => String(m || '').split('/').pop(), capName: (n) => n.charAt(0).toUpperCase() + n.slice(1),
    chatFileStatus: (id, t) => status.push(t),
    // Stand-in for applyModelChange: a release(true) is a saved change (its finally reads the new model back into the chat).
    applyModelChange: async (chatId, chat, choice) => {
      await base.fetch(`/api/agents/${chat.agent}/model`, { method: 'POST', body: JSON.stringify({ model: choice }) });
      const g = gate(); gates.push(g);
      const ok = await g.p; if (ok) chat.model = choice; return ok;
    },
    fetch: (url, o = {}) => { calls.push(`${o.method || 'GET'} ${url}`); if (url === '/api/chat/stream') bodies.push(JSON.parse(o.body)); return url === '/api/chat/stream' ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }); },
    setStatus: (id, s) => { chats[id].status = s; }, sendInterjection: async () => { calls.push('interjection'); },
    zoneHeader: () => ({}), appendMessageWithImages() {}, elapsedLabel: () => '',
    // The hub's state for the final read-back (waitForModelChange): what the stand-in applyModelChange saved into the chat.
    agentStateFromHub: async () => (chats.c1 ? { model: chats.c1.model, autoModel: !!chats.c1.autoModel } : null),
  };
  const f = load(fnApp, [...QUEUE_APP, 'cancelModelWait', 'modelWaitLine', 'modelWaitCancelButton', 'voiceDraftKey', 'voiceDraftForgetAll', 'voiceWordsToBox', 'voiceWordsChatClosed', 'readBackForSend', 'waitForModelChange', 'sendSoloMessage', 'renderImagePreviews'], base);
  return { f, base, calls, status, bodies, input, btn, chats, gates, area, toasts, store, queue: (m) => f.queueModelChange('c1', m) };
}
// localStorage stand-in (a Map behind getItem / setItem / removeItem / key / length).
function memStore(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
    key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } };
}
// The key of an account's kept spoken words for an agent (as app.js voiceDraftKey builds it).
const voiceKey = (userId, agent) => 'hub-unsent-voice:v2:' + JSON.stringify(['user', String(userId), agent]);
const signedIn = (id) => ({ hubMe: { user: { id } } });

test('desktop: the pending count goes up while a change runs and back to 0 when it succeeds or fails', async () => {
  const d = desktop();
  assert.strictEqual(d.f.modelChangePending('alice'), false, 'nothing queued');
  const p1 = d.queue('lmstudio/local-x'); const p2 = d.queue('claude-sdk/b');
  assert.strictEqual(d.f.modelChangePending('alice'), true);
  assert.strictEqual(d.f.modelChanges.alice.pending, 2);
  await tick();
  await d.gates[0].release(true);
  assert.strictEqual(await p1, true);
  assert.strictEqual(d.f.modelChanges.alice.pending, 1, 'one settled');
  await d.gates[1].fail(new Error('refused'));
  await assert.rejects(p2, /refused/);
  assert.strictEqual(d.f.modelChanges.alice.pending, 0, 'a failure counts down too');
  assert.strictEqual(d.f.modelChangePending('alice'), false);
});

test('desktop: modelChangeSettled resolves only after a slow change ends (and a change queued meanwhile), never rejects', async () => {
  const d = desktop();
  let settled = false;
  d.queue('lmstudio/local-x');
  const w = d.f.modelChangeSettled('alice').then(() => { settled = true; });
  await tick();
  d.queue('ollama/y');   // a second choice while the first is still running
  await tick(); assert.strictEqual(settled, false);
  await d.gates[0].fail(new Error('engine did not load'));
  assert.strictEqual(settled, false, 'the second change still runs');
  await d.gates[1].release(true);
  await w; assert.strictEqual(settled, true);
  await d.f.modelChangeSettled('nobody');   // no queue at all: resolves at once
});

test('desktop: a send during a pending change waits and posts only after the model POST has been saved', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  const send = d.f.sendSoloMessage('c1');
  await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing sent yet');
  assert.strictEqual(d.input.readOnly, true, 'the composer is locked while waiting');
  assert.strictEqual(d.btn.disabled, true);
  assert.strictEqual(d.chats.c1.sendWaiting, true);
  assert.match(d.status[0], /^Switching Alice to local-x… your message goes as soon as the switch is saved\.$/);
  await d.f.sendSoloMessage('c1');   // a second press while one waits returns at once
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'the message goes after the save');
  assert.strictEqual(d.input.readOnly, false); assert.strictEqual(d.btn.disabled, false);
  assert.strictEqual(d.chats.c1.sendWaiting, false);
  assert.strictEqual(d.status[d.status.length - 1], '', 'the switching line is cleared');
  void send;
});

test('desktop: a refused change sends nothing; the composer stays and a second send goes on the model the hub kept', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.gates[0].fail(new Error('refused'));
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing went to the old model');
  assert.strictEqual(d.input.value, 'hello there');
  assert.strictEqual(d.status[d.status.length - 1], "Not sent: Alice is still on sonnet; the switch to local-x didn't go through. Send again to use sonnet.");
  d.f.sendSoloMessage('c1'); await tick(3);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
});

test('desktop: the chat closed during the wait sends nothing', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  delete d.chats.c1;
  await d.gates[0].release(true);   // (not awaiting the send itself: on a page without the wait it never ends, the stream is held open)
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model']);
});

test('desktop: no pending change, no wait: the message is posted at once', async () => {
  const d = desktop();
  d.f.sendSoloMessage('c1'); await tick(3);
  assert.deepStrictEqual(d.calls, ['POST /api/chat/stream']);
  assert.deepStrictEqual(d.status, []);
});

// What voiceCallSend does: the spoken words go in the box for the synchronous part of the send only, then the draft comes back.
function voiceSend(d, words) {
  const prev = d.input.value; let heard = 'none';
  d.input.value = words;
  d.f.sendSoloMessage('c1', 0, { voice: true, onSendResult: (e) => { heard = e ? e.message : 'ok'; } });
  d.input.value = prev;
  return () => heard;
}

test('desktop: a voice send during a pending change reads its words at once, waits, and posts them after the save', async () => {
  const d = desktop();
  d.input.value = 'half typed';
  d.queue('lmstudio/local-x'); await tick();
  voiceSend(d, 'spoken words'); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing sent yet');
  assert.match(d.status[0], /^Switching Alice to local-x…/);
  assert.strictEqual(d.input.readOnly, false, 'the composer stays free (the words are already taken)');
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'the message goes after the save');
  assert.strictEqual(d.bodies[0].message, 'spoken words', 'the snapshot taken at the call goes');
  assert.strictEqual(d.bodies[0].voice, true);
  assert.strictEqual(d.input.value, 'half typed', 'the draft is left alone');
});

test('desktop: a voice send during a refused change posts nothing; the words land in the box after the draft', async () => {
  const d = desktop();
  d.input.value = 'half typed';
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, 'spoken words'); await tick();
  await d.gates[0].fail(new Error('refused'));
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing posted');
  assert.strictEqual(d.input.value, 'half typed spoken words');
  assert.strictEqual(d.status[d.status.length - 1], "Not sent: Alice is still on sonnet; the switch to local-x didn't go through. Send again to use sonnet.");
  assert.strictEqual(heard(), 'model not switched', 'the call hears it did not go');
});

test('desktop: a send queued behind a consultation waits for a pending change before it is queued', async () => {
  const d = desktop();
  d.base.qomOnConsult = () => true;
  d.base.qomSendNew = (id, content) => { d.calls.push(`queue ${content}`); };
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'not queued yet');
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'queue hello there']);
});

// ── Phone ──
// readBackForSend's own GET of the agent list (GET /api/agents, with or without ?owner=), answered from base.hubList().
const isAgentListGet = (url, o = {}) => (o.method || 'GET') === 'GET' && /^\/api\/agents(\?|$)/.test(String(url));
const hubRead = (base) => Promise.resolve().then(() => base.hubList()).then(list => (list === false
  ? { ok: false, status: 500, json: async () => ({ error: 'no' }) }
  : { ok: true, status: 200, json: async () => ({ agents: list.map(a => ({ ...a })) }) }));
function phone() {
  const calls = [], toasts = [];
  const input = { value: 'hello there', style: {}, readOnly: false };
  const btn = { disabled: false };
  const toastEl = { textContent: '', on: false, classList: { add() { toastEl.on = true; }, remove() { toastEl.on = false; } } };
  const gates = [];
  // #composer: the waiting bar (modelWaitBar) is put first in it and found by its id.
  const composer = { firstChild: null, insertBefore(el) { el.parent = composer; if (el.id) els[el.id] = el; } };
  const els = { 'msg-input': input, 'send-btn': btn, toast: toastEl, composer };
  const phoneEl = () => {
    const el = { id: '', attrs: {}, kids: [], style: {}, text: '', parent: null,
      setAttribute(k, v) { el.attrs[k] = String(v); }, appendChild(c) { el.kids.push(c); },
      remove() { if (el.id && els[el.id] === el) delete els[el.id]; el.parent = null; },
      get textContent() { return el.text + el.kids.map(k => k.textContent).join(''); },
      set textContent(t) { el.text = t; el.kids = []; } };
    return el;
  };
  const base = {
    document: { createElement: () => phoneEl() }, MODEL_READBACK_MS: 15000,
    current: 'bob', $: (id) => els[id] || null, draftGen: 0, sendWaiting: false, releaseSendWait: null, imagesPreparing: new Set(),
    MODEL_WAIT_MS: 120000, cancelModelWaitNow: null, modelTail: (m) => String(m || '').split('/').pop(),
    toast: (t, ms, onTap) => { toasts.push(t); toastEl.textContent = t; toastEl.on = true; toastEl.onTap = onTap || null; },
    plusSheetShow() {}, displayName: (n) => (n === 'bob' ? 'Bob' : n), isBusy: () => false, ownTurnFor: () => false,
    streams: new Map(), reattaches: new Map(), live: {}, pendingImages: [],
    agents: [{ name: 'bob', display: 'Bob', model: 'claude-sdk/sonnet', autoModel: false }, { name: 'carol', model: 'claude-sdk/sonnet' }],
    agentByName: (n) => base.agents.find(a => a.name === n),
    // Stand-in for applyModelChange: a release(true) is a saved change (its finally reloads the agents from the hub).
    applyModelChange: async (name, choice) => {
      await base.api(`/api/agents/${name}/model`, { method: 'POST', body: JSON.stringify({ model: choice }) });
      const g = gate(); gates.push(g);
      const ok = await g.p; if (ok) base.agentByName(name).model = choice; return ok;
    },
    api: (url, o = {}) => { if (isAgentListGet(url, o)) return hubRead(base); calls.push(`${o.method || 'GET'} ${url}`); return url === '/api/chat/stream' ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }); },
    // The hub's agent list for the send's final read-back (readBackForSend's GET /api/agents, not logged in calls): a list, false (not
    // ok), a throw, or a promise of one of those. By default the page's own records, copied.
    hubList: () => base.agents.map(a => ({ ...a })),
    zoneHeader: () => ({}), voiceTakeDictated: () => false, newFeed: () => ({}), bubbleLive: () => false, readStream: async () => {},
    addUserBubble: () => ({ remove() {} }), addAssistantBubble: () => ({ el: { remove() {}, classList: { add() {} } }, body: {} }),
    voiceCall: null, stick: false, tzSentAt: 0, voiceAutoReadGen: 0,
  };
  const f = load(fnMob, [...QUEUE_MOB, 'shortModel', 'cancelModelWait', 'modelWaitBar', 'readBackForSend', 'waitForModelChange', 'sendMessage'], base);
  // The waiting bar: null when none, else { text, cancel } (cancel: its Cancel button).
  const bar = () => { const b = els['model-wait-bar']; return b ? { el: b, text: b.kids[0] ? b.kids[0].textContent : '', cancel: b.kids.find(k => k.textContent === 'Cancel') || null } : null; };
  return { f, base, calls, toasts, toastEl, input, btn, gates, els, bar, queue: (m) => f.queueModelChange('bob', m) };
}

test('phone: the pending count goes up while a change runs and back to 0 when it succeeds or fails', async () => {
  const p = phone();
  assert.strictEqual(p.f.modelChangePending('bob'), false);
  const a = p.queue('lmstudio/local-x'); const b = p.queue('claude-sdk/b');
  assert.strictEqual(p.f.modelChanges.bob.pending, 2);
  await tick();
  await p.gates[0].fail(new Error('refused'));
  await assert.rejects(a, /refused/);
  assert.strictEqual(p.f.modelChanges.bob.pending, 1, 'a failure counts down');
  await p.gates[1].release(false);
  assert.strictEqual(await b, false);
  assert.strictEqual(p.f.modelChanges.bob.pending, 0);
  assert.strictEqual(p.f.modelChangePending('bob'), false);
});

test('phone: modelChangeSettled resolves only after a slow change ends, never rejects', async () => {
  const p = phone();
  let settled = false;
  p.queue('lmstudio/local-x');
  const w = p.f.modelChangeSettled('bob').then(() => { settled = true; });
  await tick(); assert.strictEqual(settled, false);
  await p.gates[0].fail(new Error('engine did not load'));
  await w; assert.strictEqual(settled, true);
});

test('phone: a send during a pending change waits, shows the switching note, and posts only after the model POST', async () => {
  const p = phone();
  p.queue('lmstudio/local-x'); await tick();
  p.f.sendMessage(); await tick();
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'nothing sent yet');
  assert.strictEqual(p.bar().text, 'Switching Bob to local-x… your message goes as soon as the switch is saved.');
  assert.ok(p.bar().cancel, 'the waiting bar has its Cancel');
  assert.strictEqual(p.input.readOnly, true); assert.strictEqual(p.btn.disabled, true);
  assert.strictEqual(p.base.sendWaiting, true);
  await p.f.sendMessage();   // a second press while one waits returns at once
  await p.gates[0].release(true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream']);
  assert.strictEqual(p.input.value, '', 'the composer was read after the wait');
  assert.strictEqual(p.input.readOnly, false); assert.strictEqual(p.btn.disabled, false);
  assert.strictEqual(p.base.sendWaiting, false);
  assert.strictEqual(p.bar(), null, 'the waiting bar is taken down');
});

test('phone: a chat switch during the wait sends nothing ("Not sent: you switched chats.")', async () => {
  const p = phone();
  p.queue('lmstudio/local-x'); await tick();
  const send = p.f.sendMessage(); await tick();
  p.base.draftGen++; p.base.releaseSendWait();   // what openChat does
  await send;
  assert.strictEqual(p.toasts[p.toasts.length - 1], 'Not sent: you switched chats.');
  assert.strictEqual(p.base.sendWaiting, false);
  await p.gates[0].release(true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'the message never went');
  assert.strictEqual(p.input.value, 'hello there', 'the words stay in the box');
});

test('phone: no pending change, no wait: the message is posted at once', async () => {
  const p = phone();
  p.f.sendMessage(); await tick(3);
  assert.deepStrictEqual(p.calls, ['POST /api/chat/stream']);
  assert.deepStrictEqual(p.toasts, []);
});

test('phone: a change for another agent does not hold this agent\'s send', async () => {
  const p = phone();
  p.f.queueModelChange('carol', 'lmstudio/local-x'); await tick();
  p.f.sendMessage(); await tick(3);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/carol/model', 'POST /api/chat/stream']);
});

// ── A refused or declined switch sends nothing (the pages' real applyModelChange), and the OpenRouter chooser's test window ──
// The model POST and the model test wait on gates the test settles; the hub's state is what applyModelChange's finally reads back.
function desktopReal({ admin = false, auto = false } = {}) {
  const d = desktop();
  const hub = { model: 'claude-sdk/sonnet', autoModel: auto };
  d.chats.c1.autoModel = auto;
  const posts = [], tests = [], autos = [];
  delete d.base.applyModelChange;
  Object.assign(d.base, {
    // setChatAuto: settled by the test (autos[i].release() / .fail()); a release turns Auto off on the hub only when hubFollows.
    setChatAuto: async (chat, on) => { d.calls.push(`autoModel ${on}`); const g = gate(); autos.push(g); await g.p; if (autos.hubFollows) hub.autoModel = on; chat.autoModel = on; },
    isHubAdmin: () => admin, canChangeAgent: () => true, ownerOnlyPaint: () => {}, OWNER_ONLY_TEXT: "Only this agent's owner or an admin can change it.", hubWhyRefused: (b, st) => (b && (b.error || b.detail || b.message)) || `HTTP ${st}`, agentStateFromHub: async () => ({ ...hub }), orPickView: null,
    testBeforeSwitch: () => { const g = gate(); tests.push(g); return g.p; },
    fetch: (url, o = {}) => {
      d.calls.push(`${o.method || 'GET'} ${url}`);
      if (url === '/api/chat/stream') return new Promise(() => {});
      if (/\/model$/.test(url)) { const g = gate(); posts.push(g); return g.p.then(r => ({ ok: r.status < 400, status: r.status, json: async () => r.body })); }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
    },
  });
  const overlay = { dataset: { chat: 'c1' } }, msg = { textContent: '' };
  const getEl = d.base.document.getElementById;
  d.base.document = { ...d.base.document, getElementById: (id) => (id === 'or-pick-overlay' ? overlay : id === 'or-pick-msg' ? msg : getEl(id)), querySelectorAll: () => [] };
  d.f = load(fnApp, [...QUEUE_APP, 'applyModelChange', 'chooseOrModel', 'modelWaitLine', 'modelWaitCancelButton', 'readBackForSend', 'waitForModelChange', 'sendSoloMessage'], d.base);
  return Object.assign(d, { hub, posts, tests, autos, msg });
}
const NOT_SENT_APP = "Not sent: Alice is still on sonnet; the switch to local-x didn't go through. Send again to use sonnet.";

for (const [what, answer] of [['400', { status: 400, body: { error: 'not allowed' } }], ['success:false', { status: 200, body: { success: false, error: 'no' } }]]) {
  test(`desktop: a model POST answering ${what}: the send made during it posts nothing, keeps the composer, says so; the next send goes`, async () => {
    const d = desktopReal();
    d.f.queueModelChange('c1', 'lmstudio/local-x'); await tick();
    await d.tests[0].release(true);   // the model test passes, the POST is out
    d.f.sendSoloMessage('c1'); await tick();
    assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'held');
    await d.posts[0].release(answer); await tick();
    assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing went to the old model');
    assert.strictEqual(d.input.value, 'hello there', 'the composer is untouched');
    assert.strictEqual(d.input.readOnly, false); assert.strictEqual(d.chats.c1.sendWaiting, false);
    assert.strictEqual(d.status[d.status.length - 1], NOT_SENT_APP);
    d.f.sendSoloMessage('c1'); await tick(3);
    assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'a send with no change pending goes');
  });
}

test('desktop: a declined model test: the send made during it posts nothing and says so; the next send goes', async () => {
  const d = desktopReal();
  d.f.queueModelChange('c1', 'lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.tests[0].release(false); await tick();
  assert.deepStrictEqual(d.calls, [], 'no model POST, no message');
  assert.strictEqual(d.input.value, 'hello there');
  assert.strictEqual(d.status[d.status.length - 1], NOT_SENT_APP);
  d.f.sendSoloMessage('c1'); await tick(3);
  assert.deepStrictEqual(d.calls, ['POST /api/chat/stream']);
});

test('desktop: a saved change (real applyModelChange) lets the waiting message go', async () => {
  const d = desktopReal();
  d.f.queueModelChange('c1', 'lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.tests[0].release(true);
  d.hub.model = 'lmstudio/local-x';
  await d.posts[0].release({ status: 200, body: { success: true } }); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
});

test('desktop: holdModelChange holds a send until the change it prepares is saved; release is idempotent', async () => {
  const d = desktop();
  const release = d.f.holdModelChange('alice', 'lmstudio/local-x');
  assert.strictEqual(d.f.modelChangePending('alice'), true, 'a hold counts as pending');
  assert.strictEqual(d.f.modelChanges.alice.pending, 0);
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.calls, [], 'held during the preparation');
  assert.match(d.status[0], /^Switching Alice to local-x…/);
  d.queue('lmstudio/local-x');   // queued before the release: no gap
  release(); release(); await tick();
  assert.strictEqual(d.f.modelChanges.alice.holds.size, 0);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'still waits for the save');
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
});

test('desktop: two holds: releasing one twice leaves the other counted; a hold for another agent does not hold this send', async () => {
  const d = desktop();
  const r1 = d.f.holdModelChange('alice', 'a/x'); const r2 = d.f.holdModelChange('alice', 'a/y');
  r1(); r1();
  assert.strictEqual(d.f.modelChangePending('alice'), true);
  r2();
  assert.strictEqual(d.f.modelChangePending('alice'), false);
  d.f.holdModelChange('carol', 'lmstudio/local-x');
  d.f.sendSoloMessage('c1'); await tick(3);
  assert.deepStrictEqual(d.calls, ['POST /api/chat/stream']);
});

test('desktop: the OpenRouter chooser holds a send during its model test; a failed test releases it and the send says "Not sent"', async () => {
  const d = desktopReal();
  const btn = { disabled: false };
  const choose = d.f.chooseOrModel('x/model-y', btn); await tick();
  assert.strictEqual(d.f.modelChangePending('alice'), true, 'held from the choice');
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.calls, [], 'the send waits for the test');
  await d.tests[0].release(false); await choose; await tick();
  assert.strictEqual(d.msg.textContent, 'Not switched: Alice stays on sonnet.');
  assert.strictEqual(d.f.modelChangePending('alice'), false, 'released');
  assert.deepStrictEqual(d.calls, [], 'nothing sent');
  assert.strictEqual(d.status[d.status.length - 1], "Not sent: Alice is still on sonnet; the switch to model-y didn't go through. Send again to use sonnet.");
  assert.strictEqual(d.input.value, 'hello there');
});

test('desktop: the OpenRouter chooser: a send during its test posts only after the change is saved', async () => {
  const d = desktopReal();
  const choose = d.f.chooseOrModel('x/model-y', { disabled: false }); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.tests[0].release(true); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/openrouter', 'POST /api/agents/alice/model'], 'list update and model POST, no message yet');
  d.hub.model = 'openrouter/x/model-y';
  await d.posts[0].release({ status: 200, body: { success: true } }); await choose; await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/openrouter', 'POST /api/agents/alice/model', 'POST /api/chat/stream']);
  assert.strictEqual(d.f.modelChangePending('alice'), false);
});

function phoneReal({ admin = false, auto = false } = {}) {
  const p = phone();
  const hub = { model: 'claude-sdk/sonnet', autoModel: auto };
  p.base.agentByName('bob').autoModel = auto;
  const posts = [], tests = [], autos = [];
  delete p.base.applyModelChange;
  const sheet = { dataset: { agent: 'bob' }, closed: 0, close() { sheet.closed++; } }, msg = { textContent: '' };
  const $ = p.base.$;
  Object.assign(p.base, {
    // setAgentAuto: settled by the test (autos[i].release() / .fail()); a release turns Auto off on the hub only when hubFollows.
    setAgentAuto: async (name, on) => { p.calls.push(`autoModel ${on}`); const g = gate(); autos.push(g); await g.p; if (autos.hubFollows) hub.autoModel = on; },
    isAdmin: () => admin, canChangeAgent: () => true, OWNER_ONLY_TEXT: "Only this agent's owner or an admin can change it.", hubWhyRefused: (b, st) => (b && (b.error || b.detail || b.message)) || `HTTP ${st}`, orSheetView: null, _modelListCache: null,
    loadAgents: async () => { const a = p.base.agentByName('bob'); a.model = hub.model; a.autoModel = hub.autoModel; },
    hubList: () => [{ name: 'bob', model: hub.model, autoModel: hub.autoModel }],
    testBeforeSwitch: () => { const g = gate(); tests.push(g); return g.p; },
    $: (id) => (id === 'or-sheet' ? sheet : id === 'ors-msg' ? msg : $(id)),
    api: (url, o = {}) => {
      if (isAgentListGet(url, o)) return hubRead(p.base);
      p.calls.push(`${o.method || 'GET'} ${url}`);
      if (url === '/api/chat/stream') return new Promise(() => {});
      if (/\/model$/.test(url)) { const g = gate(); posts.push(g); return g.p.then(r => ({ ok: r.status < 400, status: r.status, json: async () => r.body })); }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
    },
  });
  p.f = load(fnMob, [...QUEUE_MOB, 'shortModel', 'applyModelChange', 'onOrSheetClick', 'cancelModelWait', 'modelWaitBar', 'readBackForSend', 'waitForModelChange', 'sendMessage'], p.base);
  return Object.assign(p, { hub, posts, tests, autos, msg, sheet, click: (id) => p.f.onOrSheetClick({ target: { closest: () => ({ dataset: { id }, disabled: false }) } }) });
}
const NOT_SENT_MOB = "Not sent: Bob is still on sonnet; the switch to local-x didn't go through. Send again to use sonnet.";

for (const [what, answer] of [['400', { status: 400, body: { error: 'not allowed' } }], ['success:false', { status: 200, body: { success: false, error: 'no' } }]]) {
  test(`phone: a model POST answering ${what}: the send made during it posts nothing, keeps the composer, says so; the next send goes`, async () => {
    const p = phoneReal();
    p.f.queueModelChange('bob', 'lmstudio/local-x'); await tick();
    await p.tests[0].release(true);
    p.f.sendMessage(); await tick();
    assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'held');
    await p.posts[0].release(answer); await tick();
    assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'nothing went to the old model');
    assert.strictEqual(p.input.value, 'hello there', 'the composer is untouched');
    assert.strictEqual(p.input.readOnly, false); assert.strictEqual(p.base.sendWaiting, false);
    assert.strictEqual(p.toasts[p.toasts.length - 1], NOT_SENT_MOB);
    p.f.sendMessage(); await tick(3);
    assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream'], 'a send with no change pending goes');
  });
}

test('phone: a declined model test: the send made during it posts nothing and says so; the next send goes', async () => {
  const p = phoneReal();
  p.f.queueModelChange('bob', 'lmstudio/local-x'); await tick();
  p.f.sendMessage(); await tick();
  await p.tests[0].release(false); await tick();
  assert.deepStrictEqual(p.calls, []);
  assert.strictEqual(p.input.value, 'hello there');
  assert.strictEqual(p.toasts[p.toasts.length - 1], NOT_SENT_MOB);
  p.f.sendMessage(); await tick(3);
  assert.deepStrictEqual(p.calls, ['POST /api/chat/stream']);
});

test('phone: a refused change (stand-in) sends nothing; a second send goes', async () => {
  const p = phone();
  p.queue('lmstudio/local-x'); await tick();
  p.f.sendMessage(); await tick();
  await p.gates[0].fail(new Error('refused'));
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model']);
  assert.strictEqual(p.input.value, 'hello there');
  assert.strictEqual(p.toasts[p.toasts.length - 1], NOT_SENT_MOB);
  p.f.sendMessage(); await tick(3);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream']);
});

test('phone: holdModelChange holds a send until the change it prepares is saved; release is idempotent', async () => {
  const p = phone();
  const release = p.f.holdModelChange('bob', 'lmstudio/local-x');
  assert.strictEqual(p.f.modelChangePending('bob'), true);
  p.f.sendMessage(); await tick();
  assert.deepStrictEqual(p.calls, []);
  assert.strictEqual(p.bar().text, 'Switching Bob to local-x… your message goes as soon as the switch is saved.');
  p.queue('lmstudio/local-x');
  release(); release(); await tick();
  assert.strictEqual(p.f.modelChanges.bob.holds.size, 0);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model']);
  await p.gates[0].release(true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream']);
});

test('phone: two holds: releasing one twice leaves the other counted; a hold for another agent does not hold this send', async () => {
  const p = phone();
  const r1 = p.f.holdModelChange('bob', 'a/x'); const r2 = p.f.holdModelChange('bob', 'a/y');
  r1(); r1();
  assert.strictEqual(p.f.modelChangePending('bob'), true);
  r2();
  assert.strictEqual(p.f.modelChangePending('bob'), false);
  p.f.holdModelChange('carol', 'lmstudio/local-x');
  p.f.sendMessage(); await tick(3);
  assert.deepStrictEqual(p.calls, ['POST /api/chat/stream']);
});

test('phone: the OpenRouter sheet holds a send during its model test; a failed test releases it and the send says "Not sent"', async () => {
  const p = phoneReal();
  const choose = p.click('x/model-y'); await tick();
  assert.strictEqual(p.f.modelChangePending('bob'), true, 'held from the tap');
  p.f.sendMessage(); await tick();
  assert.deepStrictEqual(p.calls, []);
  await p.tests[0].release(false); await choose; await tick();
  assert.strictEqual(p.msg.textContent, 'Not switched: Bob stays on sonnet.');
  assert.strictEqual(p.f.modelChangePending('bob'), false, 'released');
  assert.deepStrictEqual(p.calls, []);
  assert.strictEqual(p.toasts[p.toasts.length - 1], "Not sent: Bob is still on sonnet; the switch to model-y didn't go through. Send again to use sonnet.");
  assert.strictEqual(p.input.value, 'hello there');
});

test('phone: the OpenRouter sheet: a send during its test posts only after the change is saved', async () => {
  const p = phoneReal();
  const choose = p.click('x/model-y'); await tick();
  p.f.sendMessage(); await tick();
  await p.tests[0].release(true); await tick();
  assert.deepStrictEqual(p.calls, ['POST /api/openrouter', 'POST /api/agents/bob/model']);
  p.hub.model = 'openrouter/x/model-y';
  await p.posts[0].release({ status: 200, body: { success: true } }); await choose; await tick();
  assert.deepStrictEqual(p.calls, ['POST /api/openrouter', 'POST /api/agents/bob/model', 'POST /api/chat/stream']);
  assert.strictEqual(p.f.modelChangePending('bob'), false);
});

// ── Auto: a send counts the change as saved only when the hub's Auto setting is what the choice should leave (q.targetAuto) ──
// An admin picking the model the agent already has while Auto is on only turns Auto off; if that fails (the PATCH is refused,
// or it answers but the hub still has Auto on), the message must not go: Auto would pick the model, not the person.
const AUTO_ON_APP = "Not sent: Auto is still on for Alice; turning it off didn't go through. Send again to let Auto pick.";
const AUTO_ON_MOB = "Not sent: Auto is still on for Bob; turning it off didn't go through. Send again to let Auto pick.";

for (const how of ['refused', 'answered but the hub kept Auto on']) {
  test(`desktop: admin picks the same model on an Auto agent, turning Auto off ${how}: the send posts nothing and says Auto is still on`, async () => {
    const d = desktopReal({ admin: true, auto: true });
    d.f.queueModelChange('c1', 'claude-sdk/sonnet'); await tick();
    assert.strictEqual(d.f.modelChanges.alice.targetAuto, false, 'an admin picking a model means Auto off');
    d.f.sendSoloMessage('c1'); await tick();
    assert.deepStrictEqual(d.calls, ['autoModel false'], 'only Auto off runs (same model), the message waits');
    if (how === 'refused') await d.autos[0].fail(new Error('forbidden')); else await d.autos[0].release();
    await tick();
    assert.strictEqual(d.hub.autoModel, true);
    assert.deepStrictEqual(d.calls, ['autoModel false'], 'no /api/chat/stream');
    assert.strictEqual(d.input.value, 'hello there', 'the composer is untouched');
    assert.strictEqual(d.input.readOnly, false); assert.strictEqual(d.chats.c1.sendWaiting, false);
    assert.strictEqual(d.status[d.status.length - 1], AUTO_ON_APP);
  });

  test(`phone: admin picks the same model on an Auto agent, turning Auto off ${how}: the send posts nothing and says Auto is still on`, async () => {
    const p = phoneReal({ admin: true, auto: true });
    p.f.queueModelChange('bob', 'claude-sdk/sonnet'); await tick();
    assert.strictEqual(p.f.modelChanges.bob.targetAuto, false, 'an admin picking a model means Auto off');
    p.f.sendMessage(); await tick();
    assert.deepStrictEqual(p.calls, ['autoModel false'], 'only Auto off runs (same model), the message waits');
    if (how === 'refused') await p.autos[0].fail(new Error('forbidden')); else await p.autos[0].release();
    await tick();
    assert.strictEqual(p.hub.autoModel, true);
    assert.deepStrictEqual(p.calls, ['autoModel false'], 'no /api/chat/stream');
    assert.strictEqual(p.input.value, 'hello there', 'the composer is untouched');
    assert.strictEqual(p.input.readOnly, false); assert.strictEqual(p.base.sendWaiting, false);
    assert.strictEqual(p.toasts[p.toasts.length - 1], AUTO_ON_MOB);
  });
}

test('desktop: admin picks the same model on an Auto agent and Auto goes off: the send posts after the change', async () => {
  const d = desktopReal({ admin: true, auto: true });
  d.autos.hubFollows = true;
  d.f.queueModelChange('c1', 'claude-sdk/sonnet'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.calls, ['autoModel false'], 'held');
  await d.autos[0].release(); await tick();
  assert.strictEqual(d.hub.autoModel, false);
  assert.deepStrictEqual(d.calls, ['autoModel false', 'POST /api/chat/stream']);
  assert.notStrictEqual(d.status[d.status.length - 1], AUTO_ON_APP);
});

test('phone: admin picks the same model on an Auto agent and Auto goes off: the send posts after the change', async () => {
  const p = phoneReal({ admin: true, auto: true });
  p.autos.hubFollows = true;
  p.f.queueModelChange('bob', 'claude-sdk/sonnet'); await tick();
  p.f.sendMessage(); await tick();
  assert.deepStrictEqual(p.calls, ['autoModel false'], 'held');
  await p.autos[0].release(); await tick();
  assert.strictEqual(p.hub.autoModel, false);
  assert.deepStrictEqual(p.calls, ['autoModel false', 'POST /api/chat/stream']);
  assert.strictEqual(p.input.value, '', 'the composer was sent');
});

test('desktop: a member on an Auto agent saves another model (Auto stays on, as expected): the send goes', async () => {
  const d = desktopReal({ admin: false, auto: true });
  d.f.queueModelChange('c1', 'lmstudio/local-x'); await tick();
  assert.strictEqual(d.f.modelChanges.alice.targetAuto, true, 'a member leaves Auto as it is');
  await d.tests[0].release(true);
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'held');
  d.hub.model = 'lmstudio/local-x';
  await d.posts[0].release({ status: 200, body: { success: true } }); await tick();
  assert.strictEqual(d.hub.autoModel, true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'no Auto-off call, the message goes');
});

test('phone: a member on an Auto agent saves another model (Auto stays on, as expected): the send goes', async () => {
  const p = phoneReal({ admin: false, auto: true });
  p.f.queueModelChange('bob', 'lmstudio/local-x'); await tick();
  assert.strictEqual(p.f.modelChanges.bob.targetAuto, true, 'a member leaves Auto as it is');
  await p.tests[0].release(true);
  p.f.sendMessage(); await tick();
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'held');
  p.hub.model = 'lmstudio/local-x';
  await p.posts[0].release({ status: 200, body: { success: true } }); await tick();
  assert.strictEqual(p.hub.autoModel, true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream'], 'no Auto-off call, the message goes');
});

// ── A way out of a hung switch: Cancel on the waiting line, and a time limit (MODEL_WAIT_MS, shortened here) ──
const CANCEL_APP = 'Not sent: you cancelled while Alice was switching to local-x. Your message is still in the box.';
const CANCEL_MOB = 'Not sent: you cancelled while Bob was switching to local-x. Your message is still in the box.';
const TIMEOUT_LINE = "Not sent: the switch to local-x didn't finish. Your message is still in the box; send it again when the model shows in the picker.";
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test('desktop: Cancel on the waiting line ends the wait at once: nothing posted, the text stays, the cancel line shows', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  const btn = d.area.cancelOf(0);
  assert.ok(btn, 'a Cancel button right after the waiting text');
  btn.onclick(); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing posted');
  assert.strictEqual(d.input.value, 'hello there');
  assert.strictEqual(d.input.readOnly, false); assert.strictEqual(d.chats.c1.sendWaiting, false);
  assert.strictEqual(d.status[d.status.length - 1], CANCEL_APP);
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'the save finishing later sends nothing');
});

test('desktop: a switch that does not settle within MODEL_WAIT_MS: nothing posted, the text stays, the timeout line; the later save sends nothing', async () => {
  const d = desktop();
  d.base.MODEL_WAIT_MS = 30;
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await sleep(60); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model']);
  assert.strictEqual(d.input.value, 'hello there');
  assert.strictEqual(d.chats.c1.sendWaiting, false);
  assert.strictEqual(d.status[d.status.length - 1], TIMEOUT_LINE);
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'the switch went on, the message did not');
});

test('phone: Cancel on the waiting bar ends the wait at once: nothing posted, the text stays, the cancel line shows', async () => {
  const p = phone();
  p.queue('lmstudio/local-x'); await tick();
  const send = p.f.sendMessage(); await tick();
  assert.strictEqual(typeof p.bar().cancel.onclick, 'function', 'the waiting bar has a Cancel');
  p.bar().cancel.onclick(); await send;
  assert.strictEqual(p.bar(), null, 'the bar goes when the wait ends');
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model']);
  assert.strictEqual(p.input.value, 'hello there');
  assert.strictEqual(p.input.readOnly, false); assert.strictEqual(p.base.sendWaiting, false);
  assert.strictEqual(p.toasts[p.toasts.length - 1], CANCEL_MOB);
  await p.gates[0].release(true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'the save finishing later sends nothing');
});

test('phone: a switch that does not settle within MODEL_WAIT_MS: nothing posted, the text stays, the timeout line; the later save sends nothing', async () => {
  const p = phone();
  p.base.MODEL_WAIT_MS = 30;
  p.queue('lmstudio/local-x'); await tick();
  const send = p.f.sendMessage(); await tick();
  await sleep(60); await send;
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model']);
  assert.strictEqual(p.input.value, 'hello there');
  assert.strictEqual(p.base.sendWaiting, false);
  assert.strictEqual(p.toasts[p.toasts.length - 1], TIMEOUT_LINE);
  await p.gates[0].release(true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model']);
});

test('phone: a send queued behind a consultation waits for a pending change (the wait in sendMessage runs before the queue line)', async () => {
  const p = phone();
  p.base.qomOnConsult = () => true;
  p.base.qomSendNew = async () => { p.calls.push('queue'); };
  p.queue('lmstudio/local-x'); await tick();
  p.f.sendMessage(); await tick();
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'not queued yet');
  await p.gates[0].release(true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'queue']);
});

// ── The agent card's Model row and model offer, and the desktop Settings plan box, save through the page's hold ──
const B = require('../lib/ui-agent-card-basics.js');
// The card's model POST, settled by the test (ok: the hub takes the model).
function cardCtx(name, hub) {
  const posts = [];
  const ctx = {
    name, isAdmin: true, fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => ({}) }),
    patch: async () => ({ ok: true }),
    request: (url, init = {}) => {
      if (init.method !== 'POST') return Promise.resolve({ ok: true, status: 200, json: { offer: null } });
      const g = gate(); posts.push(g);
      return g.p.then(ok => { if (ok) hub.model = JSON.parse(init.body).model; return ok ? { ok: true, status: 200, json: { success: true } } : { ok: false, status: 400, json: { error: 'not allowed' } }; });
    },
  };
  return { ctx, posts };
}
function desktopCard() {
  const d = desktop();
  const hub = { model: 'claude-sdk/sonnet', autoModel: false };
  delete d.base.applyModelChange;
  d.base.agentStateFromHub = async () => ({ ...hub });
  d.f = load(fnApp, [...QUEUE_APP, 'syncChatsFromHub', 'holdModelSave', 'planAgentModel', 'cancelModelWait', 'modelWaitLine', 'modelWaitCancelButton', 'readBackForSend', 'waitForModelChange', 'sendSoloMessage'], d.base);
  globalThis.window = { hubHoldModelChange: (a, t, o) => d.f.holdModelSave(a, t, o) };
  return Object.assign(d, { hub }, cardCtx('alice', hub));
}
const noWindow = () => { delete globalThis.window; };

test('desktop: the agent card Model row holds a send until its POST answers, then the send goes on the new model', async (t) => {
  t.after(noWindow);
  const d = desktopCard();
  const save = B.ROWS['OPT-0047'].save({ name: 'alice', model: 'claude-sdk/sonnet' }, 'lmstudio/local-x', d.ctx); await tick();
  assert.strictEqual(d.f.modelChangePending('alice'), true, 'held from the save');
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.calls, [], 'the send waits for the card');
  await d.posts[0].release(true); assert.deepStrictEqual(await save, { ok: true }); await tick();
  assert.strictEqual(d.chats.c1.model, 'lmstudio/local-x', 'the hub state was read before the release');
  assert.deepStrictEqual(d.calls, ['POST /api/chat/stream']);
  assert.strictEqual(d.f.modelChangePending('alice'), false);
});

test('desktop: a refused agent card save leaves the send "Not sent"', async (t) => {
  t.after(noWindow);
  const d = desktopCard();
  const save = B.ROWS['OPT-0047'].save({ name: 'alice', model: 'claude-sdk/sonnet' }, 'lmstudio/local-x', d.ctx); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.posts[0].release(false); assert.strictEqual((await save).ok, false); await tick();
  assert.deepStrictEqual(d.calls, [], 'nothing sent');
  assert.strictEqual(d.input.value, 'hello there');
  assert.strictEqual(d.status[d.status.length - 1], NOT_SENT_APP);
  assert.strictEqual(d.f.modelChangePending('alice'), false, 'released');
});

test('desktop: the agent card model offer Switch holds a send until its POST answers', async (t) => {
  t.after(noWindow);
  const d = desktopCard();
  const agent = { name: 'alice', model: 'claude-sdk/sonnet' };
  // the offer is read once (lazily) before Switch can be pressed
  const offerCtx = Object.assign({}, d.ctx, { request: (url, init = {}) => (init.method === 'POST' ? d.ctx.request(url, init) : Promise.resolve({ ok: true, status: 200, json: { offer: { to: 'lmstudio/local-x', kind: 'newer' } } })) });
  B.ROWS['OPT-0048'].visible(agent, offerCtx); await tick();
  const save = B.ROWS['OPT-0048'].save(agent, 'switch', offerCtx); await tick();
  assert.strictEqual(d.f.modelChangePending('alice'), true);
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.calls, []);
  await d.posts[0].release(true); await save; await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/chat/stream']);
});

test('desktop: the Settings plan box (planAgentModel) holds a send until its POST answers; a refused one leaves it "Not sent"', async (t) => {
  t.after(noWindow);
  for (const ok of [true, false]) {
    const d = desktopCard();
    const posts = [];
    Object.assign(d.base, { AGENTS: [], hubToast() {}, agentDisplayName: () => 'Alice', loadPlanBox() {}, alert() {}, setTimeout: () => 0 });
    const fetch0 = d.base.fetch;
    d.base.fetch = (url, o = {}) => {
      if (/\/model$/.test(url)) { d.calls.push(`POST ${url}`); const g = gate(); posts.push(g); return g.p.then(v => { if (v) d.hub.model = 'lmstudio/local-x'; return { ok: v, status: v ? 200 : 400, json: async () => (v ? { success: true } : { error: 'no' }) }; }); }
      return fetch0(url, o);
    };
    const sel = { dataset: { agent: 'alice', model: 'claude-sdk/sonnet' }, value: 'lmstudio/local-x' };
    const plan = d.f.planAgentModel(sel); await tick();
    d.f.sendSoloMessage('c1'); await tick();
    assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'the send waits for the plan box save');
    await posts[0].release(ok); await plan; await tick();
    if (ok) assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
    else {
      assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing sent');
      assert.strictEqual(d.status[d.status.length - 1], NOT_SENT_APP);
    }
  }
});

test('phone: the agent card Model row holds a send until its POST answers; a refused one leaves it "Not sent"', async (t) => {
  t.after(noWindow);
  for (const ok of [true, false]) {
    const p = phone();
    const hub = { model: 'claude-sdk/sonnet', autoModel: false };
    p.base.loadAgents = async () => { const a = p.base.agentByName('bob'); a.model = hub.model; a.autoModel = hub.autoModel; };
    p.base.hubList = () => [{ name: 'bob', model: hub.model, autoModel: hub.autoModel }];
    p.base.isAdmin = () => true;
    p.f = load(fnMob, [...QUEUE_MOB, 'holdModelSave', 'shortModel', 'cancelModelWait', 'modelWaitBar', 'readBackForSend', 'waitForModelChange', 'sendMessage'], p.base);
    globalThis.window = { hubHoldModelChange: (a, tg, o) => p.f.holdModelSave(a, tg, o) };
    const c = cardCtx('bob', hub);
    const save = B.ROWS['OPT-0047'].save({ name: 'bob', model: 'claude-sdk/sonnet' }, 'lmstudio/local-x', c.ctx); await tick();
    const send = p.f.sendMessage(); await tick();
    assert.deepStrictEqual(p.calls, [], 'the send waits for the card');
    await c.posts[0].release(ok); await save; await tick();
    if (ok) assert.deepStrictEqual(p.calls, ['POST /api/chat/stream']);
    else { await send; assert.deepStrictEqual(p.calls, []); assert.strictEqual(p.toasts[p.toasts.length - 1], NOT_SENT_MOB); assert.strictEqual(p.input.value, 'hello there'); }
  }
});

// ── A failed read-back after a change (the hub's state could not be read) must not let a waiting send go: the page's own state may be stale ──
const UNCONFIRMED_APP = "Not sent: your Maestro couldn't confirm which model Alice is on now. Your message is still in the box; check the picker and send again.";
const UNCONFIRMED_MOB = "Not sent: your Maestro couldn't confirm which model Bob is on now. Your message is still in the box; check the picker and send again.";

for (const how of ['throws', 'reads nothing']) {
  test(`desktop: an agent card save whose read-back ${how}: the waiting send posts nothing, keeps the composer, says so; a later send goes`, async (t) => {
    t.after(noWindow);
    const d = desktopCard();
    d.chats.c1.model = 'lmstudio/local-x';   // the page already shows the new model (stale: the hub refuses it)
    d.base.agentStateFromHub = how === 'throws' ? async () => { throw new Error('offline'); } : async () => null;
    const save = B.ROWS['OPT-0047'].save({ name: 'alice', model: 'claude-sdk/sonnet' }, 'lmstudio/local-x', d.ctx); await tick();
    d.f.sendSoloMessage('c1'); await tick();
    assert.deepStrictEqual(d.calls, [], 'held');
    await d.posts[0].release(false); await save; await tick();
    assert.deepStrictEqual(d.calls, [], 'nothing sent against a state the hub never confirmed');
    assert.strictEqual(d.input.value, 'hello there', 'the composer is kept');
    assert.strictEqual(d.input.readOnly, false); assert.strictEqual(d.chats.c1.sendWaiting, false);
    assert.strictEqual(d.status[d.status.length - 1], UNCONFIRMED_APP);
    assert.strictEqual(d.f.modelChangePending('alice'), false, 'released');
    d.f.sendSoloMessage('c1'); await tick(3);
    assert.deepStrictEqual(d.calls, ['POST /api/chat/stream'], 'a later send with nothing pending goes');
  });

  test(`phone: an agent card save whose read-back ${how}: the waiting send posts nothing, keeps the composer, says so; a later send goes`, async (t) => {
    t.after(noWindow);
    const p = phone();
    const hub = { model: 'claude-sdk/sonnet', autoModel: false };
    p.base.agentByName('bob').model = 'lmstudio/local-x';   // stale page state
    p.base.loadAgents = how === 'throws' ? async () => { throw new Error('offline'); } : async () => false;
    p.base.hubList = how === 'throws' ? async () => { throw new Error('offline'); } : async () => false;
    p.base.isAdmin = () => true;
    p.f = load(fnMob, [...QUEUE_MOB, 'holdModelSave', 'shortModel', 'cancelModelWait', 'modelWaitBar', 'readBackForSend', 'waitForModelChange', 'sendMessage'], p.base);
    globalThis.window = { hubHoldModelChange: (a, tg, o) => p.f.holdModelSave(a, tg, o) };
    const c = cardCtx('bob', hub);
    const save = B.ROWS['OPT-0047'].save({ name: 'bob', model: 'claude-sdk/sonnet' }, 'lmstudio/local-x', c.ctx); await tick();
    const send = p.f.sendMessage(); await tick();
    assert.deepStrictEqual(p.calls, [], 'held');
    await c.posts[0].release(false); await save; await send; await tick();
    assert.deepStrictEqual(p.calls, [], 'nothing sent');
    assert.strictEqual(p.input.value, 'hello there', 'the composer is kept');
    assert.strictEqual(p.base.sendWaiting, false);
    assert.strictEqual(p.toasts[p.toasts.length - 1], UNCONFIRMED_MOB);
    p.f.sendMessage(); await tick(3);
    assert.deepStrictEqual(p.calls, ['POST /api/chat/stream'], 'a later send with nothing pending goes');
  });
}

test('desktop: the Settings plan box save whose read-back fails: the waiting send posts nothing and says so', async (t) => {
  t.after(noWindow);
  const d = desktopCard();
  d.chats.c1.model = 'lmstudio/local-x';
  d.base.agentStateFromHub = async () => { throw new Error('offline'); };
  Object.assign(d.base, { AGENTS: [], hubToast() {}, agentDisplayName: () => 'Alice', loadPlanBox() {}, alert() {}, setTimeout: () => 0 });
  const posts = []; const fetch0 = d.base.fetch;
  d.base.fetch = (url, o = {}) => {
    if (/\/model$/.test(url)) { d.calls.push(`POST ${url}`); const g = gate(); posts.push(g); return g.p.then(v => ({ ok: v, status: v ? 200 : 400, json: async () => (v ? { success: true } : { error: 'no' }) })); }
    return fetch0(url, o);
  };
  const plan = d.f.planAgentModel({ dataset: { agent: 'alice', model: 'claude-sdk/sonnet' }, value: 'lmstudio/local-x' }); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await posts[0].release(false); await plan; await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing sent');
  assert.strictEqual(d.input.value, 'hello there');
  assert.strictEqual(d.status[d.status.length - 1], UNCONFIRMED_APP);
});

test('desktop: applyModelChange whose read-back in its finally fails: the waiting send posts nothing and says so; a later send goes', async () => {
  const d = desktopReal();
  d.f.queueModelChange('c1', 'lmstudio/local-x'); await tick();
  await d.tests[0].release(true);
  d.f.sendSoloMessage('c1'); await tick();
  d.base.agentStateFromHub = async () => { throw new Error('offline'); };
  await d.posts[0].release({ status: 200, body: { success: true } }); await tick();
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing sent: the hub\'s state was never read back');
  assert.strictEqual(d.input.value, 'hello there', 'the composer is kept');
  assert.strictEqual(d.input.readOnly, false); assert.strictEqual(d.chats.c1.sendWaiting, false);
  assert.strictEqual(d.status[d.status.length - 1], UNCONFIRMED_APP);
  d.f.sendSoloMessage('c1'); await tick(3);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'a later send with nothing pending goes');
});

test('desktop: a change whose read-back failed does not block a later change whose final read-back succeeds', async () => {
  const d = desktopReal();
  d.base.agentStateFromHub = async () => null;
  d.f.queueModelChange('c1', 'lmstudio/local-x'); await tick();
  await d.tests[0].release(true);
  await d.posts[0].release({ status: 200, body: { success: true } }); await tick();
  assert.strictEqual(d.f.modelChanges.alice.readBackFailed, undefined, 'no flag: the final read-back decides');
  const hub = { model: 'lmstudio/local-y', autoModel: false };
  d.base.agentStateFromHub = async () => ({ ...hub });
  d.f.queueModelChange('c1', 'lmstudio/local-y'); await tick();
  await d.tests[1].release(true);
  d.f.sendSoloMessage('c1'); await tick();
  await d.posts[1].release({ status: 200, body: { success: true } }); await tick();
  assert.deepStrictEqual(d.calls.slice(-1), ['POST /api/chat/stream'], 'the message goes');
});

test('phone: applyModelChange whose read-back in its finally fails: the waiting send posts nothing and says so; a later send goes', async () => {
  const p = phoneReal();
  p.f.queueModelChange('bob', 'lmstudio/local-x'); await tick();
  await p.tests[0].release(true);
  p.f.sendMessage(); await tick();
  p.base.loadAgents = async () => { throw new Error('offline'); };
  p.base.hubList = async () => { throw new Error('offline'); };
  await p.posts[0].release({ status: 200, body: { success: true } }); await tick();
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'nothing sent');
  assert.strictEqual(p.input.value, 'hello there', 'the composer is kept');
  assert.strictEqual(p.input.readOnly, false); assert.strictEqual(p.base.sendWaiting, false);
  assert.strictEqual(p.toasts[p.toasts.length - 1], UNCONFIRMED_MOB);
  p.f.sendMessage(); await tick(3);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream'], 'a later send with nothing pending goes');
});

test('phone: loadAgents returns false when the list cannot be read, true when it can', () => {
  const src = fnMob('loadAgents');
  assert.ok(src, 'loadAgents found');
  assert.match(src, /catch \(e\) \{[\s\S]*?return false;[\s\S]*?\}\n  renderAgents\(\);\n  return true;\n\}/);
});

// ── A voice send waiting for a switch takes only its words: the composer's pictures stay there ──
test('desktop: a voice send waiting for a switch posts no picture; the picture stays in the composer', async () => {
  const d = desktop();
  const pic = { name: 'p.png', data: 'data:image/png;base64,xx' };
  d.chats.c1.pendingImages = [pic];
  d.queue('lmstudio/local-x'); await tick();
  voiceSend(d, 'spoken words'); await tick();
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
  assert.strictEqual(d.bodies[0].message, 'spoken words');
  assert.deepStrictEqual(d.bodies[0].images, [], 'only the words went');
  assert.deepStrictEqual(d.chats.c1.pendingImages, [pic], 'the picture is still in the composer');
});

// ── One final read-back after everything settles decides the send (an earlier read-back answering late cannot let it go) ──
// Read-backs the test answers one by one: reads[i].answer(value) resolves the i-th (a value that is an Error throws).
function heldReads() {
  const reads = [];
  const fn = () => { let res; const p = new Promise(r => { res = r; }); const rd = { p, answer: async (v) => { res(v); await tick(); } }; reads.push(rd); return p.then(v => { if (v instanceof Error) throw v; return v; }); };
  return { reads, fn };
}
const SONNET = { model: 'claude-sdk/sonnet', autoModel: false };
const LOCAL_X = { model: 'lmstudio/local-x', autoModel: false };
const streams = (calls) => calls.filter(c => c === 'POST /api/chat/stream').length;

test('desktop: an earlier read-back answering after a later failed save does not let the send go', async (t) => {
  t.after(noWindow);
  const d = desktopCard();
  const h = heldReads(); d.base.agentStateFromHub = h.fn;
  const r1 = d.f.holdModelSave('alice', 'lmstudio/local-x');   // saved (the hub had local-x then)
  d.f.sendSoloMessage('c1'); await tick();
  const r2 = d.f.holdModelSave('alice', 'lmstudio/local-x');   // the same choice again: refused, the hub is back on sonnet
  r1(); r2(); await tick();
  await h.reads[1].answer({ ...SONNET });   // the later save's read-back answers first
  await h.reads[0].answer({ ...LOCAL_X });  // the earlier one answers last: the page now shows local-x (stale)
  assert.strictEqual(d.chats.c1.model, 'lmstudio/local-x', 'the stale state landed in the chat');
  assert.deepStrictEqual(d.calls, [], 'not sent on the stale state');
  assert.strictEqual(h.reads.length, 3, 'one final read-back after everything settled');
  await h.reads[2].answer({ ...SONNET });
  assert.deepStrictEqual(d.calls, [], 'nothing sent: the hub still has sonnet');
  assert.strictEqual(d.status[d.status.length - 1], NOT_SENT_APP);
  assert.strictEqual(d.input.value, 'hello there');
});

test('desktop: the final read-back failing: Not sent (could not confirm)', async () => {
  for (const how of ['throws', 'reads nothing']) {
    const d = desktop();
    d.queue('lmstudio/local-x'); await tick();
    d.f.sendSoloMessage('c1'); await tick();
    d.base.agentStateFromHub = how === 'throws' ? async () => { throw new Error('offline'); } : async () => null;
    await d.gates[0].release(true);
    assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], `nothing sent (${how})`);
    assert.strictEqual(d.status[d.status.length - 1], UNCONFIRMED_APP);
    assert.strictEqual(d.input.value, 'hello there');
  }
});

test('desktop: a change queued during the final read-back is waited for and read back again; the message goes once', async () => {
  const d = desktop();
  const h = heldReads(); d.base.agentStateFromHub = h.fn;
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.gates[0].release(true);
  assert.strictEqual(h.reads.length, 1, 'the final read-back is out');
  d.queue('lmstudio/local-y'); await tick();   // a new choice while it is out
  await h.reads[0].answer({ ...LOCAL_X });
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/agents/alice/model'], 'waits for the new change');
  assert.strictEqual(h.reads.length, 1, 'no read-back before the new change settles');
  await d.gates[1].release(true);
  assert.strictEqual(h.reads.length, 2, 'read back again');
  await h.reads[1].answer({ model: 'lmstudio/local-y', autoModel: false });
  assert.strictEqual(streams(d.calls), 1, 'sent exactly once');
  assert.strictEqual(d.calls[d.calls.length - 1], 'POST /api/chat/stream');
});

test('desktop: a change started and settled while the final read-back is out still gets a fresh read-back', async () => {
  const d = desktop();
  const h = heldReads(); d.base.agentStateFromHub = h.fn;
  const r1 = d.f.holdModelChange('alice', 'lmstudio/local-x');
  d.f.sendSoloMessage('c1'); await tick();
  r1(); await tick();
  assert.strictEqual(h.reads.length, 1);
  const r2 = d.f.holdModelChange('alice', 'lmstudio/local-y'); r2(); await tick();   // begun and released meanwhile
  await h.reads[0].answer({ ...LOCAL_X });
  assert.strictEqual(h.reads.length, 2, 'the answer predates the later change: read again');
  await h.reads[1].answer({ model: 'lmstudio/local-y', autoModel: false });
  assert.deepStrictEqual(d.calls, ['POST /api/chat/stream']);
});

test('desktop: the normal path sends exactly once after one final read-back', async () => {
  const d = desktop();
  let reads = 0; const st = d.base.agentStateFromHub; d.base.agentStateFromHub = (a) => { reads++; return st(a); };
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.gates[0].release(true);
  assert.strictEqual(reads, 1, 'one final read-back');
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
});

test('desktop: Cancel while the final read-back is out ends the wait; its answer later sends nothing', async () => {
  const d = desktop();
  const h = heldReads(); d.base.agentStateFromHub = h.fn;
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.gates[0].release(true);
  assert.strictEqual(h.reads.length, 1);
  d.area.cancelOf(0).onclick(); await tick();
  assert.strictEqual(d.status[d.status.length - 1], CANCEL_APP);
  await h.reads[0].answer({ ...LOCAL_X });
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing sent');
});

// Phone: reads the test answers, in the order they go out. A reload (loadAgents, as a save's own read-back does) sets the agent record,
// as the real one replaces the list; the send's final read-back (readBackForSend's GET, base.hubList) only reads.
function phoneHeldReads(p) {
  const reads = [];
  const held = () => { let res; const pr = new Promise(r => { res = r; }); reads.push({ answer: async (v) => { res(v); await tick(); } }); return pr; };
  p.base.loadAgents = () => held().then(v => { if (v instanceof Error) throw v; if (v === false) return false; const a = p.base.agentByName('bob'); a.model = v.model; a.autoModel = v.autoModel; return true; });
  p.base.hubList = () => held().then(v => { if (v instanceof Error) throw v; if (v === false) return false; return [{ name: 'bob', ...v }]; });
  return reads;
}

test('phone: an earlier reload answering after a later failed save does not let the send go', async (t) => {
  t.after(noWindow);
  const p = phone();
  p.base.isAdmin = () => true;
  p.f = load(fnMob, [...QUEUE_MOB, 'holdModelSave', 'shortModel', 'cancelModelWait', 'modelWaitBar', 'readBackForSend', 'waitForModelChange', 'sendMessage'], p.base);
  const reads = phoneHeldReads(p);
  const r1 = p.f.holdModelSave('bob', 'lmstudio/local-x');
  const send = p.f.sendMessage(); await tick();
  const r2 = p.f.holdModelSave('bob', 'lmstudio/local-x');
  r1(); r2(); await tick();
  await reads[1].answer({ ...SONNET });
  await reads[0].answer({ ...LOCAL_X });
  assert.strictEqual(p.base.agentByName('bob').model, 'lmstudio/local-x', 'the stale state landed in the record');
  assert.deepStrictEqual(p.calls, [], 'not sent on the stale state');
  assert.strictEqual(reads.length, 3, 'one final reload after everything settled');
  await reads[2].answer({ ...SONNET }); await send;
  assert.deepStrictEqual(p.calls, [], 'nothing sent: the hub still has sonnet');
  assert.strictEqual(p.toasts[p.toasts.length - 1], NOT_SENT_MOB);
  assert.strictEqual(p.input.value, 'hello there');
});

test('phone: the final reload failing: Not sent (could not confirm)', async () => {
  for (const how of ['throws', 'returns false', 'agent missing']) {
    const p = phone();
    p.queue('lmstudio/local-x'); await tick();
    const send = p.f.sendMessage(); await tick();
    p.base.hubList = how === 'throws' ? async () => { throw new Error('offline'); } : how === 'returns false' ? async () => false : async () => [];
    await p.gates[0].release(true); await send;
    assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], `nothing sent (${how})`);
    assert.strictEqual(p.toasts[p.toasts.length - 1], UNCONFIRMED_MOB);
    assert.strictEqual(p.input.value, 'hello there');
  }
});

test('phone: a change queued during the final reload is waited for and reloaded again; the message goes once', async () => {
  const p = phone();
  const reads = phoneHeldReads(p);
  p.queue('lmstudio/local-x'); await tick();
  p.f.sendMessage(); await tick();
  await p.gates[0].release(true);
  assert.strictEqual(reads.length, 1, 'the final reload is out');
  p.queue('lmstudio/local-y'); await tick();
  await reads[0].answer({ ...LOCAL_X });
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/agents/bob/model'], 'waits for the new change');
  assert.strictEqual(reads.length, 1);
  await p.gates[1].release(true);
  assert.strictEqual(reads.length, 2, 'reloaded again');
  await reads[1].answer({ model: 'lmstudio/local-y', autoModel: false });
  assert.strictEqual(streams(p.calls), 1, 'sent exactly once');
  assert.strictEqual(p.calls[p.calls.length - 1], 'POST /api/chat/stream');
});

test('phone: the normal path sends exactly once after one final reload', async () => {
  const p = phone();
  let reads = 0; p.base.hubList = async () => { reads++; return p.base.agents.map(a => ({ ...a })); };
  p.queue('lmstudio/local-x'); await tick();
  p.f.sendMessage(); await tick();
  await p.gates[0].release(true);
  assert.strictEqual(reads, 1, 'one final reload');
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream']);
});

test('phone: a chat switch while the final reload is out sends nothing', async () => {
  const p = phone();
  const reads = phoneHeldReads(p);
  p.queue('lmstudio/local-x'); await tick();
  const send = p.f.sendMessage(); await tick();
  await p.gates[0].release(true);
  assert.strictEqual(reads.length, 1);
  p.base.draftGen++; p.base.releaseSendWait(); await send;
  assert.strictEqual(p.toasts[p.toasts.length - 1], 'Not sent: you switched chats.');
  await reads[0].answer({ ...LOCAL_X });
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model']);
});

// ── Each waiting send has its own line and Cancel (desktop), the phone's way to cancel survives another toast, voice words of a
// chat closed during the wait are kept, and the final read-back has a time limit (MODEL_READBACK_MS, shortened here) ──
const NOTE_APP = 'Switching Alice to local-x… your message goes as soon as the switch is saved.';

test('desktop: a voice wait and a typed wait each have their own line and Cancel; cancelling one leaves the other\'s Cancel working', async () => {
  const d = desktop();
  d.input.value = 'typed words';
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, 'spoken words'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  assert.deepStrictEqual(d.area.lines(), [NOTE_APP, NOTE_APP], 'one line per waiting send');
  const voiceCancel = d.area.cancelOf(0), typedCancel = d.area.cancelOf(1);
  assert.ok(voiceCancel && typedCancel && voiceCancel !== typedCancel, 'each line has its own Cancel');
  voiceCancel.onclick(); await tick();
  assert.strictEqual(heard(), 'model not switched', 'the voice send ended');
  assert.deepStrictEqual(d.area.lines(), [CANCEL_APP, NOTE_APP], 'the voice wait\'s own line became its Not sent line; the typed wait\'s line stays');
  assert.strictEqual(d.chats.c1.sendWaiting, true, 'the typed send still waits');
  assert.ok(d.area.cancelOf(1), 'the typed wait still has its Cancel');
  d.area.cancelOf(1).onclick(); await tick();
  assert.strictEqual(d.chats.c1.sendWaiting, false);
  assert.strictEqual(d.input.readOnly, false);
  assert.deepStrictEqual(d.area.lines(), [CANCEL_APP, CANCEL_APP]);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing posted');
  await sleep(260); await tick();   // the spoken words waited for the typed send to end (checked every 200 ms)
  assert.strictEqual(d.input.value, 'typed words spoken words', 'the spoken words went into the box after the typed ones');
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'the save finishing later sends nothing');
});

test('desktop: a wait ending (its time limit) leaves the other wait\'s line and Cancel; that one then goes on the save', async () => {
  const d = desktop();
  d.input.value = 'typed words';
  d.queue('lmstudio/local-x'); await tick();
  d.base.MODEL_WAIT_MS = 40;   // the voice wait's limit
  const heard = voiceSend(d, 'spoken words'); await tick();
  d.base.MODEL_WAIT_MS = 120000;   // the typed wait's limit
  d.f.sendSoloMessage('c1'); await tick();
  await sleep(80); await tick();
  assert.strictEqual(heard(), 'model not switched', 'the voice wait timed out');
  assert.deepStrictEqual(d.area.lines(), [TIMEOUT_LINE, NOTE_APP], 'only the voice wait\'s line changed');
  assert.ok(d.area.cancelOf(1), 'the typed wait keeps its Cancel');
  assert.strictEqual(d.chats.c1.sendWaiting, true);
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'the typed message goes after the save');
  assert.strictEqual(d.bodies[0].message, 'typed words', 'the typed message goes without the spoken words');
  assert.deepStrictEqual(d.area.lines(), [], 'the typed wait\'s line went; the voice wait\'s result line went with the send that went through');
  await sleep(260); await tick();
  assert.strictEqual(d.input.value, 'spoken words', 'the spoken words are in the box after the typed message went');
});

test('desktop: a voice wait cancelled while a typed wait is on: the typed message goes without the spoken words, which go in the box afterwards', async () => {
  const d = desktop();
  d.input.value = 'typed words';
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, 'spoken words'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  d.area.cancelOf(0).onclick(); await tick();
  assert.strictEqual(heard(), 'model not switched', 'the voice send ended');
  assert.strictEqual(d.input.value, 'typed words', 'the box is not touched while the typed send waits');
  await sleep(250); await tick();
  assert.strictEqual(d.input.value, 'typed words', 'still untouched (the typed send still waits)');
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
  assert.strictEqual(d.bodies.length, 1);
  assert.strictEqual(d.bodies[0].message, 'typed words', 'no spoken words in the typed message');
  await sleep(260); await tick();
  assert.strictEqual(d.input.value, 'spoken words', 'the spoken words are in the box afterwards');
});

test('desktop: a voice wait cancelled while a typed wait is on, then the chat closed: the spoken words are kept for the account', async () => {
  const d = desktop();
  d.base.window = signedIn('u1');
  d.input.value = 'typed words';
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, 'spoken words'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  d.area.cancelOf(0).onclick(); await tick();
  assert.strictEqual(heard(), 'model not switched');
  assert.strictEqual(d.input.value, 'typed words', 'the box is not touched while the typed send waits');
  delete d.chats.c1;
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing posted');
  await sleep(260); await tick();
  assert.strictEqual(d.store.getItem(voiceKey('u1', 'alice')), 'spoken words', 'kept under the account key');
  assert.strictEqual(d.input.value, 'typed words', 'not put in the closed chat\'s box');
  assert.strictEqual(d.toasts[d.toasts.length - 1], KEPT_TOAST);
});

test('desktop: a voice wait cancelled while a typed wait is on, and the words\' time limit runs out while the typed send still waits: kept for the account, never put in the box', async (t) => {
  const d = desktop();
  t.after(() => { const c = d.area.cancelOf(1); if (c && d.chats.c1 && d.chats.c1.sendWaiting) c.onclick(); });   // a failed assert leaves no 120 s timer running
  d.base.window = signedIn('u1');
  d.input.value = 'typed words';
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, 'spoken words'); await tick();
  d.f.sendSoloMessage('c1'); await tick();   // the typed wait's own limit (120 s) is set now
  // The words' limit is Date.now() + MODEL_WAIT_MS + 30 s, taken when the voice wait ends: -30 s makes it already past.
  d.base.MODEL_WAIT_MS = -30000;
  d.area.cancelOf(0).onclick(); await tick();
  d.base.MODEL_WAIT_MS = 120000;
  assert.strictEqual(heard(), 'model not switched', 'the voice send ended');
  assert.strictEqual(d.chats.c1.sendWaiting, true, 'the typed send still waits');
  await sleep(260); await tick();   // the first 200 ms check: the typed send still waits and the limit has run out
  assert.strictEqual(d.chats.c1.sendWaiting, true, 'the typed send still waited when the limit ran out');
  assert.strictEqual(d.input.value, 'typed words', 'the spoken words were not put in the box the typed send reads');
  assert.strictEqual(d.store.getItem(voiceKey('u1', 'alice')), 'spoken words', 'kept under the account key');
  assert.strictEqual(d.toasts[d.toasts.length - 1], KEPT_TOAST);
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'the typed message goes after the save');
  assert.strictEqual(d.bodies.length, 1);
  assert.strictEqual(d.bodies[0].message, 'typed words', 'the typed message does not contain the spoken words');
  await sleep(260); await tick();
  assert.ok(!String(d.input.value).includes('spoken words'), 'the spoken words never go into the box later either');
  assert.strictEqual(d.store.getItem(voiceKey('u1', 'alice')), 'spoken words', 'still kept, once');
});

test('phone: another toast during the wait does not take the way to cancel away (the waiting bar keeps its Cancel)', async () => {
  const p = phone();
  p.queue('lmstudio/local-x'); await tick();
  const send = p.f.sendMessage(); await tick();
  p.base.toast('Something else happened');   // another notice replaces whatever the toast showed
  await tick();
  assert.ok(p.bar(), 'the waiting bar is still there');
  assert.strictEqual(p.bar().text, 'Switching Bob to local-x… your message goes as soon as the switch is saved.');
  assert.ok(p.bar().cancel, 'with its Cancel');
  p.bar().cancel.onclick(); await send;
  assert.strictEqual(p.toasts[p.toasts.length - 1], CANCEL_MOB);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model']);
  assert.strictEqual(p.input.value, 'hello there');
  assert.strictEqual(p.bar(), null);
});

const KEPT_TOAST = "Your spoken words were kept: they go back into Alice's message box when you open that chat again.";
test('desktop: voice words of a chat closed during the wait are kept for its agent in localStorage (added after earlier ones, never cut)', async () => {
  const d = desktop();
  d.base.window = signedIn('u1');
  d.store.setItem(voiceKey('u1', 'alice'), 'earlier words');
  const long = 'x'.repeat(150) + ' ' + 'y'.repeat(149);   // 300 characters
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, long); await tick();
  delete d.chats.c1;
  await d.gates[0].release(true);
  assert.strictEqual(heard(), 'chat closed');
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing posted');
  assert.strictEqual(long.length, 300);
  assert.strictEqual(d.store.getItem(voiceKey('u1', 'alice')), 'earlier words ' + long, 'appended with a space, the 300 characters whole');
  assert.deepStrictEqual(d.toasts, [KEPT_TOAST]);
  assert.deepStrictEqual(d.area.lines(), [], 'its waiting line went');
});

test('desktop: no usable localStorage: the notice shows the closed chat\'s spoken words whole (no 200-character cut)', async () => {
  const d = desktop();
  d.base.window = signedIn('u1');
  d.base.localStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() {} };
  const long = 'z'.repeat(300);
  d.queue('lmstudio/local-x'); await tick();
  voiceSend(d, long); await tick();
  delete d.chats.c1;
  await d.gates[0].release(true);
  assert.deepStrictEqual(d.toasts, [`Your spoken words were not sent: Alice's chat closed before they were sent. What you said: ${long}`]);
});

// startSoloChat (with the real switchToChat) for an agent whose closed chat kept spoken words.
// kept: the words kept for account u1 (the one signed in unless opts.me says another; opts.me null: nobody known).
function reopenDesktop(kept, boxText = '', opts = {}) {
  const store = opts.store || memStore(kept === undefined ? {} : { [voiceKey('u1', 'alice')]: kept });
  const input = { value: boxText, events: [], dispatchEvent(e) { input.events.push(e.type); }, focus() {} };
  const status = [], chats = {};
  const base = {
    localStorage: store, chats, chatCounter: 0, AGENTS: [{ name: 'alice', display: 'Alice' }],
    document: { getElementById: (id) => (id === 'input-chat-1' ? input : id === 'empty-state' ? { style: {} } : null), querySelectorAll: () => [] },
    chatFileStatus: (id, t) => status.push(`${id}: ${t}`), modelTail: (m) => String(m || '').split('/').pop(), capName: (n) => n.charAt(0).toUpperCase() + n.slice(1),
    soloHistoryLoad: async () => {},
    window: 'me' in opts ? (opts.me == null ? {} : signedIn(opts.me)) : signedIn('u1'),
  };
  const f = load(fnApp, ['voiceDraftKey', 'voiceWordsToBox', 'voiceWordsRestore', 'switchToChat', 'startSoloChat'], base);
  return { f, base, store, input, status, chats };
}

test('desktop: opening that agent\'s chat again puts the kept spoken words into the box and clears the key', () => {
  const r = reopenDesktop('earlier words ' + 'w'.repeat(300));
  const id = r.f.startSoloChat('alice', 'claude-sdk/sonnet');
  assert.strictEqual(id, 'chat-1');
  assert.strictEqual(r.input.value, 'earlier words ' + 'w'.repeat(300), 'the words are in the box, whole');
  assert.deepStrictEqual(r.input.events, ['input'], 'an input event went');
  assert.strictEqual(r.store.getItem(voiceKey('u1', 'alice')), null, 'the key is gone');
  assert.deepStrictEqual(r.status, ['chat-1: Your spoken words from before were put back in the box.']);
  r.f.switchToChat('chat-1');
  assert.strictEqual(r.input.value, 'earlier words ' + 'w'.repeat(300), 'a second open adds nothing');
});

test('desktop: the kept spoken words go after text already in the box (a space between); no key, nothing changes', () => {
  const r = reopenDesktop('spoken words', 'typed');
  r.f.startSoloChat('alice', 'claude-sdk/sonnet');
  assert.strictEqual(r.input.value, 'typed spoken words');
  assert.strictEqual(r.store.getItem(voiceKey('u1', 'alice')), null);
  const r2 = reopenDesktop(undefined, 'typed');
  r2.f.startSoloChat('alice', 'claude-sdk/sonnet');
  assert.strictEqual(r2.input.value, 'typed');
  assert.deepStrictEqual(r2.status, []);
  assert.deepStrictEqual(r2.input.events, []);
});

test('desktop: a picture added during a voice wait (renderImagePreviews) keeps the wait line, and its Cancel still cancels', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, 'spoken words'); await tick();
  assert.deepStrictEqual(d.area.lines(), [NOTE_APP]);
  const line = d.area.kids[0], cancel = d.area.cancelOf(0);
  d.chats.c1.pendingImages.push('data:image/png;base64,AAAA');
  d.f.renderImagePreviews('c1');
  assert.match(d.area.innerHTML, /image-preview/, 'the picture is drawn');
  assert.deepStrictEqual(d.area.lines(), [NOTE_APP], 'the wait line is still there');
  assert.strictEqual(d.area.kids[0], line, 'the same element');
  assert.strictEqual(d.area.cancelOf(0), cancel, 'with the same Cancel');
  d.chats.c1.pendingImages.length = 0;
  d.f.renderImagePreviews('c1');   // the picture removed again: the line still stays
  assert.deepStrictEqual(d.area.lines(), [NOTE_APP]);
  cancel.onclick(); await tick();
  assert.strictEqual(heard(), 'model not switched', 'the Cancel ended the voice wait');
  assert.deepStrictEqual(d.area.lines(), [CANCEL_APP]);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing posted');
  assert.strictEqual(d.input.value, 'hello there spoken words', 'the words went into the box');
});

test('desktop: a final read-back with no answer within MODEL_READBACK_MS: Not sent (could not confirm), the composer kept', async () => {
  const d = desktop();
  d.base.MODEL_READBACK_MS = 30; d.base.MODEL_WAIT_MS = 2000;
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  let opts = null;
  d.base.agentStateFromHub = (a, o) => { opts = o; return new Promise(() => {}); };   // the hub never answers
  await d.gates[0].release(true);
  await sleep(80); await tick();
  assert.ok(opts && opts.signal instanceof AbortSignal, 'the request is given an abort signal');
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model'], 'nothing posted');
  assert.strictEqual(d.status[d.status.length - 1], UNCONFIRMED_APP);
  assert.strictEqual(d.input.value, 'hello there');
  assert.strictEqual(d.input.readOnly, false); assert.strictEqual(d.chats.c1.sendWaiting, false);
});

test('phone: a final reload with no answer within MODEL_READBACK_MS: Not sent (could not confirm), the composer kept', async () => {
  const p = phone();
  p.base.MODEL_READBACK_MS = 30; p.base.MODEL_WAIT_MS = 2000;
  p.queue('lmstudio/local-x'); await tick();
  const send = p.f.sendMessage(); await tick();
  p.base.hubList = () => new Promise(() => {});   // the hub never answers
  await p.gates[0].release(true);
  await sleep(80); await tick();
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'nothing posted');
  assert.strictEqual(p.toasts[p.toasts.length - 1], UNCONFIRMED_MOB);
  assert.strictEqual(p.input.value, 'hello there');
  assert.strictEqual(p.input.readOnly, false); assert.strictEqual(p.base.sendWaiting, false);
  assert.strictEqual(p.bar(), null);
  await send;
});

// ── R1: kept spoken words belong to the signed-in person (B1), the phone's read-back has no side effects (B2), finished result lines
// never outlive a later send (B3) ──
// A voice send of `words` whose chat closes while its switch waits; between (optional) runs while the send waits.
async function closedVoice(d, words, between) {
  d.queue('lmstudio/local-x'); await tick();
  const heard = voiceSend(d, words); await tick();
  if (between) between();
  delete d.chats.c1;
  await d.gates[0].release(true);
  return heard();
}

test('B1 desktop: kept words go under the account + agent key; another account opening that agent gets nothing; the same account gets them back', async () => {
  const d = desktop();
  d.base.window = signedIn('u1');
  assert.strictEqual(await closedVoice(d, 'my private words'), 'chat closed');
  assert.deepStrictEqual([...d.store.m.entries()], [[voiceKey('u1', 'alice'), 'my private words']], 'stored under u1 + alice only (no per-agent key)');
  assert.deepStrictEqual(d.toasts, [KEPT_TOAST]);
  const other = reopenDesktop(undefined, '', { store: d.store, me: 'u2' });
  other.f.startSoloChat('alice', 'claude-sdk/sonnet');
  assert.strictEqual(other.input.value, '', 'another account gets nothing');
  assert.deepStrictEqual(other.status, []);
  assert.strictEqual(d.store.getItem(voiceKey('u1', 'alice')), 'my private words', 'still kept for u1');
  const same = reopenDesktop(undefined, '', { store: d.store });
  same.f.startSoloChat('alice', 'claude-sdk/sonnet');
  assert.strictEqual(same.input.value, 'my private words', 'the same account gets them back');
  assert.strictEqual(d.store.getItem(voiceKey('u1', 'alice')), null, 'then the key goes');
});

test('B1 desktop: nobody known to be signed in: nothing is stored and the notice shows the words whole', async () => {
  const d = desktop();
  d.base.window = {};
  await closedVoice(d, 'unkept words');
  assert.strictEqual(d.store.m.size, 0, 'nothing stored');
  assert.deepStrictEqual(d.toasts, ["Your spoken words were not sent: Alice's chat closed before they were sent. What you said: unkept words"]);
});

test('B1 desktop: the account changed while the send waited: stored under the account that spoke, and the notice shows no words', async () => {
  const d = desktop();
  d.base.window = signedIn('u1');
  await closedVoice(d, 'words of u1', () => { d.base.window = signedIn('u2'); });
  assert.strictEqual(d.store.getItem(voiceKey('u1', 'alice')), 'words of u1', 'kept for the person who said them');
  assert.strictEqual(d.store.getItem(voiceKey('u2', 'alice')), null, 'nothing for the person signed in now');
  assert.deepStrictEqual(d.toasts, ['Your spoken words were kept for the person who said them.']);
  assert.ok(!d.toasts.some(t => t.includes('words of u1')), 'no words on screen');
});

test('B1 desktop: an old per-agent key (no account) is never restored and is removed when found', () => {
  const store = memStore({ 'hub-unsent-voice:alice': 'someone else\'s words' });
  const r = reopenDesktop(undefined, '', { store });
  r.f.startSoloChat('alice', 'claude-sdk/sonnet');
  assert.strictEqual(r.input.value, '', 'not restored');
  assert.deepStrictEqual(r.status, []);
  assert.strictEqual(store.getItem('hub-unsent-voice:alice'), null, 'removed');
});

test('B1 desktop: restore is skipped while that chat has a typed send waiting (the words stay kept)', () => {
  const store = memStore({ [voiceKey('u1', 'alice')]: 'kept words' });
  const input = { value: 'typed', dispatchEvent() {} };
  const chats = { c1: { id: 'c1', agent: 'alice', sendWaiting: true } };
  const status = [];
  const base = { localStorage: store, chats, window: signedIn('u1'), chatFileStatus: (id, t) => status.push(t),
    document: { getElementById: (id) => (id === 'input-c1' ? input : null) } };
  const f = load(fnApp, ['voiceDraftKey', 'voiceWordsToBox', 'voiceWordsRestore'], base);
  f.voiceWordsRestore('c1');
  assert.strictEqual(input.value, 'typed', 'the box is untouched while the send waits');
  assert.strictEqual(store.getItem(voiceKey('u1', 'alice')), 'kept words', 'the words stay kept');
  chats.c1.sendWaiting = false;
  f.voiceWordsRestore('c1');
  assert.strictEqual(input.value, 'typed kept words', 'restored once nothing waits');
  assert.strictEqual(store.getItem(voiceKey('u1', 'alice')), null);
});

test('B1 desktop: signOut and signOutEverywhere remove every hub-unsent-voice key (and the signed-out page load does too)', async () => {
  for (const fn of ['signOut', 'signOutEverywhere']) {
    const store = memStore({ [voiceKey('u1', 'alice')]: 'a', [voiceKey('u2', 'bob')]: 'b', 'hub-unsent-voice:alice': 'legacy', 'other-key': 'stays' });
    const base = { localStorage: store, location: { href: '' }, fetch: async () => ({ ok: true }), confirm: () => true, confirmCard: async () => true, authPost: async () => ({}) };
    const f = load(fnApp, ['voiceDraftForgetAll', 'signOut', 'signOutEverywhere'], base);
    await f[fn]();
    assert.deepStrictEqual([...store.m.keys()], ['other-key'], `${fn}: every kept spoken word is gone, nothing else`);
    assert.strictEqual(base.location.href, '/login');
  }
  assert.match(app, /if \(window\.hubNoAccounts !== true\) \{ try \{ voiceDraftForgetAll\(\); \} catch/, 'the signed-out page load forgets them next to qomForgetAll');
});

test('B1 desktop: signed out while a voice send waits for a switch: its words are neither kept nor sent (the wait ending closed or go)', async () => {
  assert.match(app, /\n {4}var voiceDraftGeneration = 0;/, 'the page declares the generation the sandbox stands in for');
  for (const end of ['closed', 'go']) {
    const d = desktop();
    d.base.window = signedIn('u1');
    d.queue('lmstudio/local-x'); await tick();
    const heard = voiceSend(d, 'secret spoken words'); await tick();
    assert.deepStrictEqual(d.area.lines(), [NOTE_APP], `${end}: the send waits`);
    d.f.voiceDraftForgetAll();   // sign-out (signOut / signOutEverywhere call it before leaving the page)
    d.base.window = {};
    if (end === 'closed') delete d.chats.c1;
    await d.gates[0].release(true); await tick();
    assert.strictEqual(heard(), 'signed out', `${end}: the caller hears it was not sent`);
    assert.deepStrictEqual([...d.store.m.keys()].filter(k => k.startsWith('hub-unsent-voice')), [], `${end}: nothing kept under any hub-unsent-voice key`);
    assert.ok(!d.calls.includes('POST /api/chat/stream'), `${end}: nothing posted`);
    assert.deepStrictEqual(d.bodies, [], `${end}: no message body went`);
    assert.strictEqual(d.input.value, 'hello there', `${end}: no words put in the box`);
    assert.ok(!d.toasts.some(t => t.includes('secret spoken words')), `${end}: no notice shows the words`);
    assert.ok(!d.status.some(t => String(t).includes('secret spoken words')), `${end}: no line shows the words`);
  }
});

test('B2 phone: a read-back answering after the limit and after a newer refresh changes no agent record; the send is Not sent', async () => {
  const p = phone();
  p.base.MODEL_READBACK_MS = 30; p.base.MODEL_WAIT_MS = 2000;
  let answer;
  const late = new Promise(r => { answer = r; });
  // The hub's list answers late; a loadAgents (as the page's own reload) would write that late list into the shared agents.
  p.base.hubList = () => late;
  p.base.loadAgents = () => late.then(list => { p.base.agents = list; return true; });
  p.queue('lmstudio/local-x'); await tick();
  const send = p.f.sendMessage(); await tick();
  await p.gates[0].release(true);
  await sleep(80); await tick();
  assert.strictEqual(p.toasts[p.toasts.length - 1], UNCONFIRMED_MOB, 'Not sent: no answer within the limit');
  await send;
  p.base.agents = [{ name: 'bob', display: 'Bob', model: 'claude-sdk/opus', autoModel: false }];   // a newer refresh of the page's list
  answer([{ name: 'bob', model: 'lmstudio/local-x', autoModel: false }]); await tick();
  assert.strictEqual(p.base.agentByName('bob').model, 'claude-sdk/opus', 'the late read-back wrote nothing into the shared list');
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model'], 'nothing posted');
});

test('B3 desktop: a "Not sent" result line goes with renderImagePreviews; a running wait keeps its line and Cancel', async () => {
  const d = desktop();
  d.input.value = 'typed words';
  d.queue('lmstudio/local-x'); await tick();
  voiceSend(d, 'spoken words'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  d.area.cancelOf(0).onclick(); await tick();   // the voice wait ends: its line becomes "Not sent ..."
  assert.deepStrictEqual(d.area.lines(), [CANCEL_APP, NOTE_APP]);
  const running = d.area.kids[1], cancel = d.area.cancelOf(1);
  d.f.renderImagePreviews('c1');
  assert.deepStrictEqual(d.area.lines(), [NOTE_APP], 'the result line went; the running wait\'s line stayed');
  assert.strictEqual(d.area.kids[0], running); assert.strictEqual(d.area.cancelOf(0), cancel, 'with its Cancel');
  cancel.onclick(); await tick();
  assert.strictEqual(d.chats.c1.sendWaiting, false, 'that Cancel still works');
});

test('B3 desktop: a "Not sent" result line goes when a later send goes through', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  d.area.cancelOf(0).onclick(); await tick();
  assert.deepStrictEqual(d.area.lines(), [CANCEL_APP]);
  await d.gates[0].release(true);   // the switch saved later: nothing pending now
  d.f.sendSoloMessage('c1'); await tick(3);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream'], 'the later send went');
  assert.deepStrictEqual(d.area.lines(), [], 'the earlier result line is gone');
});
