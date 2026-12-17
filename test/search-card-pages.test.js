'use strict';
// The web search card in the lead's chat (app.js, mobile.js, index.html, mobile.html): it shares the suggestion slot with the Set up teams
// offer (the team offer first while pending), shows the service rows with the exact words, posts Not now / Don't ask again, sends a key
// only to POST /api/search-setup/test-save and clears the box after each test. Functions are cut out of the page sources and run with
// injected fetch / api and fake elements; no hub data is read and no network call is made. Keys are fake.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const mjs = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');
const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const mhtml = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');

function fnFrom(src, name) {
  const a = src.search(new RegExp(`function ${name}\\(`));
  assert.ok(a >= 0, `${name} exists`);
  const open = src.indexOf('{', src.indexOf(')', a));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(a, i + 1);
  }
  throw new Error('unbalanced ' + name);
}
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const settle = () => new Promise((r) => setImmediate(r));
const KEY = 'test-key-0000000000';
const LEAD = { name: 'hazel', display: 'Hazel' };
const SHOW = (over = {}) => ({ needed: true, fallbackOnly: true, perplexityKeySaved: false, inUse: null, offer: { show: true, state: 'pending', until: null }, services: [], ...over });

// The search section of a page: from its heading to the next section's heading.
const deskBlock = app.slice(app.indexOf('// ── Web search set-up card'), app.indexOf('// Repaint after the list or a status changed; only while the Teams view'));
const phoneBlock = mjs.slice(mjs.indexOf('// ── Web search set-up card'), mjs.indexOf('// ── Set up teams and Undo team setup'));

test('both pages still compile', () => {
  assert.doesNotThrow(() => new vm.Script(app, { filename: 'app.js' }));
  assert.doesNotThrow(() => new vm.Script(mjs, { filename: 'mobile.js' }));
  assert.ok(deskBlock.length > 2000 && phoneBlock.length > 2000, 'both search sections found');
});

// A fake row: the box and its Test and save button, as the click handler finds them (closest('.search-svc') → querySelector).
function fakeRow(service, value) {
  const box = { value, focused: 0, focus() { this.focused++; } };
  const row = { querySelector: (sel) => (sel === `[data-search-key="${service}"]` ? box : null) };
  const btn = { dataset: { searchTest: service }, closest: (sel) => (sel === '.search-svc' ? row : null), disabled: false };
  return { box, btn };
}

// ───────────────────────── desktop page (app.js) ─────────────────────────
const hubEscLine = app.split('\n').find((l) => l.trim().startsWith('const hubEsc = '));
function desk(over = {}) {
  const calls = [];
  const slots = { c1: { dataset: {}, innerHTML: '', hidden: true }, c2: { dataset: {}, innerHTML: '', hidden: true } };
  const logs = [];
  const ctx = {
    console: { log: (...a) => logs.push(a), warn: (...a) => logs.push(a), error: (...a) => logs.push(a), info: (...a) => logs.push(a) },
    timers: [], alerts: [], store: {},
    localStorage: { getItem: (k) => (k in ctx.store ? ctx.store[k] : null), setItem: (k, v) => { ctx.store[k] = String(v); } },
    setTimeout: (f, ms) => { ctx.timers.push({ f, ms }); return ctx.timers.length; },
    document: { getElementById: (id) => { const m = /^team-offer-slot-(.+)$/.exec(id); return m ? slots[m[1]] || null : null; }, addEventListener() {}, querySelector: () => null },
    navigator: {},
    isHubAdmin: () => over.member !== true,
    AGENTS: [{ name: 'sam', display: 'Sam' }, { name: 'hazel', display: 'Hazel', lead: true }],
    chats: { c1: { id: 'c1', agent: 'hazel' }, c2: { id: 'c2', agent: 'sam' } },
    teamSetupUndoHtml: () => '',
    alert: (m) => ctx.alerts.push(m),
    fetch: async (url, init) => {
      const method = (init && init.method) || 'GET';
      calls.push({ url, method, body: init && init.body });
      const r = (over.routes || {})[`${method} ${url}`];
      if (r) return typeof r === 'function' ? r(init) : r;
      return res(200, {});
    },
  };
  const src = [hubEscLine, fnFrom(app, 'capName'),
    `let teamSetup = ${JSON.stringify({ offer: over.teamOffer || null, lead: LEAD, setups: [] })};`,
    ...['teamSetupLeadDisplay', 'teamSetupOfferHtml', 'teamSetupChatPaint'].map((n) => fnFrom(app, n)),
    deskBlock,
    over.small ? '' : 'searchFormOpen = true;',   // most tests look at the open form; over.small: the card as it first shows
    'this.api = { searchSetupApply, searchSetupLoad, searchSetupTest, searchSetupTestFrom, searchSetupAnswer, searchSetupMessage, searchCardHtml, searchFormShow, searchSetupReady, searchSetupSteps, searchSetupPaste, setTeam: (t) => { teamSetup = { ...teamSetup, ...t }; }, paint: searchSetupPaint, get state() { return searchSetup; }, get formOpen() { return searchFormOpen; } };'].join('\n');
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { ctx, api: ctx.api, calls, slots, logs };
}

