'use strict';
// A message sent while the hub restarts for an update: a held 202 stays shown as sent (no error, nothing back in the box, no stream);
// a send that fails at network level while the bar says "restarting" is kept in memory and goes again, once, in order, with the SAME
// client_id when the new boot id shows. The update bar sits below the red banner. A client that is on this computer but won't start
// is 'broken' and the next press installs it again. Names: owner, sam. No real program runs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('node:events');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('update-hold-pages-');
test.after(() => { fs.rmSync(ISO.root, { recursive: true, force: true }); });
const L = (n) => require(path.join(ISO.inst, 'lib', n));

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const between = (src, from, to) => { const a = src.indexOf(from); const b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, `markers ${from} .. ${to}`); return src.slice(a, b); };
const HELD = 'Your Maestro is restarting for an update. Your message will be sent as soon as it is back.';

const PAGES = {
  'app.js': (s) => between(s, 'const HUB_UPDATE_WORDS', 'let hubEventSource'),
  'mobile.js': (s) => between(s, 'const HUB_UPDATE_WORDS', 'let esLastEventAt'),
};

// ── the held answer (202) ──
test('both pages: a 202 held answer ends the send quietly: the words from the hub (or the same sentence), no stream, no text back in the box', () => {
  for (const [file, open, close] of [['app.js', 'if (response.status === 202 && !qomTurn) {', '        if (!response.ok && [502, 503, 504]'], ['mobile.js', '} else if (r.status === 202 && !(fallback && fallback.response)) {', '} else if (!r.ok && [502, 503, 504]']]) {
    const src = read(file);
    assert.ok(src.includes(`const HUB_HELD_WORDS = '${HELD}'`), file + ': the sentence');
    const a = src.indexOf(open); assert.ok(a > 0, file + ': the 202 branch');
    const branch = src.slice(a, src.indexOf(close, a));
    assert.match(branch, /held\.words/, file + ': the hub\'s own words');
    assert.match(branch, /HUB_HELD_WORDS/, file + ': the fallback sentence');
    assert.doesNotMatch(branch, /streamResponseSolo|readStream|response\.body|r\.body/, file + ': no stream is read for a 202');
    assert.doesNotMatch(branch, /input\.value\s*=|restored|saveDraft|Error\(/, file + ': nothing put back, no error');
    assert.doesNotMatch(branch, /(messages|userEl|userMsgEl)[^;\n]*\.remove\(\)/, file + ': the person\'s message stays shown');
    assert.match(branch, /appendSystemNotice\(chatId|addNote\(words\)/, file + ': a system notice in that chat');
  }
});

// ── a send lost at network level while the bar says restarting ──
test('both pages: the solo send keeps a lost send only while the restarting bar shows, with the client_id it sent; a call is never kept', () => {
  const a = read('app.js'), m = read('mobile.js');
  for (const [src, who] of [[a, 'app.js'], [m, 'mobile.js']]) {
    assert.match(src, /client_id: sendClientId/, who + ': the first send carries its client_id');
    assert.match(src, /const canHold = \(\) => hubRestarting &&/, who);
    assert.match(src, /\[502, 503, 504\]\.includes\((response|r)\.status\) && canHold\(\)/, who + ': 502/503/504 while restarting');
    assert.match(src, /!(fetchAnswered|answered) && canHold\(\)/, who + ': fetch itself failed while restarting');
    assert.match(src, /hubKeepSend\(\{[^}]*client_id: sendClientId \}\)/, who + ': kept with the same client_id');
    assert.match(src, /hubRestarting = true; hubUpdateWaitForBoot\(\)/, who + ': "restarting" turns the state on');
    assert.match(src, /hubRestarting = false;\s*\n\s*\}?\s*\n?\s*(\/\/|const HUB_HELD_WORDS)/, who + ': the bar going turns it off');
    assert.match(src, /if \(!current\(r\)\) return;|hubResendKept\(\)/, who);
  }
  assert.match(a, /canHold = \(\) => hubRestarting && !qomTurn && !voiceSend;/, 'a call (voice) never resends');
  assert.match(m, /!\(fallback && \(fallback\.response \|\| fallback\.voice\)\)/, 'a call never resends (phone)');
  // the resend has its own small sender (not the waiting-message machinery): same client_id, queue_behind_consult, expect_user from keep time
  for (const [src, who] of [[a, 'app.js'], [m, 'mobile.js']]) {
    const kept = between(src, 'const HUB_HELD_WORDS', 'function hubUpdateWaitForBoot');
    assert.match(kept, /async function hubSendKept\(k\)/, who + ': the sender');
    assert.match(kept, /client_id: k\.client_id/, who);
    assert.match(kept, /queue_behind_consult: true/, who);
    assert.match(kept, /expect_user: String\(k\.user\)/, who + ': the account captured when it was kept');
    assert.match(kept, /function hubKeepSend\(item\) \{ item\.user = qomUser\(\);/, who + ': captured in hubKeepSend');
    assert.match(kept, /\.\.\.zoneHeader\(\)/, who + ': the zone header as the normal send');
    assert.doesNotMatch(kept, /qomRun|qomWait|qomEnqueue|hubResendOne/, who + ': not through the waiting-message machinery (it treats a 202 as an open stream)');
    assert.doesNotMatch(kept, /input\.value\s*=|saveDraft/, who + ': never back in the box');
  }
  assert.doesNotMatch(a + m, /hubResendOne/, 'the old resend is gone');
  // not kept across a reload: no storage near the kept list
  for (const f of Object.keys(PAGES)) assert.doesNotMatch(PAGES[f](read(f)), /localStorage|sessionStorage|qomKeep/, f + ': memory only');
});

const enc = new TextEncoder();
// A fake chat answer. kind: 202 | 'turn' (200, the turn's data) | 'already' (200, already_sent) | 'foreign' (200, the 409 error event) | a status number | 'net' (fetch throws).
function answer(kind, { hold = null } = {}) {
  if (kind === 'net') throw new TypeError('Failed to fetch');
  if (kind === 202) return { status: 202, ok: true, json: async () => ({ held: true, id: 'ij-1', words: 'held words' }) };
  if (typeof kind === 'number') return { status: kind, ok: kind < 300, json: async () => ({ error: kind === 409 ? 'Agent is busy; use interject or wait for the current turn.' : 'x' }) };
  if (kind === 'nobody') return { status: 200, ok: true };
  const lines = {
    turn: ['data: {"type":"turn_start"}\n\n', 'data: {"type":"text","text":"hi"}\n\n'],
    already: ['data: {"type":"already_sent","client_id":"x"}\n\n'],
    replaced: ['data: {"type":"replaced","client_id":"x"}\n\n'],
    foreign: ['data: {"type":"error","error":"Signed in as someone else: this message was not sent.","status":409}\n\n'],
    queuedEof: ['data: {"type":"queued","position":1}\n\n', ': ping\n\n'],   // waits, then the stream just ends
    emptyEof: [],
    queuedThenTurn: ['data: {"type":"queued","position":1}\n\n', 'data: {"type":"turn_start"}'],   // the turn's first data, its newline never came
    sse429: ['data: {"type":"error","error":"Too many requests","status":429}\n\n'],
    sse401: ['data: {"type":"error","error":"unauthorized","status":401}\n\n'],
    sse403: ['data: {"type":"error","error":"Forbidden","status":403}\n\n'],
  }[kind];
  const chunks = lines.map(l => enc.encode(l));
  const reader = { cancelled: false, read: async () => { if (chunks.length) return { done: false, value: chunks.shift() }; if (hold) await hold; return { done: true }; }, cancel() { this.cancelled = true; } };
  return { status: 200, ok: true, body: { getReader: () => reader }, reader };
}

function makeEnv(file, { health = [], banners = {}, chat = [], onScreen = { c1: true, c2: true }, user = 'owner', current = 'owner', guard = false } = {}) {
  const body = { children: [], prepend(el) { this.children.unshift(el); el.parent = this; } };
  const makeEl = () => ({ id: '', text: '', attrs: {}, style: {}, setAttribute(k, v) { this.attrs[k] = v; }, set textContent(v) { this.text = v; }, get textContent() { return this.text; }, remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; } });
  const timers = [];
  const queue = health.slice();
  const answers = chat.slice();
  const posts = [];     // what the kept-message sender posted, in order
  const notices = [];   // [where, words]
  const shown = [];     // re-attach / re-read calls
  const waits = [];     // the retry pauses asked for: { ms, fn }
  const ctx = {
    window: { __hubBoot: 'boot-A' },
    document: {
      body,
      createElement: () => makeEl(),
      getElementById: (id) => banners[id] || (/^messages-/.test(id) && onScreen[id.slice(9)] ? { id } : null),
      querySelectorAll: () => [],
    },
    fetch: async (url, opts) => {
      if (url === '/api/health') { const next = queue.length > 1 ? queue.shift() : queue[0]; return { ok: true, json: async () => next }; }
      posts.push({ url, opts, body: JSON.parse(opts.body) });
      const next = answers.length ? answers.shift() : 202;
      return typeof next === 'function' ? next() : answer(next);
    },
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval: (id) => { timers[id - 1] = null; },
    setTimeout: (fn, ms) => { if (typeof fn === 'function' && ms >= 2000) waits.push({ ms, fn }); return 0; }, clearTimeout: () => {},
    TextDecoder,
    qomUser: () => ctx.__user, __user: user,
    zoneHeader: () => ({ 'X-Hub-Time-Zone': 'America/New_York' }),
    findSoloChat: (agent) => ({ owner: { id: 'c1', agent: 'owner' }, sam: { id: 'c2', agent: 'sam' } })[agent] || null,
    appendSystemNotice: (chatId, words) => notices.push([chatId, words]),
    hubToast: (words) => notices.push(['toast', words]),
    addNote: (words) => notices.push(['note', words]),
    toast: (words) => notices.push(['toast', words]),
    reattachIfIdle: (agent) => shown.push(['reattach', agent]),
    rereadHistory: (agent) => shown.push(['reread', agent]),
    current,
    Date, String, Array, Promise, Math, Number, JSON, Set,
  };
  ctx.api = (p, o) => ctx.fetch(p, o);   // the phone's own fetch wrapper
  const navigations = [];   // trips to the sign-in page
  if (guard) {   // the pages' own 401 handling: the desktop's session guard wraps window.fetch (the plain one stays as hubPlainFetch); the phone's api() navigates
    const raw = ctx.fetch;
    const guarded = async (p, o) => { const r = await raw(p, o); if (r && r.status === 401) navigations.push(p); return r; };
    if (file === 'app.js') { ctx.window.hubPlainFetch = raw; ctx.fetch = guarded; } else ctx.api = guarded;
  }
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(between(read(file), 'function qomScan(buffer)', '// This waiting message is over'), ctx);   // the page's own SSE scanner
  const run = vm.runInContext(`(function () { ${PAGES[file](read(file))}\nreturn { onEvent: hubUpdateOnEvent, keep: hubKeepSend, resend: hubResendKept, restarting: () => hubRestarting, draft: hubDraftExists, kept: () => hubKept.length, list: () => hubKept, bar: () => hubUpdateBarEl }; })`, ctx);
  const api = run();
  return { ...api, ctx, posts, notices, shown, waits, body, timers, navigations, tick: async () => { const t = timers.filter(Boolean).pop(); if (t) await t(); }, fire: async () => { const w = waits.shift(); w.fn(); await flush(); return w.ms; } };
}

