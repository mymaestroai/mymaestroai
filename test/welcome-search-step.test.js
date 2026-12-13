'use strict';
// welcome.html step 2b, "Web search": the section and its exact words, the routing after the AI step's Continue
// (shown for an API key or a local model, or when GET /api/search-setup answers needed; skipped otherwise), the
// Get-a-key links (new window), the numbered steps under each link (the kiosk's step 4), "<Name> is set up." after a save
// (the foot line and Skip go, Continue stays), Test and save bright only with text in its box, and the key box cleared
// after every test. Reads the page source and runs the step's functions in a vm with stubs: no server, no browser, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const page = fs.readFileSync(path.join(__dirname, '..', 'welcome.html'), 'utf8');
const section = page.slice(page.indexOf('<section id="s-search">'), page.indexOf('<section id="s-meet">'));
const block = page.slice(page.indexOf('  // <search-step>'), page.indexOf('  // </search-step>'));
const css = page.slice(page.indexOf('<style>'), page.indexOf('</style>'));

test('the section sits between s-ai and s-meet with the exact words', () => {
  const ai = page.indexOf('<section id="s-ai">'), se = page.indexOf('<section id="s-search">'), meet = page.indexOf('<section id="s-meet">');
  assert.ok(ai > 0 && se > ai && meet > se, 'order s-ai, s-search, s-meet');
  const words = [
    '<h2>Web search</h2>',
    'Some of your agents search the web through your Maestro. Without a search service they find little, and sometimes nothing.',
    '<span class="t">Perplexity</span><span class="tag">Recommended</span>',
    'Best results in our tests. About $5 per 1,000 searches.',
    '<span class="t">Brave Search</span>',
    'Has a free plan.',
    '<summary>Other services</summary>',
    '<span class="t">Serper</span>',
    '<span class="t">Tavily</span>',
    'Use my Perplexity key for web search',
    'Until you add one, those agents use a free search that often finds little.',
    '>Skip for now</button>',
  ];
  for (const w of words) assert.ok(section.includes(w), w);
  for (const old of ['can only search the web through your Maestro', 'only agents signed in with a Claude or ChatGPT subscription']) assert.ok(!page.includes(old), 'old words gone: ' + old);
  for (const w of ['That key was refused. Check it and try again.', 'The search worked but found nothing. Try again in a minute.',
    'Your monthly spending cap stops paid searches. Raise it in Settings, Models and money.', 'Press and hold in the box, then tap Paste.',
    'Works: ${Number(b.count) || 0} results for a test search. Saved.', 'Could not reach ${name}. Check the internet connection and try again.',
    '${row.dataset.name} is set up.']) assert.ok(block.includes(w), w);
  // four rows, each with Get a key, a password box, Paste and Test and save
  const rows = section.match(/<div class="srow" data-service="(\w+)"/g) || [];
  assert.deepStrictEqual(rows.map(r => r.match(/"(\w+)"$/)[1]), ['perplexity', 'brave', 'serper', 'tavily']);
  assert.strictEqual((section.match(/<input type="password" class="sr-key" autocomplete="off"/g) || []).length, 4);
  assert.strictEqual((section.match(/data-act="paste">Paste</g) || []).length, 4);
  assert.strictEqual((section.match(/data-act="save">Test and save</g) || []).length, 4);
  assert.strictEqual((section.match(/<button class="secondary sr-btn sr-save" type="button" data-act="save">/g) || []).length, 4, 'Test and save starts plain');
  assert.strictEqual((section.match(/<div class="sr-done" hidden><\/div>/g) || []).length, 4);
  // Other services is closed by default and holds Serper and Tavily only
  const other = section.slice(section.indexOf('<details class="sr-other"'), section.indexOf('</details>'));
  assert.ok(!/<details[^>]*\sopen/.test(section), 'closed');
  assert.ok(other.includes('data-service="serper"') && other.includes('data-service="tavily"') && !other.includes('data-service="brave"'));
  // the one line sits just above the Skip button
  const until = section.indexOf('id="search-until"'), skip = section.indexOf('id="search-skip"');
  assert.ok(until > 0 && skip > until && !/<(button|input|div)/.test(section.slice(section.indexOf('</p>', until) + 4, section.indexOf('<p class="skip"', until))));
  assert.ok(section.includes('<p class="skip" id="search-skip-line">'));
  assert.ok(!/\bhub\b/i.test(section.replace(/<[^>]+>/g, ' ')), 'plain words');
});

