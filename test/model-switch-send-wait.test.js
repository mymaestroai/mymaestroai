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

const QUEUE_APP = ['reserveModelChange', 'queueModelChange', 'modelChangePending', 'modelChangeSettled'];
const QUEUE_MOB = QUEUE_APP;

// ── Desktop ──
function desktop() {
  const calls = [], status = [];
  const input = { value: 'hello there', style: {}, placeholder: '', readOnly: false };
  const btn = { disabled: false };
  const chats = { c1: { id: 'c1', agent: 'alice', display: 'Alice', status: 'idle', messages: [], pendingImages: [] } };
  const gates = [];
  const base = {
    chats, agentStatus: {}, skipInterjectOnce: new Set(), pendingImages: [], tzSentAt: 0,
    document: { getElementById: (id) => (id === 'input-c1' ? input : id === 'send-c1' ? btn
      : id === 'image-preview-c1' ? { querySelector: () => (status.length && status[status.length - 1] ? { textContent: status[status.length - 1] } : null) } : null) },
    chatFileStatus: (id, t) => status.push(t),
    applyModelChange: async (chatId, chat, choice) => {
      await base.fetch(`/api/agents/${chat.agent}/model`, { method: 'POST', body: JSON.stringify({ model: choice }) });
      const g = gate(); gates.push(g); return g.p;
    },
    fetch: (url, o = {}) => { calls.push(`${o.method || 'GET'} ${url}`); return url === '/api/chat/stream' ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }); },
    setStatus: (id, s) => { chats[id].status = s; }, sendInterjection: async () => { calls.push('interjection'); },
    zoneHeader: () => ({}), appendMessageWithImages() {}, elapsedLabel: () => '',
  };
  const f = load(fnApp, [...QUEUE_APP, 'waitForModelChange', 'sendSoloMessage'], base);
  return { f, base, calls, status, input, btn, chats, gates, queue: (m) => f.queueModelChange('c1', m) };
}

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

test('desktop: a refused change still lets the waiting message go (on the model the hub kept)', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1'); await tick();
  await d.gates[0].fail(new Error('refused'));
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

test('desktop: a voice send never waits for a model change (it reads the box at once)', async () => {
  const d = desktop();
  d.queue('lmstudio/local-x'); await tick();
  d.f.sendSoloMessage('c1', 0, { voice: true }); await tick(3);
  assert.deepStrictEqual(d.calls, ['POST /api/agents/alice/model', 'POST /api/chat/stream']);
});

// ── Phone ──
function phone() {
  const calls = [], toasts = [];
  const input = { value: 'hello there', style: {}, readOnly: false };
  const btn = { disabled: false };
  const toastEl = { textContent: '', on: false, classList: { add() { toastEl.on = true; }, remove() { toastEl.on = false; } } };
  const gates = [];
  const els = { 'msg-input': input, 'send-btn': btn, toast: toastEl };
  const base = {
    current: 'bob', $: (id) => els[id] || null, draftGen: 0, sendWaiting: false, releaseSendWait: null, imagesPreparing: new Set(),
    toast: (t) => { toasts.push(t); toastEl.textContent = t; toastEl.on = true; },
    plusSheetShow() {}, displayName: (n) => (n === 'bob' ? 'Bob' : n), isBusy: () => false, ownTurnFor: () => false,
    streams: new Map(), reattaches: new Map(), live: {}, pendingImages: [],
    applyModelChange: async (name, choice) => {
      await base.api(`/api/agents/${name}/model`, { method: 'POST', body: JSON.stringify({ model: choice }) });
      const g = gate(); gates.push(g); return g.p;
    },
    api: (url, o = {}) => { calls.push(`${o.method || 'GET'} ${url}`); return url === '/api/chat/stream' ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }); },
    zoneHeader: () => ({}), voiceTakeDictated: () => false, newFeed: () => ({}), bubbleLive: () => false, readStream: async () => {},
    addUserBubble: () => ({ remove() {} }), addAssistantBubble: () => ({ el: { remove() {}, classList: { add() {} } }, body: {} }),
    voiceCall: null, stick: false, tzSentAt: 0, voiceAutoReadGen: 0,
  };
  const f = load(fnMob, [...QUEUE_MOB, 'waitForModelChange', 'sendMessage'], base);
  return { f, base, calls, toasts, toastEl, input, btn, gates, queue: (m) => f.queueModelChange('bob', m) };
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
  assert.strictEqual(p.toasts[0], 'Switching Bob to local-x… your message goes as soon as the switch is saved.');
  assert.strictEqual(p.input.readOnly, true); assert.strictEqual(p.btn.disabled, true);
  assert.strictEqual(p.base.sendWaiting, true);
  await p.f.sendMessage();   // a second press while one waits returns at once
  await p.gates[0].release(true);
  assert.deepStrictEqual(p.calls, ['POST /api/agents/bob/model', 'POST /api/chat/stream']);
  assert.strictEqual(p.input.value, '', 'the composer was read after the wait');
  assert.strictEqual(p.input.readOnly, false); assert.strictEqual(p.btn.disabled, false);
  assert.strictEqual(p.base.sendWaiting, false);
  assert.strictEqual(p.toastEl.on, false, 'the switching note is taken down');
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