for (const file of Object.keys(PAGES)) {
  const item = (n, extra = {}) => ({ chatId: n === 2 ? 'c2' : 'c1', agent: n === 2 ? 'sam' : 'owner', message: `message ${n}`, images: n === 1 ? ['data:image/png;base64,AAAA'] : [], userEl: { n }, ts: n, client_id: `id-${n}`, ...extra });

  test(`${file}: kept messages go again, in order, with the same client_id and the account that wrote them, when the NEW boot id shows; not before`, async () => {
    const e = makeEnv(file, { health: [{ bootId: 'boot-A' }, { bootId: 'boot-B' }], chat: [202, 'turn'] });
    assert.strictEqual(e.restarting(), false, 'not restarting yet');
    e.onEvent({ phase: 'updating', what: 'claude' });
    assert.strictEqual(e.restarting(), false, 'the "updating" bar alone keeps nothing');
    e.onEvent({ phase: 'restarting', what: 'claude' });
    assert.strictEqual(e.restarting(), true);
    await new Promise(r => setImmediate(r));
    e.keep(item(1)); e.keep(item(2));
    assert.deepStrictEqual(Array.from(e.list(), k => k.user), ['owner', 'owner'], 'expect_user captured when kept');
    e.ctx.__user = 'someone-new';   // whoever is signed in at resend time does not matter
    assert.strictEqual(e.kept(), 2);
    assert.strictEqual(e.draft(), true, 'a kept message blocks the page reload that would lose it');
    await e.tick();   // the old process still answers
    assert.deepStrictEqual(e.posts, [], 'nothing before the new boot id');
    await e.tick();   // boot-B
    await flush();
    assert.strictEqual(e.bar(), null, 'the bar goes');
    assert.strictEqual(e.restarting(), false);
    assert.deepStrictEqual(e.posts.map(p => [p.url, p.body.agent, p.body.message, p.body.client_id, p.body.expect_user, p.body.queue_behind_consult]), [['/api/chat/stream', 'owner', 'message 1', 'id-1', 'owner', true], ['/api/chat/stream', 'sam', 'message 2', 'id-2', 'owner', true]], 'in order, same ids, the keeping account');
    assert.deepStrictEqual(Array.from(e.posts[0].body.images), ['data:image/png;base64,AAAA'], 'with its pictures');
    assert.strictEqual(e.posts[0].opts.method, 'POST');
    assert.strictEqual(e.posts[0].opts.headers['X-Hub-Time-Zone'], 'America/New_York', 'the zone header');
    if (file === 'app.js') assert.strictEqual(e.posts[0].opts.credentials, 'include');
    assert.strictEqual(e.kept(), 0, '202 and 200 both acknowledge: the list is empty');
    assert.strictEqual(e.draft(), false);
    assert.deepStrictEqual(e.notices, [], 'no notice');
    await e.tick(); await flush();
    assert.strictEqual(e.posts.length, 2, 'never sent twice');
  });

  test(`${file}: one agent's kept messages go one at a time; each leaves the list only when acknowledged`, async () => {
    let release, open;
    const opened = new Promise(r => { open = r; });
    const pending = new Promise(r => { release = r; });
    let endTurn;
    const turnOver = new Promise(r => { endTurn = r; });
    const e = makeEnv(file, { chat: [() => { open(); return pending; }, 'already'] });
    e.keep(item(1)); e.keep(item(3, { agent: 'owner', chatId: 'c1' }));
    e.resend(); e.resend();   // a second call does not start a second sender
    await opened; await flush();
    assert.strictEqual(e.posts.length, 1, 'the second waits for the first');
    assert.strictEqual(e.kept(), 2, 'not acknowledged yet: still kept');
    assert.strictEqual(e.draft(), true);
    release(answer('turn', { hold: turnOver }));
    await flush();
    assert.strictEqual(e.kept(), 1, 'the turn began: acknowledged, left the list');
    assert.ok(e.shown.some(s => s[0] === 'reattach' && s[1] === 'owner'), 'on screen: the running turn is followed');
    assert.strictEqual(e.posts.length, 1, 'the next goes after that turn');
    endTurn(); await flush();
    assert.deepStrictEqual(e.posts.map(p => p.body.client_id), ['id-1', 'id-3']);
    assert.strictEqual(e.kept(), 0, 'already_sent acknowledges too');
  });

  test(`${file}: no answer or a 5xx keeps it and tries again after 2 s, 4 s ... (at most 30 s); a busy 409 tries again too`, async () => {
    const e = makeEnv(file, { chat: ['net', 503, 502, 409, 500, 504, 500, 'net', 202] });
    e.keep(item(1));
    e.resend(); await flush();
    const pauses = [];
    for (let i = 0; i < 8; i++) {
      assert.strictEqual(e.kept(), 1, 'still kept after a failure');
      assert.strictEqual(e.draft(), true);
      assert.strictEqual(e.waits.length, 1, 'one pause before the next try');
      pauses.push(await e.fire());
    }
    assert.deepStrictEqual(pauses, [2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
    assert.strictEqual(e.posts.length, 9);
    assert.ok(e.posts.every(p => p.body.client_id === 'id-1'), 'the same client_id every time');
    assert.strictEqual(e.kept(), 0, 'acknowledged at last');
    assert.strictEqual(e.waits.length, 0, 'no more tries');
  });

  test(`${file}: a closed or hidden chat still sends, by the agent it was written to`, async () => {
    const e = makeEnv(file, { chat: ['turn'], onScreen: {}, current: 'someone-else' });
    e.keep(item(2));
    e.resend(); await flush();
    assert.deepStrictEqual(e.posts.map(p => p.body.agent), ['sam']);
    assert.strictEqual(e.kept(), 0);
    assert.deepStrictEqual(e.shown, [], 'not on screen: nothing to follow; its history shows the reply');
  });

  test(`${file}: "Signed in as someone else" drops it with a notice in that chat; nothing goes back in the box`, async () => {
    const e = makeEnv(file, { chat: ['foreign'] });
    e.keep(item(1));
    e.resend(); await flush();
    assert.strictEqual(e.kept(), 0, 'dropped');
    assert.strictEqual(e.waits.length, 0, 'not tried again');
    const where = file === 'app.js' ? 'c1' : 'note';
    assert.deepStrictEqual(e.notices, [[where, 'This message was not sent: a different account is signed in now.']]);
    const f = makeEnv(file, { chat: [() => ({ status: 409, ok: false, json: async () => ({ error: 'Signed in as someone else: this message was not sent.' }) })], onScreen: {}, current: 'sam' });
    f.keep(item(1));
    f.resend(); await flush();
    assert.strictEqual(f.kept(), 0);
    assert.deepStrictEqual(f.notices, [['toast', 'This message was not sent: a different account is signed in now.']], 'a chat not on screen: a toast');
  });

  test(`${file}: a stream that ends before the hub took it (only 'queued', nothing, or no body) is NOT an acknowledgement: tried again with the same client_id`, async () => {
    const e = makeEnv(file, { chat: ['queuedEof', 'emptyEof', 'nobody', 'turn'] });
    e.keep(item(1));
    e.resend(); await flush();
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(e.kept(), 1, `still kept after answer ${i + 1}`);
      assert.strictEqual(e.waits.length, 1, 'a pause before the next try');
      await e.fire();
    }
    assert.strictEqual(e.posts.length, 4);
    assert.ok(e.posts.every(p => p.body.client_id === 'id-1'), 'the same client_id every time');
    assert.strictEqual(e.kept(), 0, "the turn's first data acknowledges");
    assert.deepStrictEqual(e.notices, [], 'no notice');
  });

  test(`${file}: acknowledged by a 202, already_sent, replaced, or the turn's first data (also a last line without its newline after 'queued')`, async () => {
    for (const kind of [202, 'already', 'replaced', 'turn', 'queuedThenTurn']) {
      const e = makeEnv(file, { chat: [kind] });
      e.keep(item(1));
      e.resend(); await flush();
      assert.strictEqual(e.kept(), 0, `${kind}: acknowledged`);
      assert.strictEqual(e.waits.length, 0, `${kind}: not tried again`);
      assert.strictEqual(e.posts.length, 1, `${kind}: sent once`);
      assert.deepStrictEqual(e.notices, [], `${kind}: no notice`);
    }
  });

  test(`${file}: a 429 (as the answer or as the stream's error) is tried again with the backoff, not dropped; a 403 is dropped`, async () => {
    const e = makeEnv(file, { chat: [429, 'sse429', 202] });
    e.keep(item(1));
    e.resend(); await flush();
    const pauses = [];
    for (let i = 0; i < 2; i++) { assert.strictEqual(e.kept(), 1, 'still kept'); pauses.push(await e.fire()); }
    assert.deepStrictEqual(pauses, [2000, 4000]);
    assert.strictEqual(e.posts.length, 3);
    assert.ok(e.posts.every(p => p.body.client_id === 'id-1'));
    assert.strictEqual(e.kept(), 0);
    assert.deepStrictEqual(e.notices, [], 'no notice for a 429');
    for (const kind of [403, 'sse403']) {
      const f = makeEnv(file, { chat: [kind] });
      f.keep(item(1));
      f.resend(); await flush();
      assert.strictEqual(f.kept(), 0, `${kind}: dropped`);
      assert.strictEqual(f.waits.length, 0, `${kind}: not tried again`);
      assert.strictEqual(f.notices.length, 1, `${kind}: one notice`);
      assert.match(f.notices[0][1], /^This message was not sent: /);
    }
  });

  test(`${file}: a 401 keeps it and tries again (no trip to the sign-in page), with ONE notice; signing in again sends it`, async () => {
    const e = makeEnv(file, { chat: [401, 'sse401', 401, 'turn'], guard: true });
    e.keep(item(1));
    e.resend(); await flush();
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(e.kept(), 1, `still kept after 401 #${i + 1}`);
      assert.strictEqual(e.waits.length, 1, 'tried again after a pause');
      await e.fire();
    }
    assert.strictEqual(e.posts.length, 4);
    assert.ok(e.posts.every(p => p.body.client_id === 'id-1'));
    assert.strictEqual(e.kept(), 0, 'signed in again: sent');
    assert.deepStrictEqual(e.navigations, [], 'the page stays: no sign-in redirect from the resend');
    const where = file === 'app.js' ? 'c1' : 'note';
    assert.deepStrictEqual(e.notices, [[where, 'Your Maestro is back, but you need to sign in again to send your message.']], 'the notice once');
    if (file === 'mobile.js') assert.strictEqual(e.posts[0].opts.credentials, 'include', 'plain fetch with the same credentials');
    // the harness's guard does navigate for other callers
    const g = makeEnv(file, { chat: [401], guard: true });
    await (file === 'app.js' ? g.ctx.fetch : g.ctx.api)('/api/chat/stream', { body: '{}' });
    assert.deepStrictEqual(g.navigations, ['/api/chat/stream'], 'the guard in the harness works');
  });

  test(`${file}: a send after the restart is over is not kept (the bar is gone)`, async () => {
    const e = makeEnv(file, { health: [{ bootId: 'boot-B' }] });
    e.onEvent({ phase: 'restarting', what: 'claude' });
    await new Promise(r => setImmediate(r));
    await e.tick();
    assert.strictEqual(e.restarting(), false);
  });
}

