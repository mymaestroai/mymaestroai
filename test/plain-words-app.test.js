'use strict';
// Plain words in the desktop page script (app.js): a person reads "your Maestro", never "hub"; one name for the update and
// Dream actions; the Memory summary is one statement; the spend caps' "Saved" notes keep one timer each and an unchanged
// Save makes no request.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

// the source of one function of app.js (brace matched from the body's first "{")
function fnSrc(name, pre = '') {
  const i = app.indexOf(`${pre}function ${name}(`);
  assert.ok(i >= 0, `${name} is in app.js`);
  let d = 0, j = app.indexOf(') {', i) + 2;
  for (; j < app.length; j++) { if (app[j] === '{') d++; else if (app[j] === '}' && --d === 0) break; }
  return app.slice(i, j + 1);
}

// ── no visible "hub" ────────────────────────────────────────────────────────────────────────────────────
// What may still say "hub" in app.js: code names (ids, classes, storage keys, API paths, the time-zone header, data
// attributes, property names), the console, and the server's own text matched in a message (the page reads it, a person never does).
const ALLOWED = [
  /[\w.#/'"-]*\bhub-[\w-]*/g,                // ids, classes, storage keys: hub-halt-bar, 'hub-owner-view', #hub-halt-text
  /[\w-]*-hub\b/g,                           // ids and classes ending in -hub: st-cap-hub, wm-hub
  /\/api\/hub\/[\w/-]*/g,                    // API paths
  /X-Hub-Time-Zone/g,                        // a request header
  /'@?hub'/g, /"@?hub"/g,                    // a value compared with: 'hub', '@hub'
  /\.hub\b/g, /\bhub:/g, /\bS\.hub\b/g,      // object members (the call state's hub map)
  /\bhub\s*=>/g,
  /startsWith\('\[[^']*\bhub\b[^']*'\)/g,    // the server's own turn labels, matched, never shown
];
function visibleHubLines() {
  const out = [];
  app.split('\n').forEach((line, n) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;                 // a comment line
    if (/\bconsole\.\w+\(/.test(line)) return;                   // a log line
    let s = line.replace(/\s{2,}\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');   // a trailing comment (this file's habit: spaces, then //)
    for (const re of ALLOWED) s = s.replace(re, ' ');
    if (/\bhubs?\b/i.test(s)) out.push(`${n + 1}: ${line.trim().slice(0, 140)}`);
  });
  return out;
}

test('no visible "hub" is left in app.js (ids, keys, paths, the header, comments and logs excepted)', () => {
  const left = visibleHubLines();
  assert.deepStrictEqual(left, [], `these lines still say hub to a person:\n${left.join('\n')}`);
});

test('the main strings say your Maestro', () => {
  for (const s of [
    'Restarting your Maestro…', '✓ Updated. Restarting your Maestro…',
    'Could not reach your Maestro.', 'Upload failed: could not reach your Maestro.',
    "Couldn't stop it: your Maestro did not answer",
    'shows this period\'s spend through your Maestro against it.',
    'Spend through your Maestro, as its ledger books it.', 'No ledger on your Maestro.',
    'Updating restarts your Maestro and cuts', 'Your Maestro has ${s.ahead',
    'Re-synced with your Maestro', 'title="Re-sync with your Maestro"',
    'Your Maestro restarted. Reloading this page', 'Working on a Maestro task', "'Maestro turn'",
    '⛔ Your Maestro is halted: all agents stopped', 'a halted Maestro',
    'Your Maestro checks its own machine', 'Your Maestro reviews how it is set up',
    'Applies to every agent set to Maestro default.', '<label style="flex-basis:150px">Maestro default</label>',
    'Fold consultations, scheduled tasks and notices from your Maestro into cards',
    'Unlocked until your Maestro restarts.', 'Locked since your Maestro last started.',
    'newer than the running Maestro', "row('Maestro started'", 'about your Maestro`',
  ]) assert.ok(app.includes(s), `app.js says: ${s}`);
  // the old wording is gone from the places a person reads
  for (const s of ['Restarting the hub', 'Could not reach the hub', 'through the hub against it', 'Hub halted', 'Hub started', 'about this hub', 'No ledger on this hub']) {
    assert.ok(!app.includes(s), `app.js no longer says: ${s}`);
  }
});

test('one name per action: the Upkeep buttons and the update window', () => {
  assert.match(app, /id="git-sync-btn" title="Check for an update" onclick="openGitSync\(\)">Check for an update<\/button>/);
  assert.match(app, /id="dream-btn" title="Agents sort what they learned into their long-term memory" onclick="startDream\(\)">Dream: tidy what agents learned<\/button>/);
  assert.ok(!app.includes('Update from GitHub</h3>') && !app.includes('>Update from GitHub<') && !app.includes('title="Update from GitHub"'), 'no "Update from GitHub" label or title left');
  assert.ok(!app.includes('Dream (consolidate learnings)'));
  const titles = app.match(/<h3>⬇(?:\uFE0F|\\uFE0F)? Check for an update<\/h3>/g) || [];
  assert.strictEqual(titles.length, 9, 'every step of the update window is titled "Check for an update"');
});

// ── Memory summary: one statement ───────────────────────────────────────────────────────────────────────
function mhHarness() {
  const code = `let mhStateText = '', mhEpoch = null, mhGen = 0; const mhOldEpochs = new Set();
    const MH_LABEL = { red: 'needs attention', amber: 'could use a look', green: 'fine' };
    ${/const mhAttr = [^\n]*/.exec(app)[0]}
    ${fnSrc('mhSize')}
    ${fnSrc('mhRender')}
    return mhRender;`;
  const el = { innerHTML: '' }, state = { textContent: '' };
  const document = { getElementById: (id) => id === 'st-mh-list' ? el : id === 'st-mh-state' ? state : null };
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const render = new Function('document', 'esc', 'mhClick', 'stSum', code)(document, esc, () => {}, () => {});
  return { render, el, state };
}
const agentOf = (agent, status) => ({ agent, display: agent, status, items: [{ status, title: 'Notes', detail: 'ok' }] });

test('memory summary: every agent fine is ONE statement, the fold, and the per-agent list stays inside it', () => {
  const { render, el, state } = mhHarness();
  state.textContent = 'Checking every agent…';
  render({ epoch: 'e', gen: 1, checkedAt: Date.now(), counts: {}, agents: [agentOf('anna', 'green'), agentOf('ben', 'green'), agentOf('cy', 'green')] });
  assert.match(el.innerHTML, /<details class="mh-fine"><summary>Every agent is fine \(3\) · checked [^<]+<\/summary>/);
  assert.strictEqual(state.textContent, '', 'nothing beside Check now repeats it (no "none need attention")');
  assert.ok(!el.innerHTML.includes('<div class="mh-item">Every agent is fine.</div>'), 'no separate sentence above the fold');
  assert.strictEqual((el.innerHTML.match(/Every agent is fine/g) || []).length, 1, 'the words appear once');
  for (const n of ['anna', 'ben', 'cy']) assert.ok(el.innerHTML.includes(`<b>${n}</b>`), `${n} is still reachable in the list`);
});

test('memory summary: with a flagged agent the fold counts the rest; with no agents the one sentence stays', () => {
  const { render, el, state } = mhHarness();
  render({ epoch: 'e', gen: 1, checkedAt: Date.now(), counts: { red: 1 }, agents: [agentOf('anna', 'red'), agentOf('ben', 'green')] });
  assert.match(el.innerHTML, /<summary>1 agent fine<\/summary>/);
  assert.match(state.textContent, /^1 needs attention; checked /, 'with a problem the count line stays');
  assert.ok(!el.innerHTML.includes('Every agent is fine'));
  render({ epoch: 'e', gen: 2, checkedAt: Date.now(), counts: {}, agents: [] });
  assert.ok(el.innerHTML.includes('<div class="mh-item">Every agent is fine.</div>') && !el.innerHTML.includes('<details'));
});

// ── Spend caps and the credit: no request without a change; one hide timer per "Saved" note ─────────────────
function clock() {
  let now = 0, seq = 0; const timers = new Map();
  return {
    setTimeout: (f, ms) => { const id = ++seq; timers.set(id, { at: now + ms, f }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    at(t) { now = t; for (const [id, x] of [...timers]) if (x.at <= now) { timers.delete(id); x.f(); } },
  };
}

function capsHarness() {
  const code = `${fnSrc('capLoaded')}\n${fnSrc('capChanged')}\n${fnSrc('paintMonthlyCap')}\n${fnSrc('saveSpendCaps', 'async ')}\nreturn { capLoaded, saveSpendCaps };`;
  const mkEl = (id) => { const l = {}; return { id, value: '', dataset: {}, disabled: true, addEventListener: (ev, f) => { l[ev] = f; }, l }; };
  const els = Object.fromEntries(['st-cap-agent', 'st-cap-hub', 'st-cap-month', 'st-cap-month-day'].map(id => [id, mkEl(id)]));
  const note = { style: { display: 'none' } };
  const doc = { getElementById: (id) => id === 'st-caps-saved' ? note : els[id] || null };
  const calls = { fetch: [], alert: [] };
  const stSaveFetch = (url, o) => { calls.fetch.push(JSON.parse(o.body)); return Promise.resolve({ ok: true, json: async () => ({ caps: { perAgentDailyUsd: 0, hubDailyUsd: 7 } }) }); };
  const c = clock();
  const { capLoaded, saveSpendCaps } = new Function('document', 'stSaveFetch', 'dialogGuard', 'spendToday', 'stSum', 'usd', 'monthDateText', 'alert', 'setTimeout', 'clearTimeout', 'refreshSpendToday', code)(
    doc, stSaveFetch, { savePoint: () => () => {} }, null, () => {}, (n) => `$${n}`, () => '', (m) => calls.alert.push(m), c.setTimeout, c.clearTimeout, async () => {});
  return { els, note, calls, c, capLoaded, saveSpendCaps };
}

test('spend caps Save with nothing changed: no request, no alert, nothing shown', async () => {
  const h = capsHarness();
  h.capLoaded(h.els['st-cap-hub'], '5');
  assert.strictEqual(await h.saveSpendCaps(), true);
  assert.strictEqual(await h.saveSpendCaps({ quiet: true }), true);
  assert.deepStrictEqual(h.calls.fetch, [], 'no POST for an empty change');
  assert.deepStrictEqual(h.calls.alert, []);
  assert.strictEqual(h.note.style.display, 'none', 'the "Saved" note never showed');
});

test('spend caps "Saved" note: a second save within 3 s keeps the note up for its own full 3 s', async () => {
  const h = capsHarness();
  h.capLoaded(h.els['st-cap-hub'], '5');
  const type = (v) => { h.els['st-cap-hub'].value = v; h.els['st-cap-hub'].l.input(); };
  type('7'); await h.saveSpendCaps({ quiet: true });
  assert.strictEqual(h.note.style.display, '', 'shown after the first save');
  h.c.at(2000);
  type('8'); await h.saveSpendCaps({ quiet: true });
  assert.deepStrictEqual(h.calls.fetch.map(b => b.hubDailyUsd), [7, 8]);
  h.c.at(3500);   // the first timer would have hidden it at 3000
  assert.strictEqual(h.note.style.display, '', 'still shown 1.5 s after the second save');
  h.c.at(5000);
  assert.strictEqual(h.note.style.display, 'none', 'hidden 3 s after the second save');
});

test('credit "Saved" note: a second save within 3 s keeps the note up for its own full 3 s', async () => {
  const code = `${fnSrc('saveCredit', 'async ')}\nreturn saveCredit;`;
  const note = { style: { display: 'none' } };
  const field = (v) => ({ value: v });
  const els = { 'st-credit-provider': field('anthropic'), 'st-credit-amount': field('200'), 'st-credit-day': field('1'), 'st-credit-saved': note };
  const doc = { getElementById: (id) => els[id] || null };
  const posts = [];
  const stSaveFetch = (url, o) => { posts.push(JSON.parse(o.body)); return Promise.resolve({ ok: true, json: async () => ({ credits: [] }) }); };
  const c = clock();
  const saveCredit = new Function('document', 'stSaveFetch', 'spendToday', 'paintCreditMeter', 'paintSpendSettings', 'fillCreditInputs', 'dialogGuard', 'alert', 'setTimeout', 'clearTimeout', code)(
    doc, stSaveFetch, null, () => {}, () => {}, () => {}, { markLoaded: () => {} }, () => {}, c.setTimeout, c.clearTimeout);
  await saveCredit({ quiet: true });
  assert.strictEqual(note.style.display, '');
  c.at(2000);
  await saveCredit({ quiet: true });
  assert.strictEqual(posts.length, 2);
  c.at(3500);
  assert.strictEqual(note.style.display, '', 'still shown 1.5 s after the second save');
  c.at(5000);
  assert.strictEqual(note.style.display, 'none');
});
