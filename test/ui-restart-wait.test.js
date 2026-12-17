'use strict';
// "Restarting… this takes a few seconds." instead of an endless "Loading…": the shared retry helper (lib/ui-restart-wait.js)
// and the pages that use it for their first load (welcome, sign-in) and for a page that loads while My Maestro is away.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RW = require('../lib/ui-restart-wait');
const staticFiles = require('../lib/static-files');
const access = require('../lib/access');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
// a timer that never waits: records the waits asked for
const fastTimer = (log) => (fn, ms) => { log.push(ms); setImmediate(fn); };
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, clone() { return res(status, body); } });

test('back-off: 1 s, 2 s, 4 s, 8 s, then never more than 10 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(RW.backoffMs), [1000, 2000, 4000, 8000, 10000, 10000, 10000]);
});

test('fetch failing N times then answering: retried with back-off, onAway once, onBack once, the answer returned', async () => {
  const waits = []; let calls = 0; const events = [];
  const fetch = async () => { calls++; if (calls <= 5) throw new TypeError('fetch failed'); return res(200, { ok: true }); };
  const r = await RW.retryFetch('/api/welcome/state', {}, { fetch, setTimer: fastTimer(waits), onAway: () => events.push('away'), onBack: () => events.push('back') });
  assert.equal(r.status, 200);
  assert.equal(calls, 6);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 10000]);
  assert.deepEqual(events, ['away', 'back']);
});

test('no limit: 60 failures in a row are still retried (waits stay at 10 s)', async () => {
  const waits = []; let calls = 0;
  const fetch = async () => { calls++; if (calls <= 60) throw new TypeError('fetch failed'); return res(200, {}); };
  await RW.retryFetch('/x', {}, { fetch, setTimer: fastTimer(waits) });
  assert.equal(calls, 61);
  assert.ok(waits.slice(4).every(w => w === 10000));
});

test('a 503 { restarting } answer is "away": waited out and sent again', async () => {
  const waits = []; const events = []; let calls = 0;
  const fetch = async () => { calls++; return calls < 3 ? res(503, { restarting: true, error: 'restarting' }) : res(200, { ok: true }); };
  const r = await RW.retryFetch('/api/auth/setup', { method: 'POST' }, { fetch, setTimer: fastTimer(waits), onAway: () => events.push('away'), onBack: () => events.push('back') });
  assert.equal(r.status, 200); assert.equal(calls, 3); assert.deepEqual(events, ['away', 'back']); assert.deepEqual(waits, [1000, 2000]);
  assert.equal(RW.isRestartingAnswer(503, { restarting: true }), true);
  assert.equal(RW.isRestartingAnswer(503, { status: 'starting' }), false);
  assert.equal(RW.isRestartingAnswer(500, { restarting: true }), false);
});

test('other answers are answers: a write answered 503 without restarting, a 401, a 500 are returned at once', async () => {
  // changed on purpose (restart pick-up review): for a GET, 502 / 503 / 504 all mean "not now" and are retried (a proxy answers 502/504 while the hub restarts);
  // a 503 without restarting, and a 502 / 504, on a WRITE stay answers (a write is only re-sent on 503 { restarting })
  for (const [s, b, m] of [[503, { error: 'busy' }, 'POST'], [502, {}, 'POST'], [504, {}, 'POST'], [401, { error: 'no' }, 'GET'], [500, {}, 'GET'], [404, {}, 'GET']]) {
    let calls = 0; const events = [];
    const r = await RW.retryFetch('/x', { method: m }, { fetch: async () => { calls++; return res(s, b); }, setTimer: fastTimer([]), onAway: () => events.push('away') });
    assert.equal(r.status, s); assert.equal(calls, 1); assert.deepEqual(events, []);
  }
});