// The steps under each Get a key link (the same words on both pages and the first-run page; only step 4 differs in the kiosk there).
const STEPS = {
  perplexity: ["Press Get a key. Perplexity's page opens.", 'Make an account there and buy some credits under Billing. You pay Perplexity, not My Maestro.', 'Press API keys, then + Generate API Key, then copy the key.', 'Come back to this page and press Paste.', 'Press Test and save.'],
  brave: ["Press Get a key. Brave's page opens.", 'Make an account there and choose the free plan.', 'Create an API key there, then copy it.', 'Come back to this page and press Paste.', 'Press Test and save.'],
  serper: ["Press Get a key. Serper's page opens.", 'Make an account there.', 'Copy the API key it shows you.', 'Come back to this page and press Paste.', 'Press Test and save.'],
  tavily: ["Press Get a key. Tavily's page opens.", 'Make an account there.', 'Copy the API key it shows you.', 'Come back to this page and press Paste.', 'Press Test and save.'],
};
// One service row's <ol class="search-steps"> as its <li> texts (entities decoded), checking it sits under Get a key and above the box.
function cardSteps(h, id) {
  const row = h.slice(h.indexOf(`data-search-svc="${id}"`));
  const ol = row.slice(row.indexOf('<ol class="search-steps">'), row.indexOf('</ol>'));
  assert.ok(row.indexOf('>Get a key</a>') >= 0 && row.indexOf('>Get a key</a>') < row.indexOf('<ol class="search-steps">'), `${id}: under the link`);
  assert.ok(row.indexOf('<ol class="search-steps">') < row.indexOf('data-search-key='), `${id}: above the box`);
  return (ol.match(/<li>[^<]*<\/li>/g) || []).map((l) => l.slice(4, -5).replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
}
// The small card: the title, the sentence and three answers on one row; nothing of the form.
function assertSmall(h, phone) {
  assert.ok(h.includes('Web search is weak for some of your agents. Add a search service?'));
  assert.ok(!h.includes("can't search the web yet"), 'the old sentence is gone');
  assert.ok(!/data-search-key|data-search-svc|search-other|Get a key|search-title|question-header/.test(h), 'no form yet');
  const row = phone ? h.slice(h.indexOf('<div class="search-card-actions">')) : h.slice(h.indexOf('<div class="question-options search-card-actions">'));
  assert.ok(row.length > 0 && row.indexOf('search-card-actions') >= 0, 'one row of answers');
  const open = row.indexOf('data-search-open><strong>Add a search service</strong>'), nn = row.indexOf('data-search-offer="not_now"><strong>Not now</strong>'), nv = row.indexOf(`data-search-offer="never"><strong>Don't ask again</strong>`);
  assert.ok(open > 0 && nn > open && nv > nn, 'Add a search service, Not now, Don\'t ask again, in that order');
  assert.ok(row.includes(phone ? 'class="opt search-open" data-search-open>' : 'class="question-option search-open" data-search-open>'), 'the bright answer');
}

test('desktop: the card opens small: the title, the sentence and three answers; "Add a search service" opens the form and it stays open', () => {
  const w = desk({ small: true });
  w.api.searchSetupApply(SHOW());
  const h = w.slots.c1.innerHTML;
  assert.match(h, /<h3>Hazel has a suggestion<\/h3>/);
  assertSmall(h, false);
  assert.ok(h.includes('class="team-offer-fold" data-team-offer-expand aria-expanded="false"'), 'still folds as the team card does');
  // the press: the slot keeps its room (offerOpen) and shows the form
  const slot = w.slots.c1;
  w.api.searchFormShow({ closest: (s) => (s === '.team-offer-slot' ? slot : null) });
  assert.strictEqual(w.api.formOpen, true);
  assert.strictEqual(slot.dataset.offerOpen, '1');
  const f = slot.innerHTML;
  assert.ok(f.includes('data-search-key="perplexity"') && f.includes('<div class="question-header">Web search</div>'));
  assert.ok(!f.includes('data-search-open'), 'the open card has no Add button');
  assert.ok(f.lastIndexOf('data-search-svc=') < f.indexOf('data-search-offer="not_now"'), 'Not now and Don\'t ask again at the bottom');
  // a repaint (a refresh while the person types) keeps it open
  w.api.searchSetupApply(SHOW());
  assert.ok(slot.innerHTML.includes('data-search-key="brave"'));
  assert.match(idx, /\.search-card \.question-option\.search-open \{[^}]*background: var\(--accent-fill\)/);   // filled buttons use the 4.5:1 fill (confirm-card polish 2)
  assert.match(idx, /\.team-offer-card \.question-options \{ flex-direction: row; flex-wrap: wrap;/, 'one row that wraps');
});

test('desktop: numbered steps under each Get a key link', () => {
  const w = desk();
  w.api.searchSetupApply(SHOW());
  const h = w.slots.c1.innerHTML;
  for (const id of Object.keys(STEPS)) assert.deepStrictEqual(cardSteps(h, id), STEPS[id], id);
  assert.deepStrictEqual(w.api.searchSetupSteps({ id: 'serper', name: 'Serper' }, true)[3], 'Press Back to My Maestro, then press Paste.');
  assert.match(idx, /\.search-card \.search-steps \{[^}]*font-size: 0\.8rem/);
});

test('desktop: the card in the lead\'s chat has the exact words, the service rows and the two answers', () => {
  const w = desk();
  w.api.searchSetupApply(SHOW());
  const h = w.slots.c1.innerHTML;
  assert.strictEqual(w.slots.c1.hidden, false);
  assert.match(h, /<h3>Hazel has a suggestion<\/h3>/);
  assert.ok(h.includes('<div class="question-header">Web search</div>'));
  assert.ok(h.includes('Web search is weak for some of your agents. Add a search service?'));
  assert.ok(h.includes('<b>Perplexity</b> <span class="search-rec">Recommended</span>'));
  assert.ok(h.includes('Best results in our tests. About $5 per 1,000 searches.'));
  assert.ok(h.includes('<b>Brave Search</b>') && h.includes('Has a free plan.'));
  const other = h.slice(h.indexOf('<details class="search-other">'), h.indexOf('</details>'));
  assert.ok(other.includes('<summary>Other services</summary>'), 'Other services is a closed <details>');
  assert.ok(other.includes('<b>Serper</b>') && other.includes('<b>Tavily</b>'));
  assert.ok(!other.includes('Perplexity') && !other.includes('Brave'));
  assert.strictEqual((h.match(/>Get a key</g) || []).length, 4);
  assert.strictEqual((h.match(/>Paste</g) || []).length, 4);
  assert.strictEqual((h.match(/>Test and save</g) || []).length, 4);
  assert.strictEqual((h.match(/<input type="password" class="search-key" data-search-key="[a-z]+" autocomplete="off"/g) || []).length, 4);
  for (const [url] of [['https://www.perplexity.ai/account/api/keys'], ['https://brave.com/search/api/'], ['https://serper.dev/api-key'], ['https://app.tavily.com/home']]) {
    assert.ok(h.includes(`href="${url}" target="_blank" rel="noopener">Get a key</a>`), url);
  }
  assert.ok(h.includes('data-search-offer="not_now"><strong>Not now</strong>'));
  assert.ok(h.includes(`data-search-offer="never"><strong>Don't ask again</strong>`));
  assert.ok(h.includes('class="team-offer-fold" data-team-offer-expand aria-expanded="false"><b>Hazel has a suggestion</b><span class="team-offer-more">Click to open</span>'), 'folds as the team card does');
  assert.ok(h.includes('team-offer-card search-card'), 'teamOfferSlotFit finds it (.team-offer-card)');
  assert.strictEqual(w.slots.c2.innerHTML, '', 'another agent\'s chat has no card');
});

test('desktop: the saved Perplexity key: one button instead of the box', () => {
  const w = desk();
  w.api.searchSetupApply(SHOW({ perplexityKeySaved: true }));
  const h = w.slots.c1.innerHTML;
  assert.ok(h.includes('data-search-reuse="perplexity"'));
  assert.ok(h.includes('Use my Perplexity key for web search'));
  assert.ok(!h.includes('data-search-key="perplexity"'), 'no box for Perplexity');
  assert.ok(h.includes('data-search-key="brave"'), 'the others keep theirs');
});

test('desktop: priority: a pending team offer takes the slot, the search card waits; it shows once the team offer is answered', () => {
  const w = desk({ teamOffer: 'pending' });
  w.api.searchSetupApply(SHOW());
  assert.ok(w.slots.c1.innerHTML.includes('Show me the proposal'), 'the team card');
  assert.ok(!w.slots.c1.innerHTML.includes('search-card'), 'no search card beside it');
  w.api.setTeam({ offer: 'not_now' });
  w.api.paint();
  assert.ok(w.slots.c1.innerHTML.includes('search-card'));
  assert.ok(!w.slots.c1.innerHTML.includes('Show me the proposal'));
});

test('desktop: nothing in the slot when show is false, for a member, or before the state is known', () => {
  const w = desk();
  w.api.paint();
  assert.strictEqual(w.slots.c1.innerHTML, '');
  w.api.searchSetupApply(SHOW({ offer: { show: false, state: 'never', until: null } }));
  assert.strictEqual(w.slots.c1.innerHTML, '');
  assert.strictEqual(w.slots.c1.hidden, true);
  const m = desk({ member: true });
  m.api.searchSetupApply(SHOW());
  assert.strictEqual(m.slots.c1.innerHTML, '');
});

test('desktop: Not now and Don\'t ask again POST their choice; the card goes at once', async () => {
  for (const choice of ['not_now', 'never']) {
    const w = desk({ routes: { 'POST /api/search-setup/offer': res(200, { ok: true, offer: { show: false, state: choice, until: null } }) } });
    w.api.searchSetupApply(SHOW());
    assert.ok(w.slots.c1.innerHTML);
    await w.api.searchSetupAnswer(choice);
    const post = w.calls.find((c) => c.method === 'POST');
    assert.strictEqual(post.url, '/api/search-setup/offer');
    assert.deepStrictEqual(JSON.parse(post.body), { choice });
    assert.strictEqual(w.slots.c1.innerHTML, '', choice);
  }
});

test('desktop: Test and save: the box is cleared, the key goes only to test-save and is never kept or logged; success shows 4 s then the card goes', async () => {
  const w = desk({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: true, count: 5 }) } });
  w.api.searchSetupApply(SHOW());
  const { box, btn } = fakeRow('brave', `  ${KEY} `);
  w.api.searchSetupTestFrom(btn);
  assert.strictEqual(box.value, '', 'cleared at once');
  await settle(); await settle();
  const posts = w.calls.filter((c) => c.method === 'POST');
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].url, '/api/search-setup/test-save');
  assert.deepStrictEqual(JSON.parse(posts[0].body), { service: 'brave', key: KEY });
  assert.ok(!JSON.stringify(w.api.state).includes(KEY), 'the page state does not hold the key');
  assert.ok(!w.slots.c1.innerHTML.includes(KEY), 'nor the card');
  assert.ok(!JSON.stringify(w.logs).includes(KEY) && !JSON.stringify(w.ctx.store).includes(KEY), 'nor the console or storage');
  assert.ok(w.slots.c1.innerHTML.includes('Works: 5 results for a test search. Saved.'));
  const four = w.ctx.timers.find((t) => t.ms === 4000);
  assert.ok(four, 'a 4 s timer');
  four.f();
  assert.strictEqual(w.slots.c1.innerHTML, '', 'then the card goes');
  assert.ok(w.ctx.timers.some((t) => t.ms === 300), 'and the state is asked again');
});