// ── the bar sits below the red banner ──
test('phone: the update bar is placed under the red review banner (and the two-factor bar), never over it', () => {
  const banner = { hidden: false, getBoundingClientRect: () => ({ top: 20, bottom: 66.4, height: 46.4 }) };
  const e = makeEnv('mobile.js', { health: [{ bootId: 'boot-A' }], banners: { 'review-banner': banner } });
  e.onEvent({ phase: 'updating', what: 'claude' });
  assert.strictEqual(e.bar().style.top, '67px', 'just under the banner');
  banner.hidden = true;
  e.onEvent({ phase: 'updating', what: 'codex' });
  assert.strictEqual(e.bar().style.top, '', 'no banner: the CSS top (under the notch)');
  banner.hidden = false; banner.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0 });
  e.onEvent({ phase: 'updating', what: 'claude' });
  assert.strictEqual(e.bar().style.top, '', 'a banner on a screen that is not shown has no height');
  const two = { hidden: false, getBoundingClientRect: () => ({ top: 70, bottom: 120, height: 50 }) };
  const f = makeEnv('mobile.js', { banners: { 'review-banner': { hidden: false, getBoundingClientRect: () => ({ top: 20, bottom: 66, height: 46 }) }, 'mm-2fa-reminder': two } });
  f.onEvent({ phase: 'updating', what: 'claude' });
  assert.strictEqual(f.bar().style.top, '120px', 'under both');
  const src = read('mobile.js');
  assert.match(src, /hubUpdatePlace\(\);\s*\/\/ a banner that appeared or changed height meanwhile/, 'placed again on every poll');
  assert.ok(read('mobile.html').includes('<div id="review-banner" role="status" hidden></div>'), 'the banner element');
  assert.match(read('mobile.html'), /#review-banner \{[^}]*background: var\(--health-notice-bg\)/, 'it is the red one');
});

