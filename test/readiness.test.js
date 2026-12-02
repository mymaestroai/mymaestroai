'use strict';
// Readiness (lib/readiness): the hub checks its own machine and says what is missing and what to do, in the words
// of the platform it runs on. Fake dependencies describe a Mac with nothing set up, a Mac with members and no Docker,
// and a ready Linux box. Source pins cover the route, the Settings box, the banner, the Users page and the chat notice.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createReadiness } = require('../lib/readiness');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const byId = (r, id) => r.items.find(i => i.id === id);

test('a fresh Mac install updated from before multi-user: no account, no Docker, no poppler; every fix names the Mac way', async () => {
  const r = await createReadiness({
    platform: 'darwin', hasUsers: () => false, setupNeeded: () => false, hasSdkCredentials: () => true,
    agents: async () => [{ name: 'maestro', model: 'claude-sdk/claude-fable-5-1' }],
    sandboxStatus: async () => ({ docker: false, imageReady: false }), fetchStatus: async () => ({ renderer: false, pdftotext: false }),
    searchChain: () => ['duckduckgo'], supervisor: () => 'none', exposed: () => false,
  }).check();
  assert.strictEqual(r.mac, true);
  assert.strictEqual(byId(r, 'accounts').level, 'critical');
  assert.deepStrictEqual(byId(r, 'accounts').action, { label: 'Create the admin account', href: '/welcome' });
  assert.strictEqual(byId(r, 'docker').level, 'info', 'no members yet: Docker is advice, not an alarm');
  assert.match(byId(r, 'docker').fix, /Docker Desktop for Mac/);
  assert.match(byId(r, 'poppler').fix, /brew install poppler/);
  assert.match(byId(r, 'browser-render').fix, /playwright install firefox/);
  assert.strictEqual(byId(r, 'search').level, 'warn', 'DuckDuckGo alone is the thin fallback: a warning now, not advice');
  assert.match(byId(r, 'supervisor').title, /no launchd service/);
  assert.strictEqual(byId(r, 'provider').level, 'ok');
  assert.strictEqual(r.critical, 1);
  assert.strictEqual(byId(r, 'exposed'), undefined);
});

test('a Mac with a member and no Docker: critical, with the consequence spelled out; tools=client warns about the sign-in', async () => {
  const r = await createReadiness({
    platform: 'darwin', hasUsers: () => true, listUsers: () => [{ login: 'owner', role: 'admin', totpEnabled: true }],
    agents: async () => [{ name: 'kid', model: 'claude-sdk/claude-sonnet-5-5', owner: 'm1', sandbox: 'inherit' }],
    isMemberOwned: (a) => a.owner === 'm1', getSetting: (k) => (k === 'toolsDefault' ? 'client' : undefined),
    hasSdkCredentials: () => true,
    sandboxStatus: async () => ({ docker: false, imageReady: false }), fetchStatus: async () => ({ renderer: true, pdftotext: true }), searchChain: () => ['perplexity', 'duckduckgo'], supervisor: () => 'launchd',
  }).check();
  const d = byId(r, 'docker');
  assert.strictEqual(d.level, 'critical');
  assert.match(d.title, /Docker is missing and 1 agent needs a sandbox/);
  assert.match(d.detail, /get NO shell or file tools/);
  assert.strictEqual(byId(r, 'tools-default').level, 'warn');
  assert.match(byId(r, 'tools-default').fix, /set to hub/);
  assert.strictEqual(byId(r, 'accounts').level, 'ok');
  assert.strictEqual(byId(r, 'poppler').level, 'ok');
  assert.strictEqual(byId(r, 'search').level, 'ok');
  assert.strictEqual(byId(r, 'supervisor').level, 'ok');
});