test('desktop: an empty box sends nothing; a refused key shows the words and the box is still cleared', async () => {
  const w = desk({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: false, reason: 'refused' }) } });
  w.api.searchSetupApply(SHOW());
  const empty = fakeRow('perplexity', '   ');
  w.api.searchSetupTestFrom(empty.btn);
  assert.strictEqual(w.calls.length, 0);
  assert.strictEqual(empty.box.focused, 1, 'the box gets the focus');
  const { box, btn } = fakeRow('serper', KEY);
  w.api.searchSetupTestFrom(btn);
  assert.strictEqual(box.value, '');
  await settle(); await settle();
  const h = w.slots.c1.innerHTML;
  assert.ok(h.includes('That key was refused. Check it and try again.'));
  assert.ok(h.includes('<details class="search-other" open>'), 'the line under Serper stays in view');
  assert.ok(!h.includes(KEY));
});

test('desktop: the result words for each reason (the server\'s message first)', () => {
  const w = desk();
  const m = (d, s = 'brave') => w.api.searchSetupMessage(s, d);
  assert.strictEqual(m({ ok: true, count: 3 }), 'Works: 3 results for a test search. Saved.');
  assert.strictEqual(m({ ok: false, reason: 'refused' }), 'That key was refused. Check it and try again.');
  assert.strictEqual(m({ ok: false, reason: 'empty' }), 'The search worked but found nothing. Try again in a minute.');
  assert.strictEqual(m({ ok: false, reason: 'network' }), 'Could not reach Brave Search. Check the internet connection and try again.');
  assert.strictEqual(m(null, 'perplexity'), 'Could not reach Perplexity. Check the internet connection and try again.');
  assert.strictEqual(m({ ok: false, reason: 'cap' }), 'Your monthly spending cap stops paid searches. Raise it in Settings, Models and money.');
  assert.ok(!/choose Brave Search/.test(m({ ok: false, reason: 'cap' })), 'Brave is a paid backend under the same cap');
  assert.strictEqual(m({ ok: false, reason: 'refused', message: 'Server words.' }), 'Server words.');
});