test('desktop: the bar starts under the fixed notice stack (--banner-h, kept by layoutBanners)', () => {
  const css = read('index.html').match(/#hub-update-bar \{([^}]*)\}/)[1];
  assert.match(css, /position: fixed; top: var\(--banner-h, 0px\);/);
  const lb = between(read('app.js'), 'function layoutBanners()', 'window.addEventListener(\'resize\'');
  assert.match(lb, /'hub-review-banner'/);
  assert.match(lb, /setProperty\('--banner-h'/);
});

// ── installed but won't start ──
const WORDS_CLAUDE = "Claude isn't working on this computer yet. Start the sign-in again to fix it.";
const WORDS_CHATGPT = "ChatGPT isn't working on this computer yet. Start the sign-in again to fix it.";

test("WORDS.failed.broken is the one sentence for each client, and 'missing' no longer says Codex", () => {
  assert.strictEqual(L('claude-signin').WORDS.failed.broken, WORDS_CLAUDE);
  assert.strictEqual(L('codex-signin').WORDS.failed.broken, WORDS_CHATGPT);
  assert.doesNotMatch(L('codex-signin').WORDS.failed.missing, /Codex/);
});

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-claude-client.js');
function claudeEngine({ find, install, existing = () => null }) {
  const kids = [];
  let pid = 5000;
  const spawn = () => {
    const c = new EventEmitter();
    c.pid = ++pid; c.connected = true; c.sent = [];
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { written: [], write(s) { this.written.push(String(s)); } });
    c.send = (m, cb) => { c.sent.push(m); if (cb) cb(); return true; };
    c.disconnect = () => { c.connected = false; };
    kids.push(c);
    return c;
  };
  const si = L('claude-signin').createSignIn({
    spawn, env: () => ({}), findClient: find, installClient: install, existingClient: existing, resetCli: () => {}, drainWaitMs: 0,
    kill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); },
    authStatus: async () => ({ loggedIn: true }), verify: async () => ({ ok: true, state: 'ready' }),
  });
  return { si, kids };
}
const silentExit = (kid) => kid.emit('message', { op: 'result', code: 1 });   // the supervisor's report of a client that could not even start