test('the 503 answer stays readable for the caller (it is read from a clone)', async () => {
  let n = 0; let seen = null;
  const mk = () => { let used = false; const o = { status: 503, ok: false, json: async () => { if (used) throw new Error('used'); used = true; return { restarting: true }; }, clone: mk }; return o; };
  const r = await RW.retryFetch('/x', {}, { fetch: async () => (++n < 2 ? mk() : res(200, { fine: true })), setTimer: fastTimer([]) });
  seen = await r.json();
  assert.deepEqual(seen, { fine: true });
});

test('a button action pressed while away is retried once My Maestro is back, and goes through exactly once', async () => {
  const waits = []; const sent = []; let up = false; let calls = 0;
  const fetch = async (url, init) => { calls++; if (!up) { if (calls === 3) up = true; throw new TypeError('fetch failed'); } sent.push(init.body); return res(200, { ok: true }); };
  const r = await RW.retryFetch('/api/welcome/finish', { method: 'POST', body: '{"how":"skip"}' }, { fetch, setTimer: fastTimer(waits) });
  assert.equal(r.status, 200);
  assert.deepEqual(sent, ['{"how":"skip"}']);   // delivered once
  assert.equal(calls, 4);
});

test('noResend: a chat message is not sent again after a no-answer failure, but a 503 restarting is waited out', async () => {
  let calls = 0;
  await assert.rejects(RW.retryFetch('/api/chat', { method: 'POST' }, { noResend: true, fetch: async () => { calls++; throw new TypeError('fetch failed'); }, setTimer: fastTimer([]) }), /fetch failed/);
  assert.equal(calls, 1);
  let n = 0;
  const r = await RW.retryFetch('/api/chat', { method: 'POST' }, { noResend: true, fetch: async () => (++n < 3 ? res(503, { restarting: true }) : res(200, {})), setTimer: fastTimer([]) });
  assert.equal(r.status, 200); assert.equal(n, 3);
});

test('waitForHub(fn): rejections and isAway results wait; the first answer after an away spell calls onBack', async () => {
  const events = []; let n = 0;
  const out = await RW.waitForHub(async () => { n++; if (n === 1) throw new Error('down'); return n === 2 ? { gone: true } : { ok: n }; },
    { isAway: (r) => r.gone === true, setTimer: fastTimer([]), onAway: () => events.push('away'), onBack: () => events.push('back') });
  assert.deepEqual(out, { ok: 3 }); assert.deepEqual(events, ['away', 'back']);
});

test('an aborted request stops retrying', async () => {
  const ac = new AbortController(); let n = 0;
  const p = RW.retryFetch('/x', { signal: ac.signal }, { fetch: async () => { n++; ac.abort(); throw new TypeError('fetch failed'); }, setTimer: fastTimer([]) });
  await assert.rejects(p);
  assert.equal(n, 1);
});