// The part of the section belonging to one service: from its srow tag up to the next srow's.
function rowOf(service) {
  const order = ['perplexity', 'brave', 'serper', 'tavily'];
  const start = section.indexOf(`data-service="${service}"`);
  assert.ok(start > 0, service);
  const ends = order.filter(s => s !== service).map(s => section.indexOf(`data-service="${s}"`)).filter(i => i > start);
  const end = ends.length ? Math.min(...ends) : section.length;
  return section.slice(start, end);
}
test('each service has its shared provider-guide slot, above the key box', () => {
  for (const service of ['perplexity', 'brave', 'serper', 'tavily']) {
    const row = rowOf(service);
    assert.ok(row.includes(`<div class="pg-slot" data-pg-id="${service}"></div>`), service + ' guide slot');
    assert.ok(row.indexOf('class="sr-key"') < row.indexOf(`data-pg-id="${service}"`), service + ': the slot sits below the box');
    assert.strictEqual((row.match(/<div class="pg-slot"/g) || []).length, 1, service + ': one slot');
  }
  // small text that wraps at 390 px
  assert.match(css, /\.srow \.sr-steps \{[^}]*font-size: 13px/);
  assert.match(css, /\.srow \.sr-steps li \{[^}]*overflow-wrap: anywhere/);
});

test('the old hand-written steps and Get a key links are gone; each service keeps its key box, Paste and Test and save', () => {
  assert.strictEqual((section.match(/>Get a key<\/a>/g) || []).length, 0, 'no Get a key links left');
  assert.strictEqual((section.match(/<ol class="sr-steps">/g) || []).length, 0, 'no hand-written step lists left');
  assert.strictEqual((section.match(/class="sr-step-paste"/g) || []).length, 0, 'no step 4 marker left');
  for (const service of ['perplexity', 'brave', 'serper', 'tavily']) {
    const row = rowOf(service);
    assert.ok(row.includes(`<div class="pg-slot" data-pg-id="${service}"></div>`), service + ' guide slot');
    assert.strictEqual((row.match(/<input type="password" class="sr-key" autocomplete="off"/g) || []).length, 1, service + ' key input');
    assert.ok(row.includes('data-act="paste">Paste'), service + ' Paste');
    assert.ok(row.includes('data-act="save">Test and save'), service + ' Test and save');
  }
});