test('Claude: a client that was found but cannot start is installed again in the SAME press, then the sign-in starts from the fresh copy', async () => {
  let installs = 0, finds = 0;
  const t = claudeEngine({ find: () => { finds++; return { bin: FIXTURE, source: 'test' }; }, install: async () => { installs++; return true; } });
  await t.si.start(); await flush();
  assert.strictEqual(t.kids.length, 1);
  assert.strictEqual(installs, 0, 'nothing installed before the client failed to start');
  silentExit(t.kids[0]); await flush();
  assert.strictEqual(installs, 1, 'it could not start: installed again');
  assert.strictEqual(t.kids.length, 2, 'and started again');
  t.kids[1].stdout.emit('data', 'visit: https://claude.com/cai/oauth/authorize?x=1 \n');
  assert.strictEqual(t.si.state().state, 'link', 'the press carried on');
  assert.strictEqual(finds, 2);
});

test("Claude: still not starting after the repair -> failed 'broken' with its sentence; a failed repair is 'broken' too, not 'missing'", async () => {
  let installs = 0;
  const a = claudeEngine({ find: () => ({ bin: FIXTURE }), install: async () => { installs++; return true; } });
  await a.si.start(); await flush();
  silentExit(a.kids[0]); await flush();
  silentExit(a.kids[1]); await flush();
  assert.strictEqual(installs, 1, 'repaired once per press, not in a loop');
  assert.deepStrictEqual([a.si.state().state, a.si.state().reason, a.si.state().message], ['failed', 'broken', WORDS_CLAUDE]);
  const b = claudeEngine({ find: () => ({ bin: FIXTURE }), install: async () => false });
  await b.si.start(); await flush();
  silentExit(b.kids[0]); await flush();
  assert.deepStrictEqual([b.si.state().state, b.si.state().reason], ['failed', 'broken']);
  // a client that talks and then fails is NOT broken: it keeps its own reason
  const c = claudeEngine({ find: () => ({ bin: FIXTURE }), install: async () => true });
  await c.si.start(); await flush();
  c.kids[0].stdout.emit('data', 'something printed\n');
  silentExit(c.kids[0]); await flush();
  assert.strictEqual(c.si.state().reason, 'error');
  // no client at all stays 'missing'
  const d = claudeEngine({ find: () => null, install: async () => false });
  await d.si.start(); await flush();
  assert.strictEqual(d.si.state().reason, 'missing');
});