test('Docker present but no image: a one-click build action; sign-in missing for Claude agents is critical with the button sentence and no command', async () => {
  const r = await createReadiness({
    platform: 'linux', hasUsers: () => true, listUsers: () => [{ login: 'a', role: 'admin', totpEnabled: false }],
    agents: async () => [{ name: 'w', model: 'claude-sdk/claude-sonnet-5-5', sandbox: 'container' }], hasSdkCredentials: () => false,
    sandboxStatus: async () => ({ docker: true, imageReady: false }), fetchStatus: async () => ({ renderer: true, pdftotext: true }), searchChain: () => ['brave', 'duckduckgo'], supervisor: () => 'systemd',
  }).check();
  assert.strictEqual(byId(r, 'sandbox-image').level, 'critical');
  assert.deepStrictEqual(byId(r, 'sandbox-image').action, { label: 'Build the sandbox image', api: '/api/sandbox/build', method: 'POST' });
  assert.strictEqual(byId(r, 'claude-signin').level, 'critical');
  assert.match(byId(r, 'claude-signin').fix, /Press Sign in again in Settings → Status and follow the steps on the page\. No restart is needed\./);
  assert.doesNotMatch(byId(r, 'claude-signin').fix, /mymaestro connect|terminal/i);
  assert.strictEqual(byId(r, 'totp').level, 'warn');
  assert.match(byId(r, 'supervisor').title, /Supervised by systemd/);
  assert.strictEqual(r.critical, 2);
});

test('network-exposed with no accounts is its own critical item; a failed last restart turns the supervisor line into a warning', async () => {
  const r = await createReadiness({
    platform: 'linux', hasUsers: () => false, exposed: () => true, setupNeeded: () => true,
    sandboxStatus: async () => ({ docker: true, imageReady: true, containers: [] }), fetchStatus: async () => ({ renderer: true, pdftotext: true }), searchChain: () => ['searxng', 'duckduckgo'],
    supervisor: () => 'none', restartTail: () => ({ restart: { tail: '[relaunch] 2026-10-13 20:54:25 ❌ the new server did not answer /api/health within 90 s; see x' } }),
  }).check();
  assert.strictEqual(byId(r, 'exposed').level, 'critical');
  assert.strictEqual(byId(r, 'provider').level, 'critical');
  assert.strictEqual(byId(r, 'sandbox').level, 'ok');
  assert.strictEqual(byId(r, 'supervisor').level, 'warn');
  assert.match(byId(r, 'supervisor').detail, /last restart: ❌ the new server did not answer/);
  assert.strictEqual(r.critical, 3);
});