test('desktop: the reuse button tests the saved Perplexity key (useProviderKey, no key sent)', async () => {
  const w = desk({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: true, count: 4 }) } });
  w.api.searchSetupApply(SHOW({ perplexityKeySaved: true }));
  await w.api.searchSetupTest('perplexity', '', true);
  const post = w.calls.find((c) => c.method === 'POST');
  assert.deepStrictEqual(JSON.parse(post.body), { service: 'perplexity', useProviderKey: true });
  assert.ok(w.slots.c1.innerHTML.includes('Works: 4 results for a test search. Saved.'));
});

test('desktop: a saved service\'s row says "<Name> is set up." instead of the box and buttons', async () => {
  const w = desk({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: true, count: 5 }) } });
  w.api.searchSetupApply(SHOW());
  const { btn } = fakeRow('brave', KEY);
  w.api.searchSetupTestFrom(btn);
  await settle(); await settle();
  const h = w.slots.c1.innerHTML;
  assert.ok(h.includes('<div class="search-svc-done">Brave Search is set up.</div>'));
  assert.ok(h.includes('Works: 5 results for a test search. Saved.'));
  assert.ok(!h.includes('data-search-key="brave"') && !h.includes('data-search-test="brave"'), 'no box or buttons for it');
  // a service the server already counts as set up shows the same way in the open form
  const c = desk();
  c.api.searchSetupApply(SHOW({ services: [{ id: 'tavily', configured: true }, { id: 'serper', configured: false }] }));
  const ch = c.slots.c1.innerHTML;
  assert.ok(ch.includes('<div class="search-svc-done">Tavily is set up.</div>'));
  assert.ok(!ch.includes('data-search-key="tavily"') && ch.includes('data-search-key="serper"'));
});

