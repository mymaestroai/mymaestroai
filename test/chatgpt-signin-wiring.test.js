'use strict';
// ChatGPT one-button sign-in wiring (readiness, health, For your review, app.js, mobile.js, server.js). Offline; window.CodexSignin is not needed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const R = require('../lib/ui-review.js');
const { createSystemHealth } = require('../lib/system-health');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const FIX = { label: 'Sign in to ChatGPT', kind: 'chatgpt-signin' };

test('ui-review: a readiness item with action chatgpt-signin gets the Sign in to ChatGPT fix', () => {
  const r = R.build({ readiness: { items: [{ id: 'chatgpt-signin', level: 'critical', title: '1 agent uses ChatGPT through Codex but it is not signed in', detail: 'x.', fix: 'Press it.', action: 'chatgpt-signin' }] }, now: NOW });
  assert.deepStrictEqual(r.problems[0].fix, FIX);
});

test('ui-review: a health item with action chatgpt-signin gets the same fix', () => {
  const r = R.build({ health: { items: [{ id: 'health-signin-codex', level: 'critical', title: "ChatGPT (Codex) is not signed in: 1 agent can't answer", action: 'chatgpt-signin' }] }, now: NOW });
  assert.deepStrictEqual(r.problems[0].fix, FIX);
});

test('ui-review: the checklist item and the health item are ONE condition; the one with the fix wins', () => {
  const ready = { id: 'chatgpt-signin', level: 'critical', title: '2 agents use ChatGPT through Codex but it is not signed in', detail: 'Needs a sign-in.', fix: 'Press Sign in to ChatGPT.', action: 'chatgpt-signin' };
  const health = { id: 'health-signin-codex', level: 'critical', title: "ChatGPT (Codex) is not signed in: 2 agents can't answer", detail: '', fix: 'Open Settings.' };
  const r = R.build({ readiness: { items: [ready] }, health: { items: [health] }, now: NOW });
  const mine = r.problems.filter((p) => /chatgpt|codex/i.test(p.id));
  assert.strictEqual(mine.length, 1, JSON.stringify(r.problems.map((p) => p.id)));
  assert.deepStrictEqual(mine[0].fix, FIX);
  // the fix only on the health side: it still wins
  const r2 = R.build({ readiness: { items: [{ ...ready, action: undefined }] }, health: { items: [{ ...health, action: 'chatgpt-signin' }] }, now: NOW });
  const m2 = r2.problems.filter((p) => /chatgpt|codex/i.test(p.id));
  assert.strictEqual(m2.length, 1);
  assert.deepStrictEqual(m2[0].fix, FIX);
});

test('system-health: the not-signed-in ChatGPT item carries action chatgpt-signin; the signed-in one none', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-wiring-'));
  let signIns = [{ id: 'codex', name: 'ChatGPT (Codex)', agents: 2, signedIn: false }];
  const sh = createSystemHealth({
    probes: { disk: async () => ({ filesystems: [], errors: [] }), memory: async () => ({ totalBytes: 1, availableBytes: 1 }) },
    stateFile: path.join(dir, 's.json'), signIns: async () => signIns, limitMs: 500, notify: async () => ({ sent: 0 }), log: () => {},
  });
  let v = await sh.run({ trigger: 'manual', full: false });
  const it = v.items.find((i) => i.id === 'health-signin-codex');
  assert.strictEqual(it.level, 'critical');
  assert.strictEqual(it.action, 'chatgpt-signin');
  signIns = [{ id: 'codex', name: 'ChatGPT (Codex)', agents: 2, signedIn: true }];
  v = await sh.run({ trigger: 'manual', full: false });
  assert.strictEqual(v.items.find((i) => i.id === 'health-signin-codex').action, undefined);
});