function codexEngine({ find, install }) {
  const kids = [];
  const spawn = (bin) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 7000 + kids.length; c.bin = bin;
    kids.push(c);
    return c;
  };
  spawn.__fakeSpawn = true;
  const si = L('codex-signin').createSignIn({
    spawn, env: () => ({ PATH: '/x' }), findCodex: find, installCodex: install, kill: () => {}, setTimer: () => ({}), clearTimer: () => {},
    loginStatus: async () => ({ installed: true, loggedIn: true, mode: 'chatgpt' }),
  });
  return { si, kids };
}

test("ChatGPT: a client that was found but cannot start (its 'error') is installed again in the same press; still broken -> 'broken'", async () => {
  let installs = 0;
  const a = codexEngine({ find: () => '/old/codex', install: async () => { installs++; return { ok: true, bin: '/new/codex' }; } });
  a.si.start(); await flush();
  assert.strictEqual(a.kids[0].bin, '/old/codex');
  a.kids[0].emit('error', new Error('spawn ENOENT')); await flush();
  a.kids[0].emit('close', -2);   // Node says close after a failed spawn: ignored
  assert.strictEqual(installs, 1);
  assert.strictEqual(a.kids[1].bin, '/new/codex', 'started again from the fresh copy');
  assert.strictEqual(a.si.state().state, 'starting');
  a.kids[1].emit('error', new Error('spawn ENOENT')); await flush();
  assert.strictEqual(installs, 1, 'once per press');
  assert.deepStrictEqual([a.si.state().state, a.si.state().reason, a.si.state().message], ['failed', 'broken', WORDS_CHATGPT]);
  const b = codexEngine({ find: () => '/old/codex', install: async () => ({ ok: false, bin: null }) });
  b.si.start(); await flush();
  b.kids[0].emit('error', new Error('spawn ENOENT')); await flush();
  assert.strictEqual(b.si.state().reason, 'broken');
  const c = codexEngine({ find: () => null, install: async () => ({ ok: false, bin: null }) });
  c.si.start(); await flush();
  assert.strictEqual(c.si.state().reason, 'missing', 'no client at all stays missing');
});