test('desktop: Test and save is plain until its box holds text (typing, Paste), plain again once the box is cleared', async () => {
  const w = desk({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: false, reason: 'refused' }) } });
  w.api.searchSetupApply(SHOW());
  assert.ok(!w.slots.c1.innerHTML.includes('search-test-ready'), 'drawn plain');
  const cls = new Set();
  const testBtn = { dataset: { searchTest: 'brave' }, disabled: false, classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) } };
  const box = { value: '' };
  const row = { querySelector: (sel) => (sel === '[data-search-test]' ? testBtn : sel === '[data-search-key="brave"]' ? box : null) };
  box.closest = (sel) => (sel === '.search-svc' ? row : null);
  testBtn.closest = box.closest;
  box.value = 'test-key';
  w.api.searchSetupReady(box);
  assert.ok(cls.has('search-test-ready'), 'text: bright');
  box.value = '  ';
  w.api.searchSetupReady(box);
  assert.ok(!cls.has('search-test-ready'), 'spaces only: plain');
  box.value = KEY;
  w.api.searchSetupReady(box);
  w.api.searchSetupTestFrom(testBtn);
  assert.strictEqual(box.value, '');
  assert.ok(!cls.has('search-test-ready'), 'cleared by the test: plain');
  w.ctx.navigator.clipboard = { readText: async () => KEY };
  await w.api.searchSetupPaste({ dataset: { searchPaste: 'brave' }, closest: box.closest });
  assert.strictEqual(box.value, KEY);
  assert.ok(cls.has('search-test-ready'), 'after Paste: bright');
  assert.match(app, /document\.addEventListener\('input', \(e\) => \{[^\n]*\n[^\n]*\.search-card \[data-search-key\][^\n]*\n\s*if \(box\) searchSetupReady\(box\);/, 'updated on input');
  assert.match(idx, /\.search-card \.search-btn\.search-test-ready \{[^}]*background: var\(--accent-fill\)/);   // filled buttons use the 4.5:1 fill (confirm-card polish 2)
  assert.doesNotMatch(idx, /\.search-card \.search-btn\.search-test \{/, 'no always-bright rule left');
});

test('desktop: load reads GET /api/search-setup (admins only)', async () => {
  const w = desk({ routes: { 'GET /api/search-setup': res(200, SHOW()) } });
  await w.api.searchSetupLoad();
  assert.ok(w.slots.c1.innerHTML.includes('search-card'));
  const m = desk({ member: true, routes: { 'GET /api/search-setup': res(200, SHOW()) } });
  await m.api.searchSetupLoad();
  assert.strictEqual(m.calls.length, 0, 'a member never asks');
});

test('desktop: wiring: page start, the lead\'s chat opening, agent_updated and settings_changed refresh the card; one slot, the team offer first', () => {
  assert.match(app, /teamSetupLoad\(\);   \/\/ admins: the one-time offer[^\n]*\n\s*if \(typeof searchSetupLoad === 'function'\) searchSetupLoad\(\);/);
  assert.match(app, /c\.agent === teamSetup\.lead\.name[^\n]*searchSetupLoadSoon\(\)/);
  assert.match(app, /source\.addEventListener\('agent_updated', \(\) => \{ if \(isHubAdmin\(\)\) searchSetupLoadSoon\(\); \}\);/);
  assert.match(app, /source\.addEventListener\('settings_changed', \(\) => \{ if \(isHubAdmin\(\)\) searchSetupLoadSoon\(\); \}\);/);
  assert.match(fnFrom(app, 'teamSetupChatPaint'), /if \(teamSetup\.offer === 'pending'\) html \+= teamSetupOfferHtml\(open\);\n\s*else if \(typeof searchCardHtml === 'function'\) html \+= searchCardHtml\(open\);/);
  assert.doesNotMatch(deskBlock, /localStorage|sessionStorage|console\./, 'the key is never stored or logged');
  assert.doesNotMatch(deskBlock, /\?key=|&key=/, 'never in a URL');
  for (const cls of ['.search-card .search-svc', '.search-card .search-key', '.search-card .search-btn', '.search-card .search-note']) assert.ok(idx.includes(cls), cls);
});

// ───────────────────────── phone page (mobile.js) ─────────────────────────
function phone(over = {}) {
  const calls = [];
  const slot = { dataset: {}, innerHTML: '', hidden: true, addEventListener() {}, querySelector: () => null };
  const env = {
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    isAdmin: () => over.member !== true,
    agents: [{ name: 'sam', display: 'Sam' }, { name: 'hazel', display: 'Hazel', lead: true }],
    displayName: (n) => n,
    current: over.current === undefined ? 'hazel' : over.current, screen: 'chat',
    $: (id) => (id === 'team-offer-slot' ? slot : null),
    teamSetupUndoHtml: () => '', teamOfferSlotFit: () => {},
    toasts: [], toast: (m) => env.toasts.push(m),
    timers: [], setTimeout: (f, ms) => { env.timers.push({ f, ms }); return env.timers.length; },
    navigator: {},
    api: async (url, init) => {
      const method = (init && init.method) || 'GET';
      calls.push({ url, method, body: init && init.body });
      const r = (over.routes || {})[`${method} ${url}`];
      return typeof r === 'function' ? r(init) : (r || res(200, {}));
    },
  };
  const src = [`let teamSetup = ${JSON.stringify({ offer: over.teamOffer || null, lead: LEAD, setups: [] })}; let composerTight = ${!!over.tight}; let teamOfferOpen = ${!!over.open};`,
    ...['teamSetupLeadDisplay', 'teamSetupOfferHtml', 'teamSetupSlotPaint'].map((n) => fnFrom(mjs, n)),
    phoneBlock,
    over.small ? '' : 'searchFormOpen = true;',   // most tests look at the open form; over.small: the card as it first shows
    'return { searchSetupApply, searchSetupLoad, searchSetupTest, searchSetupTestFrom, searchSetupAnswer, searchCardWire, searchFormShow, searchSetupReady, searchSetupSteps, setTeam: (t) => { teamSetup = { ...teamSetup, ...t }; }, paint: searchSetupPaint, tapOpen: () => { teamOfferOpen = true; teamSetupSlotPaint(); }, get state() { return searchSetup; }, get formOpen() { return searchFormOpen; }, get offerOpen() { return teamOfferOpen; } };'].join('\n');
  const names = Object.keys(env);
  const api = new Function(...names, src)(...names.map((n) => env[n]));
  return { env, api, calls, slot };
}

test('phone: the card has the exact words, the service rows and the two answers (also Simple: the same card)', () => {
  const w = phone();
  w.api.searchSetupApply(SHOW());
  const h = w.slot.innerHTML;
  assert.strictEqual(w.slot.hidden, false);
  assert.ok(h.includes('<b>Hazel has a suggestion</b>'));
  assert.ok(h.includes('<div class="search-title">Web search</div>'));
  assert.ok(h.includes('Web search is weak for some of your agents. Add a search service?'));
  assert.ok(h.includes('<b>Perplexity</b> <span class="search-rec">Recommended</span>'));
  assert.ok(h.includes('Best results in our tests. About $5 per 1,000 searches.'));
  assert.ok(h.includes('<b>Brave Search</b>') && h.includes('Has a free plan.'));
  assert.ok(h.includes('<details class="search-other"><summary>Other services</summary>'));
  assert.ok(h.includes('<b>Serper</b>') && h.includes('<b>Tavily</b>'));
  assert.strictEqual((h.match(/target="_blank" rel="noopener">Get a key<\/a>/g) || []).length, 4);
  assert.strictEqual((h.match(/>Paste</g) || []).length, 4);
  assert.strictEqual((h.match(/>Test and save</g) || []).length, 4);
  assert.strictEqual((h.match(/type="password" class="search-key" data-search-key="[a-z]+" autocomplete="off"/g) || []).length, 4);
  assert.ok(h.includes('data-search-offer="not_now"><strong>Not now</strong>'));
  assert.ok(h.includes(`data-search-offer="never"><strong>Don't ask again</strong>`));
});

test('phone: tight mode shows one line until tapped, as the team card', () => {
  const w = phone({ tight: true });
  w.api.searchSetupApply(SHOW());
  assert.ok(w.slot.innerHTML.includes('data-team-offer-expand aria-expanded="false"><b>Hazel has a suggestion</b><span class="team-offer-more">Tap to open</span>'));
  assert.ok(!w.slot.innerHTML.includes('data-search-key'));
  const o = phone({ tight: true, open: true });
  o.api.searchSetupApply(SHOW());
  assert.ok(o.slot.innerHTML.includes('data-search-key="brave"'));
});

test('phone: the card opens small; in tight mode "Tap to open" opens the SMALL card; "Add a search service" opens the form, kept open', () => {
  const s = phone({ small: true });
  s.api.searchSetupApply(SHOW());
  assert.ok(s.slot.innerHTML.includes('<b>Hazel has a suggestion</b>'));
  assertSmall(s.slot.innerHTML, true);
  // tight mode: one line, then the small card, then the form
  const t = phone({ small: true, tight: true });
  t.api.searchSetupApply(SHOW());
  assert.ok(t.slot.innerHTML.includes('<span class="team-offer-more">Tap to open</span>'));
  t.api.tapOpen();
  assertSmall(t.slot.innerHTML, true);
  t.slot.scrollTop = 50;
  t.api.searchFormShow();
  assert.strictEqual(t.api.formOpen, true);
  assert.strictEqual(t.api.offerOpen, true, 'stays open in tight mode');
  assert.strictEqual(t.slot.scrollTop, 0, 'shown from its top');
  const f = t.slot.innerHTML;
  assert.ok(f.includes('data-search-key="brave"') && !f.includes('data-search-open'));
  assert.ok(f.lastIndexOf('data-search-svc=') < f.indexOf('data-search-offer="not_now"'), 'the answers at the bottom');
  t.api.searchSetupApply(SHOW());   // a refresh: still open
  assert.ok(t.slot.innerHTML.includes('data-search-key="perplexity"'));
  assert.match(phoneBlock, /if \(t\.closest\('\[data-search-open\]'\)\) \{ e\.preventDefault\(\); searchFormShow\(\); return; \}/, 'wired on the slot');
  // one row that wraps; the bright answer
  assert.match(mhtml, /\.search-card \.search-card-actions \{ display: flex; flex-wrap: wrap;/);
  assert.match(mhtml, /\.search-card \.search-card-actions button\.opt\.search-open \{[^}]*background: var\(--accent-fill\)/);   // filled buttons use the 4.5:1 fill (confirm-card polish 2)
});

test('phone: numbered steps, "<Name> is set up." rows, Test and save bright only with text, the ▸/▾ marker on Other services', async () => {
  const w = phone();
  w.api.searchSetupApply(SHOW());
  for (const id of Object.keys(STEPS)) assert.deepStrictEqual(cardSteps(w.slot.innerHTML, id), STEPS[id], id);
  assert.strictEqual(w.api.searchSetupSteps({ id: 'brave', name: 'Brave Search' }, true)[3], 'Press Back to My Maestro, then press Paste.');
  assert.match(mhtml, /\.search-card \.search-steps \{[^}]*font-size: 13px/);
  // a saved service
  const s = phone({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: true, count: 5 }) } });
  s.api.searchSetupApply(SHOW());
  s.api.searchSetupTestFrom(fakeRow('serper', KEY).btn);
  await settle(); await settle();
  assert.ok(s.slot.innerHTML.includes('<div class="search-svc-done">Serper is set up.</div>'));
  assert.ok(!s.slot.innerHTML.includes('data-search-key="serper"'));
  const c = phone();
  c.api.searchSetupApply(SHOW({ services: [{ id: 'brave', configured: true }] }));
  assert.ok(c.slot.innerHTML.includes('<div class="search-svc-done">Brave Search is set up.</div>') && !c.slot.innerHTML.includes('data-search-key="brave"'));
  // Test and save: plain until the box holds text
  assert.ok(!w.slot.innerHTML.includes('search-test-ready'));
  const cls = new Set();
  const btn = { classList: { toggle: (k, on) => (on ? cls.add(k) : cls.delete(k)) } };
  const box = { value: 'abc', closest: (sel) => (sel === '.search-svc' ? { querySelector: (q) => (q === '[data-search-test]' ? btn : null) } : null) };
  w.api.searchSetupReady(box);
  assert.ok(cls.has('search-test-ready'));
  box.value = '';
  w.api.searchSetupReady(box);
  assert.ok(!cls.has('search-test-ready'));
  assert.match(phoneBlock, /slot\.addEventListener\('input', \(e\) => \{[^\n]*\n[^\n]*\n\s*if \(box\) searchSetupReady\(box\);/);
  assert.match(mhtml, /\.search-card \.search-btn\.search-test-ready \{[^}]*background: var\(--accent-fill\)/);   // filled buttons use the 4.5:1 fill (confirm-card polish 2)
  assert.doesNotMatch(mhtml, /\.search-card \.search-btn\.search-test \{/, 'no always-bright rule left');
  // the marker the flex summary lost
  assert.match(mhtml, /\.search-card \.search-other summary::before \{ content: "\\25B8";/);
  assert.match(mhtml, /\.search-card \.search-other\[open\] > summary::before \{ content: "\\25BE"; \}/);
  assert.match(mhtml, /\.search-card \.search-other summary::-webkit-details-marker \{ display: none; \}/);
});

test('phone: priority: a pending team offer takes the slot; nothing when show is false or for a member or in another chat', () => {
  const t = phone({ teamOffer: 'pending' });
  t.api.searchSetupApply(SHOW());
  assert.ok(t.slot.innerHTML.includes('Show me the proposal') && !t.slot.innerHTML.includes('search-card'));
  t.api.setTeam({ offer: 'never' });
  t.api.paint();
  assert.ok(t.slot.innerHTML.includes('search-card'));
  const n = phone();
  n.api.searchSetupApply(SHOW({ offer: { show: false, state: 'not_now', until: '2026-11-29T12:00:00Z' } }));
  assert.strictEqual(n.slot.innerHTML, '');
  assert.strictEqual(n.slot.hidden, true);
  const m = phone({ member: true });
  m.api.searchSetupApply(SHOW());
  assert.strictEqual(m.slot.innerHTML, '');
  const o = phone({ current: 'sam' });
  o.api.searchSetupApply(SHOW());
  assert.strictEqual(o.slot.innerHTML, '');
});

test('phone: Not now and Don\'t ask again POST their choice; the card goes', async () => {
  for (const choice of ['not_now', 'never']) {
    const w = phone({ routes: { 'POST /api/search-setup/offer': res(200, { ok: true, offer: { show: false, state: choice, until: null } }) } });
    w.api.searchSetupApply(SHOW());
    await w.api.searchSetupAnswer(choice);
    const post = w.calls.find((c) => c.method === 'POST');
    assert.strictEqual(post.url, '/api/search-setup/offer');
    assert.deepStrictEqual(JSON.parse(post.body), { choice });
    assert.strictEqual(w.slot.innerHTML, '');
  }
});

test('phone: Test and save clears the box, sends the key only to test-save, shows the result; success goes after 4 s', async () => {
  const w = phone({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: false, reason: 'empty' }) } });
  w.api.searchSetupApply(SHOW());
  const { box, btn } = fakeRow('tavily', KEY);
  w.api.searchSetupTestFrom(btn);
  assert.strictEqual(box.value, '');
  await settle(); await settle();
  assert.deepStrictEqual(JSON.parse(w.calls[0].body), { service: 'tavily', key: KEY });
  assert.strictEqual(w.calls[0].url, '/api/search-setup/test-save');
  assert.ok(w.slot.innerHTML.includes('The search worked but found nothing. Try again in a minute.'));
  assert.ok(!JSON.stringify(w.api.state).includes(KEY) && !w.slot.innerHTML.includes(KEY));

  const s = phone({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: true, count: 5 }) } });
  s.api.searchSetupApply(SHOW());
  const r = fakeRow('perplexity', KEY);
  s.api.searchSetupTestFrom(r.btn);
  assert.strictEqual(r.box.value, '');
  await settle(); await settle();
  assert.ok(s.slot.innerHTML.includes('Works: 5 results for a test search. Saved.'));
  s.env.timers.find((t) => t.ms === 4000).f();
  assert.strictEqual(s.slot.innerHTML, '');
});