test('the words: the update bar words are the same as the main pages', () => {
  assert.equal(RW.WORDS.restarting, 'Restarting… this takes a few seconds.');
  assert.equal(RW.WORDS.claude, "Updating your Maestro's Claude client…");
  assert.equal(RW.WORDS.codex, 'Updating the ChatGPT client…');
  assert.equal(RW.WORDS.retrying, 'Restarting…, one moment');
  for (const f of ['app.js', 'mobile.js', 'welcome.html']) {
    const src = read(f);
    for (const k of ['claude', 'codex', 'restarting', 'unreachable']) assert.ok(src.includes(RW.WORDS[k].replace(/'/g, "\\'")) || src.includes(RW.WORDS[k]), `${f} has the ${k} words`);
  }
});

test('awayWatcher: asks /api/health again until it answers, says it cannot reach (a network error is not a restart), then hides and calls onBack', async () => {
  const shown = []; const events = []; let n = 0; const waits = [];
  const w = RW.awayWatcher({ fetch: async () => { n++; if (n < 4) throw new TypeError('fetch failed'); return res(200, {}); }, setTimer: fastTimer(waits), show: (t) => shown.push(t), hide: () => events.push('hide'), onBack: () => events.push('back') });
  assert.equal(await w.check(), true);
  assert.deepEqual(shown, [RW.WORDS.unreachable]); assert.deepEqual(events, ['hide', 'back']);   // changed on purpose: a network error alone is 'unreachable', not Restarting assert.deepEqual(waits, [1000, 2000, 4000]);
  // answering at once: nothing shown, onBack not called; a 401 is an answer
  const shown2 = [];
  const w2 = RW.awayWatcher({ fetch: async () => res(401, {}), setTimer: fastTimer([]), show: (t) => shown2.push(t), onBack: () => shown2.push('back') });
  assert.equal(await w2.check(), false); assert.deepEqual(shown2, []);
});

test('the helper is a public web file: static-files serves it and the sign-in and welcome pages may fetch it before sign-in', () => {
  assert.ok(staticFiles.resolve('/ui-restart-wait.js'));
  assert.ok(access.PUBLIC_EXACT ? access.PUBLIC_EXACT.has('/ui-restart-wait.js') : /'\/ui-restart-wait\.js'/.test(read('lib/access.js')));
});

test('every page loads the helper', () => {
  for (const f of ['welcome.html', 'login.html', 'index.html', 'mobile.html']) assert.match(read(f), /<script src="\/ui-restart-wait\.js"><\/script>/, f);
});

test('welcome: the first state fetch goes through the retry (it is not a bare fetch that is never tried again)', () => {
  const src = read('welcome.html');
  assert.match(src, /RW\.retryFetch\(url, init/);
  // api() no longer answers a failed first load with an endless Loading…: the only status 0 left is a chat message that may have been received
  const api = src.slice(src.indexOf('async function api('), src.indexOf('const RW = window.HubRestartWait'));
  // changed on purpose (restart pick-up review): a one-time call (account, two-factor code) is never re-sent either, and a GET reads its JSON inside the retry
  assert.match(api, /retryFetchHub\(url, init, \{ noResend: url === '\/api\/chat' \|\| !!once, parseJson: method === 'GET' \}\)/);
  assert.doesNotMatch(api, /await fetch\(url, init\)/);
  // the page line: the Loading… text becomes the restarting words while away
  assert.match(src, /l\.textContent = words/);   // changed on purpose: the words come from RW.awayWords (restarting only on a reliable signal)
  assert.match(src, /Restarting…, one moment/);
  // route() still decides the step from /api/welcome/state alone, so a retry lands on the same step
  const route = src.slice(src.indexOf('async function route()'), src.indexOf('// ── No setup code'));
  assert.match(route, /api\('GET', '\/api\/welcome\/state'/);
  assert.doesNotMatch(route, /sessionStorage|localStorage/);
});

test('welcome: a password or key is never stored; only name and email are kept for this tab', () => {
  const src = read('welcome.html');
  assert.match(src, /DRAFT_IDS = \['a-name', 'a-email'\]/);
  assert.doesNotMatch(src, /(sessionStorage|localStorage)\.setItem\([^\n]*(a-pass|k-key|sr-key|r-pw|r-key|rc-pass|\$\('[a-z-]*(pass|key)[a-z0-9-]*'\))/);
});

test('sign-in: every request goes through the retry and the page has its own Restarting line', () => {
  const src = read('login.html');
  assert.match(src, /hubFetch\('\/api\/auth\/status'/);
  assert.match(src, /hubFetch\(url, \{ method: 'POST'/);
  assert.match(src, /RW\.makeBar\(document\)/);
  assert.match(src, /RW\.awayWords\(info\)/);   // changed on purpose: Restarting only on a reliable signal, else RW.WORDS.unreachable
  assert.doesNotMatch(src, /await fetch\(/);
});

test('desktop and phone pages: a page that loads or whose stream breaks while away shows Restarting and loads again by itself', () => {
  for (const f of ['app.js', 'mobile.js']) {
    const src = read(f);
    assert.match(src, /RW\.awayWatcher\(\{ show: hubUpdateShow/, f);
    assert.match(src, /hubAwayWatch\(true\)/, f);
    assert.match(src, /hubAwayWatch\(false\)/, f);
  }
});