test("Claude: the hub's own client (existingClient) that cannot start is NEVER installed over: failed with the plain words, no installer", async () => {
  let installs = 0;
  const t = claudeEngine({ find: () => ({ bin: FIXTURE }), install: async () => { installs++; return true; }, existing: () => ({ bin: FIXTURE }) });
  await t.si.start(); await flush();
  silentExit(t.kids[0]); await flush();
  assert.strictEqual(installs, 0, 'the installer never runs over the client the hub resolved');
  assert.strictEqual(t.kids.length, 1, 'not started again');
  assert.deepStrictEqual([t.si.state().state, t.si.state().reason], ['failed', 'error']);
  assert.notStrictEqual(t.si.state().message, WORDS_CLAUDE, 'no promise that the button repairs it');
});

test('New Session refused by the hub (409, a reply that answered held messages is still being recorded): the route passes the words, the pages show them and clear nothing', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const server = read('server.js'), app = read('app.js'), mobile = read('mobile.js');
  assert.match(server, /try \{ clearConversation\(name\); \}\s*catch \(e\) \{ if \(e && e\.code === 'new_session_busy'\) return jsonResponse\(res, e\.status \|\| 409, \{ error: e\.message, code: e\.code, retry: true \}\); throw e; \}/);
  const ns = app.slice(app.indexOf('async function newSession(chatId)'), app.indexOf('// Reset local state', app.indexOf('async function newSession(chatId)')));
  assert.match(ns, /r\.status === 409/);
  assert.match(ns, /if \(refused\) \{ appendSystemNotice\(chatId, refused, 'warning'\); return; \}/, 'nothing is cleared on the page');
  const cs = mobile.slice(mobile.indexOf('async function clearSession()'), mobile.indexOf('chatHistory = []', mobile.indexOf('async function clearSession()')));
  assert.match(cs, /r\.status === 409\) \{ toast\(j\.error\); return; \}/, 'the phone shows the hub\'s words and clears nothing');
});