test('phone: the spending cap words send the owner to Settings, Models and money (never to Brave, a paid backend too)', async () => {
  const w = phone({ routes: { 'POST /api/search-setup/test-save': res(200, { ok: false, reason: 'cap' }) } });
  w.api.searchSetupApply(SHOW());
  const { btn } = fakeRow('brave', KEY);
  w.api.searchSetupTestFrom(btn);
  await settle(); await settle();
  assert.ok(w.slot.innerHTML.includes('Your monthly spending cap stops paid searches. Raise it in Settings, Models and money.'));
  assert.ok(!w.slot.innerHTML.includes('choose Brave Search'));
});

test('phone: wiring: page start, the lead\'s chat, agent_updated / settings_changed, the slot listeners; CSS on the phone and in Simple', () => {
  assert.match(mjs, /if \(isAdmin\(\)\) searchSetupLoad\(\);/);
  assert.match(fnFrom(mjs, 'openChat'), /name === teamSetup\.lead\.name[^\n]*searchSetupLoadSoon\(\)/);
  assert.match(mjs, /on\('agent_updated', \(\) => \{ if \(isAdmin\(\)\) searchSetupLoadSoon\(\); \}\);/);
  assert.match(mjs, /on\('settings_changed', \(\) => \{ if \(isAdmin\(\)\) searchSetupLoadSoon\(\); \}\);/);
  assert.match(mjs, /teamSetupWire\(\);\n\s*searchCardWire\(\);/);
  assert.match(fnFrom(mjs, 'teamSetupSlotPaint'), /if \(teamSetup\.offer === 'pending'\) html \+= teamSetupOfferHtml\(\);\n\s*else if \(typeof searchCardHtml === 'function'\) html \+= searchCardHtml\(\);/);
  assert.doesNotMatch(phoneBlock, /localStorage|sessionStorage|console\./);
  assert.match(mhtml, /\.search-card \.search-key \{[^}]*min-height: 44px[^}]*font-size: 16px/);
  assert.match(mhtml, /\.search-card \.search-btn \{[^}]*min-height: 44px/);
  assert.match(mhtml, /html\.mm-simple \.search-card \.search-btn \{/);
});