test('wiring: admin route, Settings checklist, admin banner, Users page note, chat notice with the platform fix', () => {
  const server = read('server.js');
  assert.match(server, /pathname === '\/api\/readiness' && req\.method === 'GET'/);
  assert.match(server, /getReadiness\(\{ exposed: \(\) => !!BIND\.exposed, setupNeeded: \(\) => isSetupNeeded\(\) \}\)\.check\(\)/);
  const app = read('app.js');
  assert.match(app, /<div class="st-section" id="st-ready-section"><h4>Setup checklist<\/h4>/);
  assert.match(app, /setTimeout\(loadReadiness, 0\);/);
  for (const fn of ['loadReadiness', 'readinessAction']) assert.match(app, new RegExp(`async function ${fn}\\(`), fn);
  assert.doesNotMatch(app, /paintReadinessBanner|hub-readiness-notice/, 'the setup banner is gone: a critical checklist item is a Fix now item in the one banner (P4-15)');
  const R = require('../lib/ui-review.js').build({ readiness: { items: [{ id: 'claude-signin', level: 'critical', title: 'Claude is not signed in' }, { id: 'accounts', level: 'critical', title: 'No admin' }, { id: 'provider', level: 'critical', title: 'No provider' }] }, setup: { setupNeeded: true } });
  assert.deepStrictEqual(R.fix.map((p) => p.id), ['provider', 'ready:claude-signin'], 'the two states with their own lines (accounts, provider) are not doubled when their own source supplied them');
  const users = read('users.html');
  assert.match(users, /id="invite-readiness"/);
  assert.match(users, /fetch\('\/api\/readiness'/);
  const sdk = read('lib/sdk-chat.js');
  // security R2: the notice takes the reason the box was withheld (ECREDPURGE has its own text); the Docker notice is unchanged
  assert.match(sdk, /function sandboxWithheldNotice\(code = null\)[\s\S]*Install Docker Desktop for Mac[\s\S]*Setup checklist/);
  assert.match(sdk, /if \(sandboxWithheld\) sendSSE\(res, makeChunk\(sandboxWithheldNotice\(hands\.withheldCode\), sdkModel\)\);/);
  assert.match(sdk, /if \(sseRes\) sendSSE\(sseRes, makeChunk\(sandboxWithheldNotice\(hands\.withheldCode\), 'gateway'\)\);/, 'gateway agents are told too');
});

test('agents on ChatGPT with Codex signed out: critical, with the command that fixes it; signed in or no such agents: quiet', async () => {
  const base = { hasUsers: () => true, setupNeeded: () => false, hasSdkCredentials: () => true, sandboxStatus: async () => ({ docker: true, imageReady: true }), fetchStatus: async () => ({ renderer: true, pdftotext: true }), searchChain: () => ['perplexity'], supervisor: () => 'systemd', exposed: () => false };
  const agents = async () => [{ name: 'maestro', model: 'codex-cli/gpt-x' }];
  const out = await createReadiness({ ...base, agents, hasCodexSignIn: async () => false }).check();
  assert.strictEqual(byId(out, 'chatgpt-signin').level, 'critical');
  assert.match(byId(out, 'chatgpt-signin').title, /1 agent uses ChatGPT through Codex/);
  assert.strictEqual(byId(out, 'chatgpt-signin').action, 'chatgpt-signin');
  assert.strictEqual(byId(out, 'chatgpt-signin').fix, 'Press Sign in to ChatGPT and follow the steps on the page. No restart is needed.');
  assert.doesNotMatch(JSON.stringify(byId(out, 'chatgpt-signin')), /mymaestro|terminal/);
  assert.strictEqual(byId(await createReadiness({ ...base, agents, hasCodexSignIn: async () => true }).check(), 'chatgpt-signin'), undefined);
  assert.strictEqual(byId(await createReadiness({ ...base, agents: async () => [{ name: 'a', model: 'claude-sdk/x' }], hasCodexSignIn: () => false }).check(), 'chatgpt-signin'), undefined);
});

test('agents on ChatGPT with Codex itself missing (a Node.js update took it): critical, says Codex is not installed, one fix command', async () => {
  const base = { hasUsers: () => true, setupNeeded: () => false, hasSdkCredentials: () => true, sandboxStatus: async () => ({ docker: true, imageReady: true }), fetchStatus: async () => ({ renderer: true, pdftotext: true }), searchChain: () => ['perplexity'], supervisor: () => 'systemd', exposed: () => false };
  const agents = async () => [{ name: 'maestro', model: 'codex-cli/gpt-x' }, { name: 'b', model: 'codex-cli/gpt-y' }];
  let asked = 0;
  const out = await createReadiness({ ...base, agents, hasCodexBinary: () => false, hasCodexSignIn: async () => { asked++; return false; } }).check();
  const item = byId(out, 'chatgpt-signin');
  assert.strictEqual(item.level, 'critical');
  assert.match(item.title, /2 agents use ChatGPT through Codex but Codex is not installed/);
  assert.strictEqual(item.action, 'chatgpt-signin');
  assert.strictEqual(item.fix, 'Press Sign in to ChatGPT and follow the steps on the page. No restart is needed.');
  assert.doesNotMatch(JSON.stringify(item), /mymaestro|terminal/);
  assert.strictEqual(asked, 0, 'the sign-in is not asked of a program that is not there');
  assert.strictEqual(byId(await createReadiness({ ...base, agents: async () => [{ name: 'a', model: 'claude-sdk/x' }], hasCodexBinary: () => false }).check(), 'chatgpt-signin'), undefined, 'no ChatGPT agents: quiet');
});

test('the memory check\'s line joins the checklist with its link to Settings → Status → Memory', async () => {
  const r = await createReadiness({
    platform: 'linux', hasUsers: () => true, listUsers: () => [{ role: 'admin', totpEnabled: true, login: 'a' }], setupNeeded: () => false, hasSdkCredentials: () => true,
    sandboxStatus: async () => ({ docker: true, imageReady: true }), fetchStatus: async () => ({ renderer: true, pdftotext: true }),
    searchChain: () => ['brave'], supervisor: () => 'systemd',
    memoryItems: () => [{ id: 'memory', level: 'warn', title: '1 agent needs attention for memory', detail: 'Doc: some records aren\'t loading.', fix: 'Settings → Status → Memory says what each one needs.', action: { label: 'Open Memory', href: '/?memory=1' } }],
  }).check();
  assert.deepStrictEqual([byId(r, 'memory').level, byId(r, 'memory').action.href, r.warnings], ['warn', '/?memory=1', 1]);
  const broken = await createReadiness({ memoryItems: () => { throw new Error('no file'); }, hasUsers: () => true, sandboxStatus: async () => ({ docker: true, imageReady: true }) }).check();
  assert.strictEqual(byId(broken, 'memory'), undefined, 'a check that fails adds nothing and stops nothing');
});


test('admin two-factor optional: the totp warning becomes an info item; required output is unchanged', async () => {
  const mk = (admins, setting) => createReadiness({
    platform: 'linux', hasUsers: () => true, listUsers: () => admins, getSetting: (k) => (k === 'requireAdmin2fa' ? setting : undefined),
  }).check();
  const off = { login: 'owner', role: 'admin', totpEnabled: false };
  const on = { login: 'sam', role: 'admin', totpEnabled: true };
  const opt = await mk([off, on], false);
  assert.strictEqual(byId(opt, 'totp'), undefined);
  assert.strictEqual(byId(opt, 'admin-2fa-optional').level, 'info');
  assert.strictEqual(byId(opt, 'admin-2fa-optional').title, 'Two-factor sign-in is optional for admins');
  assert.strictEqual(byId(opt, 'admin-2fa-optional').fix, 'Settings, Security');
  const allOn = await mk([on], false);
  assert.strictEqual(byId(allOn, 'admin-2fa-optional'), undefined);
  assert.strictEqual(byId(allOn, 'accounts').level, 'ok');
  for (const v of [undefined, true, 'false', null]) {
    const r = await mk([off], v);
    assert.strictEqual(byId(r, 'totp').level, 'warn');
    assert.strictEqual(byId(r, 'totp').title, '1 admin account without two-factor');
    assert.strictEqual(byId(r, 'admin-2fa-optional'), undefined);
  }
});

test('an agent kept to itself counts as boxed even when it says sandbox off (the same rule as lib/sandbox mode()); the admin default counts too', async () => {
  const base = {
    platform: 'linux', hasUsers: () => true, listUsers: () => [{ login: 'a', role: 'admin', totpEnabled: true }],
    hasSdkCredentials: () => true, sandboxStatus: async () => ({ docker: false, imageReady: false }),
    fetchStatus: async () => ({ renderer: true, pdftotext: true }), searchChain: () => ['brave', 'duckduckgo'], supervisor: () => 'systemd',
  };
  const kept = await createReadiness({ ...base, agents: async () => [{ name: 'k', model: 'openai/gpt-5.6', sandbox: 'off', isolated: true }] }).check();
  assert.strictEqual(byId(kept, 'docker').level, 'critical', 'Docker missing matters: the kept agent needs its box');
  assert.match(byId(kept, 'docker').title, /1 agent needs a sandbox/);
  const plain = await createReadiness({ ...base, agents: async () => [{ name: 'p', model: 'openai/gpt-5.6', sandbox: 'off' }] }).check();
  assert.strictEqual(byId(plain, 'docker').level, 'info', 'an ordinary agent outside a box: Docker is not needed yet');
  const adminDefault = await createReadiness({ ...base, getSetting: (k) => (k === 'sandboxDefaults' ? { admin: 'container' } : undefined), agents: async () => [{ name: 'p', model: 'openai/gpt-5.6' }] }).check();
  assert.strictEqual(byId(adminDefault, 'docker').level, 'critical', 'an admin-side agent boxed by the default needs Docker too');
});