test('app.js: reviewFixHtml draws rv-gsignin; banner, list, checklist and health rows fill it with CodexSignin.healthButton', () => {
  const app = read('app.js');
  assert.match(app, /f\.kind === 'chatgpt-signin'\) return `<span class="rv-gsignin"/);
  assert.match(app, /querySelectorAll\('\.rv-gsignin'\)[\s\S]{0,200}CodexSignin\.healthButton\(\{ action: 'chatgpt-signin' \}\)/);
  assert.strictEqual((app.match(/querySelectorAll\('\.rv-gsignin'\)/g) || []).length, 2, 'banner and list');
  assert.strictEqual((app.match(/CodexSignin\.healthButton\(items\[idx\]\)/g) || []).length, 2, 'checklist and health rows');
});

test('app.js: Settings ChatGPT row: the Sign in button opens the panel; Check stays; the row re-checks after mm:chatgpt-signed-in', () => {
  const app = read('app.js');
  assert.match(app, /<button class="st-test-btn" id="st-chatgpt-signin">Sign in to ChatGPT<\/button>/);
  assert.match(app, /id="st-chatgpt-check">Check<\/button>/);
  assert.match(app, /getElementById\('st-chatgpt-signin'\)[\s\S]{0,200}CodexSignin\.openPanel\(\{\}\)/);
  assert.match(app, /addEventListener\('mm:chatgpt-signed-in', window\.__stChatgptSignedIn\)/);
  assert.match(app, /window\.__stChatgptSignedIn = \(\) => \{[^\n]*loadChatGPTRow\(\)/);
  assert.doesNotMatch(app, /st-chatgpt-term/);
});

test('app.js and mobile.js: mm:chatgpt-signed-in calls rvAfterSignIn, on lines apart from the Claude listener', () => {
  const app = read('app.js'), mob = read('mobile.js');
  assert.match(app, /window\.addEventListener\('mm:chatgpt-signed-in', \(\) => \{ rvAfterSignIn\(\)/);
  assert.match(mob, /window\.addEventListener\('mm:chatgpt-signed-in', \(\) => \{\s*rvAfterSignIn\(\)/);
  assert.match(app, /window\.addEventListener\('mm:claude-signed-in', \(\) => \{\s*rvAfterSignIn\(\)\.catch\(\(\) => \{\}\);   \/\/ health re-run, wait, then the banner \(see rvAfterSignIn\)\s*try \{ const h = document\.getElementById\('st-claude-account'\)/, 'Claude listener unchanged');
});

test('mobile.js: the banner draws rvb-gsignin with the ChatGPT button; the Subscriptions sheet has a ChatGPT line after the Claude one', () => {
  const mob = read('mobile.js');
  assert.match(mob, /f\.kind === 'chatgpt-signin' \? ' <span class="rvb-gsignin"><\/span>'/);
  assert.match(mob, /querySelector\('\.rvb-gsignin'\)[\s\S]{0,200}CodexSignin\.healthButton\(\{ action: 'chatgpt-signin' \}\)/);
  const i = mob.indexOf('function openSubsSheet()');
  const body = mob.slice(i, i + 700);
  assert.ok(body.indexOf('subsClaudeAccount(sh);') > 0 && body.indexOf('subsChatgptRow(sh);') > body.indexOf('subsClaudeAccount(sh);'));
  assert.match(mob, /function subsChatgptRow\(sh\)[\s\S]{0,2500}api\('\/api\/welcome\/chatgpt-status'\)/);
  assert.match(mob, /function subsChatgptRow\(sh\)[\s\S]{0,2500}CodexSignin\.healthButton/);
});

test('server.js: the ChatGPT sign-in onDone queues a quick health run like the Claude one', () => {
  const s = read('server.js');
  const i = s.indexOf("require('./lib/codex-signin-routes').handle");
  const blk = s.slice(i, s.indexOf('// ── Health check (lib/system-health)', i));
  assert.match(blk, /onDone: \(\) => \{\s*const sh = require\('\.\/lib\/system-health\/wire'\)\.getSystemHealth\(\);\s*if \(sh\.settings\(\)\.enabled\) Promise\.resolve\(\)\.then\(\(\) => sh\.run\(\{ trigger: 'signin', full: false \}\)\)/);
  assert.ok(!blk.includes('isRunning'));
});

test('sdk-chat.js: the Codex missing and signed-out texts point at Settings, not a terminal', () => {
  const s = read('lib/sdk-chat.js');
  assert.ok(s.includes('An admin can press Sign in to ChatGPT in Settings (ChatGPT subscription row) and follow the steps; no terminal is needed.'));
  assert.ok(!s.includes('mymaestro connect chatgpt') && !s.includes('codex login --device-auth'));
});

test('wording: the ChatGPT-is-not-signed-in sentence replaces the Codex wording; the Sign in buttons show only when signed out', () => {
  const usage = read('lib/codex-usage.js'), app = read('app.js'), mob = read('mobile.js');
  assert.ok(!/Codex (isn't|is not) signed in to ChatGPT/.test(usage + app + mob));
  assert.ok(usage.includes('"ChatGPT isn\'t signed in."'));
  assert.ok(app.includes('d.installed ? "ChatGPT isn\'t signed in." : \'Not connected\''));
  assert.ok(app.includes("'Connected as ' + cgAcct.email"), 'the account line is kept');
  assert.match(app, /if \(gin\) gin\.hidden = !!d\.signedIn;/);
  assert.match(mob, /signBtn\.hidden = !!\(d && d\.signedIn\)/);
  assert.ok(mob.includes("'ChatGPT: signed in as ' + acct.email"));
});