test('the step bar keeps three steps; narrow screens get 44 px buttons and no fixed widths; Skip is at least 36 px everywhere', () => {
  assert.strictEqual((page.match(/<span data-s="\d">/g) || []).length, 3);
  assert.ok(block.includes("show('s-search', 2)"));
  const narrow = css.slice(css.indexOf('/* the web search step'), css.indexOf('/* the update bar'));
  assert.match(narrow, /@media \(max-width: 600px\) \{[\s\S]*\.srow \.sr-btn[^{]*\{ min-height: 44px; \}/);
  assert.ok(!/(^|[\s;{])(min-)?width:\s*\d{3,}px/.test(narrow), 'no fixed wide widths');
  assert.match(narrow, /\n  \.sr-skip \{ min-height: 36px;/, 'outside the narrow-screen rule');
  assert.match(narrow, /\.srow \.sr-btns \.sr-save\.ready \{[^}]*background: var\(--accent\)/, 'the bright Test and save');
  assert.match(page, /\$\('ai-go'\)\.addEventListener\('click', \(\) => startSearch\(\)\)/);
});

test('the key never goes to the URL, the console or storage', () => {
  assert.ok(!/console\.|localStorage|sessionStorage/.test(block));
  assert.ok(block.includes("api('POST', '/api/search-setup/test-save', body)"));
  assert.ok(!/test-save\?|search-setup\?/.test(block), 'no query string');
});

// ── run the step in a vm ──
function fakeClassList() {
  const set = new Set();
  return { set, contains: (c) => set.has(c), add: (c) => set.add(c), remove: (c) => set.delete(c), toggle: (c, on) => { if (on === undefined ? !set.has(c) : on) set.add(c); else set.delete(c); } };
}
function fakeEl(extra = {}) {
  const listeners = {};
  return Object.assign({ hidden: false, disabled: false, value: '', textContent: '', className: '', dataset: {}, classList: fakeClassList(),
    focused: 0, focus() { this.focused++; }, addEventListener(t, f) { listeners[t] = f; }, fire(t, e) { return listeners[t](e); } }, extra);
}
function fakeRow(service, name, withReuse) {
  const key = fakeEl(), msg = fakeEl(), entry = fakeEl(), reuse = withReuse ? fakeEl() : null, done = fakeEl({ hidden: true }), save = fakeEl(), paste = fakeEl();
  const btns = [paste, save];
  const parts = { '.sr-key': key, '.sr-msg': msg, '.sr-entry': entry, '.sr-reuse': reuse, '.sr-done': done, '.sr-save': save };
  const row = fakeEl({ dataset: { service, name }, querySelector: (s) => parts[s] || null, querySelectorAll: (s) => s === '.sr-btn' ? btns : [], parts });
  key.closest = (s) => (s === '.srow' ? row : null);
  key.classList.add('sr-key');
  return row;
}
function load({ setup = null, status = 200, post = { ok: true, count: 5 }, source = 'claude', clip, kiosk } = {}) {
  const rows = { perplexity: fakeRow('perplexity', 'Perplexity', true), brave: fakeRow('brave', 'Brave Search'), serper: fakeRow('serper', 'Serper'), tavily: fakeRow('tavily', 'Tavily') };
  const steps = Object.keys(rows).map(() => fakeEl({ textContent: 'Come back to this page and press Paste.' }));
  const els = { 'ai-go': fakeEl(), 'search-inuse': fakeEl(), 'search-go': fakeEl({ hidden: true }), 'search-skip': fakeEl(), 's-search': fakeEl(), 'search-until': fakeEl(), 'search-skip-line': fakeEl() };
  const calls = { meet: 0, show: [], api: [], rec: [] };
  const offered = new Map([[source, { models: ['m/one'] }]]);
  const all = (part) => Object.values(rows).map(r => r.parts[part]);
  const ctx = {
    $: (id) => els[id],
    offered, chosenModel: 'm/one',
    document: {
      querySelector: (s) => s.includes('perplexity') ? rows.perplexity : null,
      querySelectorAll: (s) => ({ '#s-search .sr-key': all('.sr-key'), '#s-search .sr-msg': all('.sr-msg'), '#s-search .sr-save': all('.sr-save'), '#s-search .sr-done': all('.sr-done'), '#s-search .srow': Object.values(rows), '#s-search .sr-step-paste': steps }[s] || []),
    },
    navigator: { clipboard: clip },
    recLineBefore: (...a) => { calls.rec.push(a.slice(1, 3)); return null; },   // [key, choice]   // the step's recommendation line (test/recommend-confirms-phone.test.js checks its words)
    startMeet: () => { calls.meet++; },
    show: (id, step) => calls.show.push([id, step]),
    api: async (method, url, body) => {
      calls.api.push({ method, url, body: body && JSON.parse(JSON.stringify(body)) });
      if (method === 'GET') return { status, body: setup };
      return { status: 200, body: post };
    },
  };
  if (kiosk !== undefined) ctx.kiosk = kiosk;
  vm.createContext(ctx);
  vm.runInContext(block.replace(/\bconst SEARCH_WORDS\b/, 'var SEARCH_WORDS') + '\nthis.f = { chosenSource, searchStepWanted, startSearch, paintSearch, searchResultText, searchTest, searchPaste, searchReady, searchMarkDone };', ctx);
  return { f: ctx.f, els, rows, calls, ctx, steps };
}

test('routing: shown for key:<provider> and local, or when needed; otherwise straight to startMeet', async () => {
  const cases = [
    { source: 'claude', setup: { needed: false }, shown: false },
    { source: 'chatgpt', setup: { needed: false }, shown: false },
    { source: 'claude', setup: { needed: true }, shown: true },
    { source: 'key:anthropic', setup: { needed: false }, shown: true },
    { source: 'key:openrouter', setup: null, status: 500, shown: true },
    { source: 'local', setup: { needed: false }, shown: true },
    { source: 'claude', setup: null, status: 0, shown: false },
  ];
  for (const c of cases) {
    const t = load(c);
    assert.strictEqual(t.f.chosenSource(), c.source);
    await t.f.startSearch();
    assert.deepStrictEqual(t.calls.api.map(a => [a.method, a.url]), [['GET', '/api/search-setup']]);
    if (c.shown) { assert.deepStrictEqual(t.calls.show, [['s-search', 2]], JSON.stringify(c)); assert.strictEqual(t.calls.meet, 0); }
    else { assert.deepStrictEqual(t.calls.show, [], JSON.stringify(c)); assert.strictEqual(t.calls.meet, 1); }
    assert.strictEqual(t.els['ai-go'].disabled, false);
  }
  const t = load();
  assert.strictEqual(t.f.searchStepWanted({ needed: 'yes' }, 'claude'), false, 'only a real true');
  assert.strictEqual(t.f.searchStepWanted(undefined, 'key:google'), true);
});

test('Skip and Continue go to startMeet', () => {
  const t = load();
  t.els['search-skip'].fire('click'); t.els['search-go'].fire('click');
  assert.strictEqual(t.calls.meet, 2);
});

test('reuse button only when a Perplexity key is saved', async () => {
  let t = load({ source: 'local', setup: { needed: true, perplexityKeySaved: true } });
  await t.f.startSearch();
  assert.strictEqual(t.rows.perplexity.parts['.sr-reuse'].hidden, false);
  assert.strictEqual(t.rows.perplexity.parts['.sr-entry'].hidden, true);
  t = load({ source: 'local', setup: { needed: true, perplexityKeySaved: false } });
  await t.f.startSearch();
  assert.strictEqual(t.rows.perplexity.parts['.sr-reuse'].hidden, true);
  assert.strictEqual(t.rows.perplexity.parts['.sr-entry'].hidden, false);
  // reuse posts useProviderKey and no key; on success the row says it is set up
  await t.f.searchTest(t.rows.perplexity, true);
  assert.deepStrictEqual(t.calls.api.at(-1), { method: 'POST', url: '/api/search-setup/test-save', body: { service: 'perplexity', useProviderKey: true } });
  assert.strictEqual(t.rows.perplexity.parts['.sr-done'].textContent, 'Perplexity is set up.');
  assert.strictEqual(t.rows.perplexity.parts['.sr-reuse'].hidden, true);
});

test('the step recommends from what the page shows: a saved key -> use it; none -> Test and save; a service set up -> Continue', async () => {
  let t = load({ source: 'local', setup: { needed: true, perplexityKeySaved: true } });
  await t.f.startSearch();
  assert.deepStrictEqual(t.calls.rec.at(-1), ['searchOffer', 'Use my Perplexity key for web search']);
  t = load({ source: 'local', setup: { needed: true, perplexityKeySaved: false } });
  await t.f.startSearch();
  assert.deepStrictEqual(t.calls.rec.at(-1), ['searchOffer', 'Test and save']);
  t.f.searchMarkDone(t.rows.perplexity);
  assert.deepStrictEqual(t.calls.rec.at(-1), ['welcomeSearchReady', 'Continue']);
});

test('Test and save: the key box is cleared after success and after failure; the right words show', async () => {
  const key = 'test-key-0000000000';
  let t = load({ post: { ok: true, count: 5 } });
  const brave = t.rows.brave;
  brave.parts['.sr-key'].value = '  ' + key + ' ';
  assert.strictEqual(await t.f.searchTest(brave, false), true);
  assert.deepStrictEqual(t.calls.api.at(-1), { method: 'POST', url: '/api/search-setup/test-save', body: { service: 'brave', key } });
  assert.strictEqual(brave.parts['.sr-key'].value, '');
  assert.strictEqual(brave.parts['.sr-msg'].textContent, 'Works: 5 results for a test search. Saved.');
  assert.match(brave.parts['.sr-msg'].className, /\bok\b/);
  assert.strictEqual(t.els['search-go'].hidden, false, 'Continue shows after a success');

  const fails = [
    [{ ok: false, reason: 'refused' }, 'That key was refused. Check it and try again.'],
    [{ ok: false, reason: 'empty' }, 'The search worked but found nothing. Try again in a minute.'],
    [{ ok: false, reason: 'network' }, 'Could not reach Brave Search. Check the internet connection and try again.'],
    [{ ok: false, reason: 'cap' }, 'Your monthly spending cap stops paid searches. Raise it in Settings, Models and money.'],
    [{ ok: false, reason: 'bad_request', message: 'That does not look like a key.' }, 'That does not look like a key.'],
  ];
  for (const [post, words] of fails) {
    t = load({ post });
    t.rows.brave.parts['.sr-key'].value = key;
    assert.strictEqual(await t.f.searchTest(t.rows.brave, false), false);
    assert.strictEqual(t.rows.brave.parts['.sr-key'].value, '', 'cleared after a failure');
    assert.strictEqual(t.rows.brave.parts['.sr-msg'].textContent, words);
    assert.strictEqual(t.els['search-go'].hidden, true);
    assert.strictEqual(t.rows.brave.parts['.sr-done'].hidden, true, 'no "set up" line after a failure');
    assert.strictEqual(t.els['search-until'].hidden, false, 'the foot line stays');
    assert.strictEqual(t.els['search-skip-line'].hidden, false, 'Skip stays');
    assert.ok(!t.rows.brave.parts['.sr-msg'].textContent.includes(key));
  }
  // an empty box sends nothing
  t = load();
  await t.f.searchTest(t.rows.brave, false);
  assert.strictEqual(t.calls.api.length, 0);
});

test('after a save: "<Name> is set up." instead of the box and buttons; the foot line and Skip go, Continue stays', async () => {
  const t = load({ source: 'local', setup: { needed: true } });
  await t.f.startSearch();
  assert.strictEqual(t.els['search-until'].hidden, false);
  assert.strictEqual(t.els['search-skip-line'].hidden, false);
  t.rows.serper.parts['.sr-key'].value = 'test-key-0000000000';
  assert.strictEqual(await t.f.searchTest(t.rows.serper, false), true);
  const done = t.rows.serper.parts['.sr-done'];
  assert.strictEqual(done.hidden, false);
  assert.strictEqual(done.textContent, 'Serper is set up.');
  assert.strictEqual(t.rows.serper.parts['.sr-entry'].hidden, true, 'the box, Paste and Test and save go');
  assert.strictEqual(t.els['search-until'].hidden, true, 'the foot line goes');
  assert.strictEqual(t.els['search-skip-line'].hidden, true, 'Skip for now goes');
  assert.strictEqual(t.els['search-go'].hidden, false, 'Continue stays');
  assert.strictEqual(t.rows.brave.parts['.sr-entry'].hidden, false, 'the other rows keep theirs');
  // a fresh paint: a service the server says is set up shows the same way; none set up: the foot line and Skip are back
  t.f.paintSearch({ needed: true, services: [{ id: 'tavily', configured: true }, { id: 'brave', configured: false }] });
  assert.strictEqual(t.rows.tavily.parts['.sr-done'].textContent, 'Tavily is set up.');
  assert.strictEqual(t.rows.serper.parts['.sr-done'].hidden, true);
  assert.strictEqual(t.rows.serper.parts['.sr-entry'].hidden, false);
  assert.strictEqual(t.rows.brave.parts['.sr-done'].hidden, true);
  assert.strictEqual(t.els['search-skip-line'].hidden, true);
  t.f.paintSearch({ needed: true });
  assert.strictEqual(t.els['search-until'].hidden, false);
  assert.strictEqual(t.els['search-skip-line'].hidden, false);
  assert.strictEqual(t.els['search-go'].hidden, true);
});

test('step 4 reads the kiosk words in the kiosk, the usual words elsewhere', () => {
  const k = load({ kiosk: true });
  k.f.paintSearch({ needed: true });
  for (const li of k.steps) assert.strictEqual(li.textContent, 'Press Back to My Maestro, then press Paste.');
  const n = load({ kiosk: false });
  n.f.paintSearch({ needed: true });
  for (const li of n.steps) assert.strictEqual(li.textContent, 'Come back to this page and press Paste.');
  const u = load();   // the step run on its own (no kiosk flag in scope): the usual words
  u.f.paintSearch({ needed: true });
  for (const li of u.steps) assert.strictEqual(li.textContent, 'Come back to this page and press Paste.');
  assert.ok(page.indexOf('const kiosk = ') > 0 && page.indexOf('const kiosk = ') < page.indexOf('  // <search-step>'), 'the page\'s kiosk flag is in the same scope, set before the step');
});

test('Test and save is bright only while its box holds text (typing, Paste; plain again once cleared)', async () => {
  const t = load({ clip: { readText: async () => 'test-key-0000000000' }, post: { ok: false, reason: 'refused' } });
  const row = t.rows.brave, save = row.parts['.sr-save'], box = row.parts['.sr-key'];
  assert.strictEqual(save.classList.contains('ready'), false);
  box.value = 'test-key';
  t.els['s-search'].fire('input', { target: box });
  assert.strictEqual(save.classList.contains('ready'), true, 'typing');
  box.value = '   ';
  t.els['s-search'].fire('input', { target: box });
  assert.strictEqual(save.classList.contains('ready'), false, 'only spaces');
  t.f.searchPaste(row); await new Promise(r => setImmediate(r));
  assert.strictEqual(save.classList.contains('ready'), true, 'after Paste');
  await t.f.searchTest(row, false);
  assert.strictEqual(box.value, '');
  assert.strictEqual(save.classList.contains('ready'), false, 'the box was cleared by the test');
  save.classList.add('ready');
  t.f.paintSearch({ needed: true });
  assert.strictEqual(save.classList.contains('ready'), false, 'a fresh paint starts plain');
});

test('Paste: clipboard text goes in the box; refused, the box gets focus and the hint shows', async () => {
  let t = load({ clip: { readText: async () => ' test-key-0000000000 ' } });
  t.f.searchPaste(t.rows.brave); await new Promise(r => setImmediate(r));
  assert.strictEqual(t.rows.brave.parts['.sr-key'].value, 'test-key-0000000000');
  t = load({ clip: { readText: () => Promise.reject(new Error('denied')) } });
  t.f.searchPaste(t.rows.brave); await new Promise(r => setImmediate(r));
  assert.strictEqual(t.rows.brave.parts['.sr-key'].focused, 1);
  assert.strictEqual(t.rows.brave.parts['.sr-msg'].textContent, 'Press and hold in the box, then tap Paste.');
  t = load({ clip: undefined });
  t.f.searchPaste(t.rows.brave);
  assert.strictEqual(t.rows.brave.parts['.sr-msg'].textContent, 'Press and hold in the box, then tap Paste.');
});
