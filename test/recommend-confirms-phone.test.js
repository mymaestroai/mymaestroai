'use strict';
// The phone page (mobile.js) and the other pages (users, modules, local models, tiger team, welcome): no decision window.confirm is left
// (design 8c), every replaced prompt goes through confirmCard (lib/ui-confirm.js) with a recommendation whose words live in
// hubRecommend.DEFAULTS, the existing phone dialogs and the update card carry the line and the mark, and each changed page loads both scripts.
// Source-level checks plus the DEFAULTS words.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RC = require('../lib/ui-recommend.js');
const access = require('../lib/access.js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const codeLines = (src) => src.split('\n').map((t, i) => ({ n: i + 1, t })).filter((l) => !/^\s*\/\//.test(l.t));
const NATIVE_CONFIRM = /(?<![\w$.])(?:(?:window|globalThis)\.)?confirm\s*\(/;

const mobile = read('mobile.js');
const mLines = codeLines(mobile);

test('mobile.js: no decision window.confirm is left except the page-reload guard; the voice player\'s own confirm() is not a question', () => {
  const hits = mLines.filter((l) => NATIVE_CONFIRM.test(l.t));
  const unexpected = hits.filter((l) => !/confirm:\s*\(q\)\s*=>\s*window\.confirm\(q\)/.test(l.t) && !/^\s*confirm\(\);\s*$/.test(l.t) && !/const confirm = \(\) =>/.test(l.t));
  assert.deepEqual(unexpected.map((l) => l.n + ': ' + l.t.trim().slice(0, 120)), []);
  const reload = hits.filter((l) => /window\.confirm\(q\)/.test(l.t));
  assert.equal(reload.length, 1);
  assert.match(mobile.slice(mobile.lastIndexOf('createAppReloader(', mobile.indexOf(reload[0].t)), mobile.indexOf(reload[0].t)), /createAppReloader\(/);
});

test('mobile.js: the text prompts (a value, not a decision) stay as they are', () => {
  const prompts = mLines.filter((l) => /(?<![\w$.])prompt\s*\(/.test(l.t) && !/function prompt/.test(l.t));
  assert.deepEqual(prompts.map((p) => (/New name for|Name of the new folder/.exec(p.t) || [])[0]), ['New name for', 'Name of the new folder']);
});

function callsOf(lines) { return lines.filter((l) => /confirmCard\(/.test(l.t) && !/function confirmCard\(|const confirmCard =/.test(l.t)); }

function checkCalls(name, calls, min) {
  assert.ok(calls.length >= min, `${name}: sites ${calls.length}`);
  for (const l of calls) {
    const m = /, '([A-Za-z]+)', '(yes|no)'(?:, \{[^]*\})?\)/.exec(l.t);
    assert.ok(m, `${name} line ${l.n} has no key + recommended button: ${l.t.trim().slice(0, 140)}`);
    const w = RC.DEFAULTS[m[1]];
    assert.ok(w, `${name} line ${l.n}: no DEFAULTS.${m[1]}`);
    if (typeof w === 'object') assert.equal(w.choice, m[2], `${name} line ${l.n}: ${m[1]} recommends ${w.choice} in the table`);
  }
}

test('mobile.js: every replaced confirm passes a DEFAULTS key and the recommended button, and they agree with the table', () => {
  const calls = callsOf(mLines);
  checkCalls('mobile.js', calls, 13);
  const keys = new Set(calls.map((l) => /, '([A-Za-z]+)', '(?:yes|no)'/.exec(l.t)[1]));
  for (const k of ['modelSwitchError', 'modelSwitchFailed', 'stopTurn', 'teamLinesRemove', 'gitAside', 'updateBusy', 'passkeyRemove', 'restartBusyJobs', 'agentTidyMemory', 'fileReplace', 'fileDelete']) assert.ok(keys.has(k), 'missing ' + k);
});

test('mobile.js: confirmCard uses hubConfirm.yesNo and the table\'s why', () => {
  const i = mobile.indexOf('function confirmCard(');
  assert.ok(i > 0);
  const body = mobile.slice(i, mobile.indexOf('\n}', i));
  assert.match(body, /hubConfirm\.yesNo\(/);
  assert.match(body, /recWords\(key\)/);
  assert.match(mobile.slice(mobile.indexOf('function recWords('), mobile.indexOf('function recLine(')), /hubRecommend\.DEFAULTS\[key\]/);
});

test('mobile.js: the functions that now await are async', () => {
  for (const name of ['updateNowFromPhone', 'stopRemoteTurn', 'teamSetupUndo']) assert.match(mobile, new RegExp('async function ' + name + '\\('), name);
  assert.match(mobile, /\$\('upd-force'\)\.addEventListener\('click', async \(\) =>/);
});

test('mobile.js: the phone dialogs carry the line and mark (restart, clear chat, pacing, stop task, build team, clear space)', () => {
  for (const re of [
    /recLine\(\$\('restart-confirm'\), 'restartNow', \$\('restart-no'\)\)/,
    /recLine\(\$\('confirm'\), 'newSession', \$\('confirm-no'\)\)/,
    /recLine\(\$\('pacing-confirm'\), 'pacingResume', slowed\.length \? \$\('pacing-no'\) : null\)/,
    /recLine\(d, 'taskStop', d\.querySelector\('#stop-task-ask-keep'\)\)/,
    /recLine\(d, 'teamOffer', d\.querySelector\('#build-team-ask-yes'\)\)/,
    /why: \(hubRecommend\.DEFAULTS\.clearSpace \|\| \{\}\)\.why/,   // the shared clear-space block (same text as app.js), Cancel recommended
  ]) assert.match(mobile, re, String(re));
  assert.ok(read('app.js').includes('(hubRecommend.DEFAULTS.clearSpace || {}).why'), 'the computer\'s copy of the shared block says the same');
  const rl = mobile.slice(mobile.indexOf('function recLine('), mobile.indexOf('function loadJson('));
  assert.match(rl, /hubRecommend\.el\(rec, document\)/);
  assert.match(rl, /hubRecommend\.mark\(/);
  assert.match(rl, /old\.remove\(\)/, 'a reused dialog does not stack lines');
});

test('mobile.js: the update card and sheet recommend from the data: blocked, security, busy, quiet', () => {
  const i = mobile.indexOf('function updateRecLine(');
  const body = mobile.slice(i, mobile.indexOf('\n}', i));
  assert.match(body, /s\.blocked \? \['updateCardBlocked', 'details'\]/);
  assert.match(body, /s\.security \? \['updateCardSecurity', 'now'\]/);
  assert.match(body, /busy \? \['updateCardBusy', 'later'\] : \['updateCardQuiet', 'now'\]/);
  assert.match(body, /agents\.some\(a => isBusy\(a\.name\)\)/);
  const card = mobile.slice(mobile.indexOf('function paintUpdateCard('), mobile.indexOf('function updateRecLine('));
  assert.match(card, /updateRecLine\(card, s\)/);
  assert.match(mobile.slice(mobile.indexOf('async function openUpdatePrompt('), mobile.indexOf('async function updateLater(')), /updateRecLine\(d, s\)/);
});

test('the update card words exist, one per case, and read as plain words', () => {
  for (const k of ['updateCardBlocked', 'updateCardSecurity', 'updateCardBusy', 'updateCardQuiet']) assert.ok(RC.DEFAULTS[k], k);
});

// ── the other pages ─────────────────────────────────────────────────────────────────────────────────────────
const PAGES = {
  'users.html': { min: 1 },
  'modules.html': { min: 1 },
  'local-models.html': { min: 3 },
  'tiger-team.html': { min: 2 },
};
for (const [file, { min }] of Object.entries(PAGES)) {
  test(`${file}: loads both scripts, no decision confirm( is left, every replaced site carries a recommendation`, () => {
    const src = read(file);
    assert.match(src, /<script src="\/ui-recommend\.js"><\/script>/);
    assert.match(src, /<script src="\/ui-confirm\.js"><\/script>/);
    assert.ok(src.indexOf('/ui-recommend.js') < src.indexOf('/ui-confirm.js'), 'ui-recommend.js first');
    const lines = codeLines(src);
    assert.deepEqual(lines.filter((l) => NATIVE_CONFIRM.test(l.t)).map((l) => l.n + ': ' + l.t.trim().slice(0, 100)), []);
    checkCalls(file, callsOf(lines), min);
    assert.match(src, /hubConfirm\.yesNo\(/);
  });
}

test('users.html: the Delete user and Reset two-factor panels show the line above their buttons and mark Cancel', () => {
  const src = read('users.html');
  const i = src.indexOf('function panelRec(');
  const body = src.slice(i, src.indexOf('\n  }', i));
  assert.match(body, /choice: 'Cancel'/);
  assert.match(body, /hubRecommend\.el\(rec, document\)/);
  assert.match(body, /hubRecommend\.mark\(/);
  assert.match(src, /panelRec\(p, 'userTotpReset'\)/);
  assert.match(src, /panelRec\(p, 'userDelete'\)/);
});

test('tiger-team.html: the evidence and name prompts (free text) stay; the two decisions are cards', () => {
  const src = read('tiger-team.html');
  const prompts = codeLines(src).filter((l) => /(?<![\w$.])prompt\(/.test(l.t));
  assert.equal(prompts.length, 3);
  assert.match(src, /confirmCard\('Record this verified outcome[^]*'tigerRecordOutcome', 'no'/);
  assert.match(src, /confirmCard\('Delete this saved session\?', 'tigerSessionDelete', 'no'/);
});

test('local-models.html: the text prompt (Test prompt) stays as it is', () => {
  const src = read('local-models.html');
  assert.match(src, /window\.prompt\('Test prompt'/);
});

test('welcome.html: loads both scripts; each decision step carries the line and the mark', () => {
  const src = read('welcome.html');
  assert.match(src, /<script src="\/ui-recommend\.js"><\/script>/);
  assert.match(src, /<script src="\/ui-confirm\.js"><\/script>/);
  assert.deepEqual(codeLines(src).filter((l) => NATIVE_CONFIRM.test(l.t)).map((l) => l.n), []);
  const fn = src.slice(src.indexOf('function recLineBefore('), src.indexOf('function show(id, step)'));
  assert.match(fn, /hubRecommend\.el\(rec, document\)/);
  assert.match(fn, /hubRecommend\.mark\(/);
  for (const re of [
    /recLineBefore\(\$\('f-totp'\), 'welcomeTwoFactor', 'Turn on two-factor'/,
    /recLineBefore\(\$\('r-back'\)\.parentNode, 'welcomeRestore', 'Back'/,
    /recLineBefore\(\$\('rc-cancel'\)\.parentNode, 'welcomeRestore', 'Back'/,
    /recLineBefore\(\$\('team-opt'\), 'teamCard', 'Create this team when I start'/,
    /recLineBefore\(\$\('hello'\), 'welcomeInterview', 'Start the setup interview'/,
    /recLineBefore\(document\.querySelector\('#s-ai \.options'\), aiRec\[0\], aiRec\[1\], aiHeads, 'rec-ai'\)/,
    /\$\('o-claude'\)\.classList\.add\('open'\);\s*\n\s*paintAiRec\(p\);/,
  ]) assert.match(src, re, String(re));
  // the AI step follows what was found: Claude found -> Claude, else ChatGPT found -> ChatGPT, else the fixed fallback (Claude)
  assert.match(src, /p\.claude \? \['welcomeClaudeFound', 'A Claude subscription'\] : p\.chatgpt \? \['welcomeChatGptFound', 'A ChatGPT subscription'\] : \['welcomeAi', 'A Claude subscription'\]/);
  // the search step follows the page: a saved key -> use it; a set-up service -> Continue; else Test and save
  const s = src.slice(src.indexOf('function searchRecPaint('), src.indexOf('function searchMarkDone('));
  assert.match(s, /'Use my Perplexity key for web search'/);
  assert.match(s, /'welcomeSearchReady', 'Continue'/);
  assert.match(s, /'Test and save'/);
  assert.match(src.slice(src.indexOf('function searchMarkDone('), src.indexOf('function searchReady(')), /searchRecPaint\(\)/);
});

test('welcome.html: the two scripts are served before sign-in (the page loads them before there is an account)', () => {
  assert.ok(access.PUBLIC_EXACT.has('/ui-recommend.js'));
  assert.ok(access.PUBLIC_EXACT.has('/ui-confirm.js'));
  const sf = read('lib/static-files.js');
  assert.match(sf, /\['ui-recommend\.js', 'lib\/ui-recommend\.js'\]/);
  assert.match(sf, /\['ui-confirm\.js', 'lib\/ui-confirm\.js'\]/);
});

test('the words of this part: plain, at most 200 characters, no agent or tool names, and the table says which button', () => {
  const keys = ['stopTurn', 'pacingResume', 'clearSpace', 'localSwapInstall', 'localLlamaBuild', 'localModelRemove', 'moduleRemove', 'userTotpReset', 'userDelete', 'tokenRevoke',
    'tigerRecordOutcome', 'tigerSessionDelete', 'welcomeTwoFactor', 'welcomeRestore', 'welcomeInterview', 'welcomeAi', 'welcomeClaudeFound', 'welcomeChatGptFound', 'welcomeSearchReady'];
  // the two client-found lines name the app by design ("The ChatGPT app is already installed here; sign in with your own ChatGPT account."),
  // so they are the only why's that may say the name
  const named = new Set(['welcomeClaudeFound', 'welcomeChatGptFound']);
  for (const k of keys) {
    const w = RC.DEFAULTS[k];
    assert.ok(w && typeof w.choice === 'string' && w.choice && typeof w.why === 'string', k);
    assert.ok(w.why.length > 0 && w.why.length <= RC.WHY_MAX, `${k}: ${w.why.length}`);
    if (!named.has(k)) assert.ok(!/\b(Claude|ChatGPT|Codex|Anthropic|OpenAI|Gemini|Perplexity)\b|\bapi\/|[a-z]+_[a-z]+\(/.test(w.why), `${k} names an agent or a tool`);
  }
  assert.equal(RC.DEFAULTS.welcomeClaudeFound.why, 'The Claude app is already installed here; sign in with your own Claude account.');
  assert.equal(RC.DEFAULTS.welcomeChatGptFound.why, 'The ChatGPT app is already installed here; sign in with your own ChatGPT account.');
  // the keys the phone asks with 'yes' / 'no' agree with the table
  for (const [k, c] of [['stopTurn', 'no'], ['localSwapInstall', 'yes'], ['localLlamaBuild', 'no'], ['userDelete', 'no'], ['tokenRevoke', 'no']]) assert.equal(RC.DEFAULTS[k].choice, c, k);
});
