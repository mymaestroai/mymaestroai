'use strict';
// The Welcome page (first run), the hand-over to Maestro's setup interview, and Help (desktop ? button, phone menu,
// sign-in page). Source-string tests in the ui-*.test.js pattern.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const welcome = read('welcome.html');
const help = read('help.html');
const app = read('app.js');

test('Welcome: setup code, account, two-factor with recovery codes, one AI, then Maestro', () => {
  for (const id of ['s-code', 's-account', 's-totp', 's-recovery', 's-ai', 's-meet', 's-done', 's-member']) assert.ok(welcome.includes(`id="${id}"`), id);
  // changed on purpose (restart pick-up review): the account and the two-factor confirm are one-time calls (never re-sent after a network error)
  assert.match(welcome, /api\('POST', '\/api\/auth\/setup', \{ name, login, password, setupToken: setupCode \}, true\)/);
  assert.match(welcome, /api\('POST', '\/api\/auth\/totp\/begin', \{\}\)/);
  assert.match(welcome, /api\('POST', '\/api\/auth\/totp\/confirm', \{ code: \$\('t-code'\)\.value\.trim\(\) \}, true\)/);
  assert.match(welcome, /\$\('codes-go'\)\.disabled = !\$\('codes-ok'\)\.checked/, 'continue only after "I saved these codes"');
  assert.match(welcome, /minlength="12"/, 'matches the account password rule');
  for (const r of ["'/api/welcome/claude-check'", "'/api/welcome/api-key'", "'/api/welcome/local'"]) assert.ok(welcome.includes(r), r);
  assert.match(welcome, /if \(!state\.signedIn\) \{ location\.replace\('\/login\?next=' \+ encodeURIComponent\('\/welcome'\)\); return; \}/);
});

test('Welcome text is never built from markup: replies and errors go in as text', () => {
  const assigns = welcome.match(/innerHTML\s*=[^;]*;/g) || [];
  const allowed = [/^innerHTML = '<span class="spin"><\/span>';$/, /^innerHTML = window\.qrcode\.svg\(res\.body\.uri, \{ size: 168, margin: 2, dark: '#000', light: '#fff' \}\);$/, /^innerHTML = window\.qrcode\.svg\(link, \{ size: 160, margin: 2, dark: '#000', light: '#fff' \}\);$/];
  for (const a of assigns) assert.ok(allowed.some(re => re.test(a)), `only the spinner and the QR drawing use innerHTML: ${a}`);
  assert.strictEqual(assigns.length, 3, 'the spinner, the two-factor QR, the sign-in link QR');
  assert.match(welcome, /box\.append\(who, document\.createTextNode\(text\.trim\(\)\)\)/);
});

test('the hand-over: the first message starts the setup interview, then the app opens on Maestro\'s chat', () => {
  assert.match(welcome, /message: '\[First-time setup\] Hello! I just installed My Maestro AI and connected my first AI\. Please start the setup interview\.'/);
  assert.match(welcome, /location\.href = '\/\?agent=' \+ encodeURIComponent\(lead\.name\)/);
  // "/?agent=<name>" opens that chat once the agent list is in (lib/ui-open-target.js parses the page's address)
  assert.match(app, /agent: q\.get\('agent'\) \|\| ''/);
  assert.match(app, /const own = parseOpenTarget\(\{ type: 'open-target', url: location\.href \}, location\.origin\);[^]*?openTargets\.ready\(own\);/);
  assert.match(app, /let a = AGENTS\.find\(x => x\.name === t\.agent\);\n      if \(!a\) a = await showOwnerViewOf\(t\.agent\);\n      if \(a\) startSoloChat\(a\.name, a\.model\);/);
  const soul = read('templates/workspaces/maestro/SOUL.md');
  assert.match(soul, /When a message starts with \*\*\[First-time setup\]\*\*[\s\S]*read `SETUP-INTERVIEW\.md`/);
  const iv = read('templates/workspaces/maestro/SETUP-INTERVIEW.md');
  for (const s of ['## Step 1 — About them', '## Step 2 — Their team', '## Step 3 — Build each one', '## Step 4 — Show them', '## Step 5 — The phone', '## Step 6 — A security check of this computer', '## Step 7 — Wrap up', '## If something fails']) assert.ok(iv.includes(s), s);
  assert.match(iv, /\*\*You do the work\.\*\*/);
  assert.match(iv, /\*\*Model: they choose, with your help\.\*\* Ask it as the playbook's Step 4 says/);
  assert.match(iv, /nothing you do in this interview does/);
  assert.match(iv, /Do \*\*not\*\* use ask_user in that first reply/, 'the Welcome page cannot show question cards');
});

test('the setup interview offers a security check; the review only looks, and the owner runs anything that needs a password', () => {
  const iv = read('templates/workspaces/maestro/SETUP-INTERVIEW.md');
  assert.match(iv, /a quick demonstration, the phone app, a security check of this computer\)/, 'the first reply says it is coming');
  assert.match(iv, /## Step 6 — A security check of this computer \(offer it; skip it if they say no\)\n\nOffer it in one short message/);
  assert.match(iv, /If they say yes, follow `docs\/SECURITY-REVIEW\.md`/);
  assert.match(read('templates/workspaces/maestro/SOUL.md'), /follow `docs\/SECURITY-REVIEW\.md` in the install folder\. It only looks/);
  const rv = read('docs/SECURITY-REVIEW.md');
  for (const s of ['**Look first, change nothing.**', '**Never ask for a password.**', '**No secrets in the chat.**', '**This computer only.**', "**Don't fix the hub's packages yourself.**", '**Inside a sandbox you can\'t see the computer.**',
    'node scripts/security-check.js', 'Never add `--fix-modes` without a yes', '`ss -tuln`', '`netstat -an -p tcp | grep LISTEN`', '`systemctl is-active ufw firewalld`', '`tailscale funnel status`',
    '`apt list --upgradable`', '`softwareupdate -l`', '`npm audit --omit=dev`', '`fdesetup status`', '**Fix now**', '**Looks good**']) assert.ok(rv.includes(s), s);
  for (const line of rv.split('\n')) assert.doesNotMatch(line, /`(cat|less|more|head|tail)\b[^`]*(\.env|settings\.json)/, 'no command prints a secret file');
  assert.match(welcome, /helps you set up the phone app, and offers to check this computer for security problems\./);
  assert.ok(help.includes('id="security"') && help.includes('<a href="#security">Security</a>'));
  assert.match(help, /Ask <b>Maestro<\/b>: <i>"Check this computer's security\."<\/i>/);
  assert.match(read('docs/HUB-MAP.md'), /18\. \*\*Security review of the install and its computer\.\*\* Follow `docs\/SECURITY-REVIEW\.md`/);
});

test('Welcome: a ChatGPT subscription is a first-class choice, with one command, a real check, and its models for Maestro', () => {
  assert.ok(welcome.includes('id="o-chatgpt"'));
  assert.match(welcome, /<span class="t">A ChatGPT subscription<\/span>/);
  assert.ok(!welcome.includes('mymaestro connect chatgpt'), 'no terminal command on the first-run page');
  assert.ok(welcome.indexOf('id="o-claude"') < welcome.indexOf('id="o-chatgpt"') && welcome.indexOf('id="o-chatgpt"') < welcome.indexOf('id="o-key"'), 'between Claude and the API keys');
  assert.match(welcome, /api\('POST', '\/api\/welcome\/chatgpt-check', \{\}\)/);
  assert.match(welcome, /chatgptOk = true; say\('chatgpt-msg', [^;]*\); aiReady\(offerModels\('chatgpt', 'ChatGPT \(subscription\)', res\.body\.models, res\.body\.suggested\)\)/, 'the Meet step offers its models, the suggested one first');
  assert.match(welcome, /\$\('o-claude'\)\.classList\.add\('open'\);\s*\n\s*paintAiRec\(p\);\s*\n\s*if \(p\.claude\) \{/, 'the Claude card always opens first (then the recommendation line)');
  assert.ok(!welcome.includes("$('o-chatgpt').classList.add('open')"), 'the ChatGPT card never opens by itself');
  assert.match(welcome, /cardOpen\('o-claude'\) && \$\('c-flow'\)\.hidden \? claudeCheck : cardOpen\('o-chatgpt'\) && \$\('g-flow'\)\.hidden \? chatgptCheck : null/, 'coming back from the sign-in checks by itself, on either card');
  const access = require('../lib/access');
  for (const [p, m] of [['/api/welcome/chatgpt-check', 'POST'], ['/api/welcome/chatgpt-status', 'GET']]) assert.strictEqual(access.classifyRoute(p, m).kind, 'admin', p);
});

test('Settings: the ChatGPT subscription has its own row, with the same command and a real check', () => {
  assert.match(app, /<label>ChatGPT subscription<\/label>/);
  assert.match(app, /Press Sign in to ChatGPT; the sign-in page asks you to enter a code\./);
  assert.doesNotMatch(app, /run <code>mymaestro connect chatgpt<\/code> in a terminal/);
  assert.match(app, /setTimeout\(loadChatGPTRow, 0\)/);
  assert.match(app, /fetch\('\/api\/welcome\/chatgpt-status', \{ credentials: 'include' \}\)/);
  assert.match(app, /fetch\('\/api\/welcome\/chatgpt-check', \{ method: 'POST'/);
});

test('Help: the ? button opens it beside the chat; phone menu and sign-in page link to it; it is public', () => {
  assert.match(read('index.html'), /<button id="help-btn" class="header-btn" [^>]*onclick="openHelpPanel\(\)">\?<\/button>/);
  assert.match(app, /function openHelpPanel\(\) \{\s*\n\s*gsModal\(`<iframe src="\/help\?embed=1"/);
  assert.match(read('mobile.html'), /<a id="menu-help" href="\/help">&#x2753; Help<\/a>/);
  assert.match(read('login.html'), /<a href="\/help#trouble"[^>]*>Trouble signing in\? Help<\/a>/);
  const access = require('../lib/access');
  assert.deepStrictEqual(access.classifyRoute('/help'), { kind: 'public' });
  assert.ok(require('../lib/static-files').TOP_FILES.has('help.html') && require('../lib/static-files').TOP_FILES.has('welcome.html'));
});

test('Help covers the common tasks, the phone app, and what to do when the hub or the Claude sign-in fails', () => {
  for (const id of ['agents', 'models', 'work', 'family', 'phone', 'trouble', 'terminal']) assert.ok(help.includes(`id="${id}"`), id);
  assert.match(help, /The quickest way: ask Maestro\./);
  assert.match(help, /An admin presses <b>Sign in again<\/b> \(under the message, in the banner at the top, or in Settings → Status\) and follows the steps on the page\. To use a different Claude account, open Settings → Subscriptions and press <b>Sign in with a different account<\/b>\. Send your message again\. No restart is needed\./);
  assert.doesNotMatch(help, /mymaestro connect claude|type <code>claude<\/code> and press Enter/);
  assert.match(help, /<code>mymaestro status<\/code>, then <code>mymaestro restart<\/code>/);
  assert.match(help, /bash scripts\/tailscale-setup\.sh/);
  assert.match(help, /mymaestro reset-2fa you@example\.com/);
  assert.match(help, /Settings \(⚙ at the top right\) → LLM Providers/);
});

test('the browser tab and the phone app say My Maestro AI', () => {
  for (const f of ['index.html', 'mobile.html']) assert.match(read(f), /<title>My Maestro AI<\/title>/, f);
  assert.match(read('login.html'), /<title>My Maestro AI — Sign in<\/title>/);
  assert.strictEqual(JSON.parse(read('manifest.json')).name, 'My Maestro AI');
});

// ── The model select offers every connected provider's models ──
// Runs the page's own models-select block against a tiny stand-in for the select.
function modelSelect() {
  const src = welcome.slice(welcome.indexOf('// <models-select>'), welcome.indexOf('// </models-select>'));
  assert.ok(src.length > 50, 'the models-select block exists');
  const el = (tag) => ({ tag, children: [], label: '', value: '', selected: false,
    appendChild(c) { this.children.push(c); }, replaceChildren() { this.children = []; },
    insertBefore(c, ref) { this.children.splice(Math.max(0, this.children.indexOf(ref)), 0, c); },
    get firstChild() { return this.children[0] || null; },
    get options() { return this.children.flatMap(c => c.tag === 'optgroup' ? c.children : [c]); } });
  const sel = el('select');
  const handlers = {}; sel.addEventListener = (ev, fn) => { handlers[ev] = fn; };
  Object.defineProperty(sel, 'selectedValue', { get() { const o = sel.options; return (o.find(x => x.selected) || o[0] || {}).value; } });
  const api = new Function('$', 'document', `let chosenModel = ''; ${src}; return { offerModels, addModelOnTop, chosen: () => chosenModel };`)(() => sel, { createElement: el });
  // The person picks a model in the select: select it (as the browser would), then fire 'change'.
  const choose = (v) => { sel.options.forEach(o => { o.selected = o.value === v; }); sel.value = v; handlers.change(); };
  return { sel, ...api, choose, groups: () => sel.children.map(g => [g.label, g.children.map(o => o.value)]) };
}
const CLAUDE = ['claude-sdk/default', 'claude-sdk/opus', 'claude-sdk/sonnet'];
const CODEX = ['codex-cli/gpt-top', 'codex-cli/gpt-next'];

test('Welcome model select: ChatGPT then Claude lists both families, Claude\'s suggestion selected', () => {
  const m = modelSelect();
  m.offerModels('chatgpt', 'ChatGPT (subscription)', CODEX, 'codex-cli/gpt-top');
  const pick = m.offerModels('claude', 'Claude (subscription)', CLAUDE, 'claude-sdk/default');
  assert.deepStrictEqual(m.groups(), [['Claude (subscription)', CLAUDE], ['ChatGPT (subscription)', CODEX]]);
  assert.strictEqual(m.sel.selectedValue, 'claude-sdk/default');
  assert.strictEqual(pick, 'claude-sdk/default');
});

test('Welcome model select: Claude then ChatGPT keeps both families and keeps Claude selected', () => {
  const m = modelSelect();
  m.offerModels('claude', 'Claude (subscription)', CLAUDE, 'claude-sdk/default');
  const pick = m.offerModels('chatgpt', 'ChatGPT (subscription)', CODEX, 'codex-cli/gpt-top');
  assert.deepStrictEqual(m.groups().map(g => g[0]), ['Claude (subscription)', 'ChatGPT (subscription)']);
  assert.strictEqual(m.sel.options.length, 5);
  assert.strictEqual(m.sel.selectedValue, 'claude-sdk/default');
  assert.strictEqual(pick, 'claude-sdk/default', 'the Continue button follows the same default');
});

test('Welcome model select: ChatGPT alone offers the codex models with its suggestion selected; a later key or local engine is added, not swapped in', () => {
  const m = modelSelect();
  m.offerModels('chatgpt', 'ChatGPT (subscription)', CODEX, 'codex-cli/gpt-top');
  assert.deepStrictEqual(m.groups(), [['ChatGPT (subscription)', CODEX]]);
  assert.strictEqual(m.sel.selectedValue, 'codex-cli/gpt-top');
  m.offerModels('key:openai', 'OpenAI (API key)', ['openai/gpt-x'], 'openai/gpt-x');
  assert.strictEqual(m.sel.selectedValue, 'openai/gpt-x', 'without Claude, the most recent connection leads');
  m.offerModels('local', 'This computer', ['lmstudio/qwen'], 'lmstudio/qwen');
  assert.deepStrictEqual(m.groups().map(g => g[0]), ['ChatGPT (subscription)', 'OpenAI (API key)', 'This computer']);
});

test('Welcome model select: a model id offered twice is listed once; reconnecting a source replaces its own list', () => {
  const m = modelSelect();
  m.offerModels('claude', 'Claude (subscription)', ['claude-sdk/default', 'claude-sdk/default', 'claude-sdk/opus'], 'claude-sdk/default');
  m.offerModels('key:anthropic', 'Anthropic (API key)', ['claude-sdk/opus', 'anthropic/claude-x'], 'anthropic/claude-x');
  const values = m.sel.options.map(o => o.value);
  assert.deepStrictEqual(values, ['claude-sdk/default', 'claude-sdk/opus', 'anthropic/claude-x']);
  m.offerModels('claude', 'Claude (subscription)', ['claude-sdk/default'], 'claude-sdk/default');
  assert.deepStrictEqual(m.sel.options.map(o => o.value), ['claude-sdk/default', 'claude-sdk/opus', 'anthropic/claude-x'], 'the key group still holds opus, so it is listed once, now under the key');
  assert.deepStrictEqual(m.groups()[0], ['Claude (subscription)', ['claude-sdk/default']]);
});

test('Welcome: the Claude check adds Claude\'s models; the Meet step never wipes the union', () => {
  assert.match(welcome, /claudeOk = true; say\('claude-msg', [^;]*\); aiReady\(offerModels\('claude', 'Claude \(subscription\)', res\.body\.models \|\| \[res\.body\.model \|\| 'claude-sdk\/default'\]/);
  const meet = welcome.slice(welcome.indexOf('async function startMeet()'), welcome.indexOf("$('hello').addEventListener"));
  assert.ok(!meet.includes('fillModels') && !welcome.includes('fillModels'), 'no helper that replaces the whole list is left');
  assert.match(meet, /addModelOnTop\(want\)/);
  const m = modelSelect();
  m.offerModels('claude', 'Claude (subscription)', CLAUDE, 'claude-sdk/default');
  m.addModelOnTop('custom/model');
  assert.strictEqual(m.sel.options.length, 4); assert.strictEqual(m.sel.selectedValue, 'custom/model');
});

test('Welcome model select: a delayed Claude check does not overwrite the person\'s explicit ChatGPT choice', () => {
  const m = modelSelect();
  m.offerModels('chatgpt', 'ChatGPT (subscription)', CODEX, 'codex-cli/gpt-top');
  m.choose('codex-cli/gpt-next');
  assert.strictEqual(m.chosen(), 'codex-cli/gpt-next');
  const pick = m.offerModels('claude', 'Claude (subscription)', CLAUDE, 'claude-sdk/default');
  assert.strictEqual(m.sel.selectedValue, 'codex-cli/gpt-next');
  assert.strictEqual(pick, 'codex-cli/gpt-next');
  // the source reconnecting keeps the pick while it is still offered
  assert.strictEqual(m.offerModels('chatgpt', 'ChatGPT (subscription)', CODEX, 'codex-cli/gpt-top'), 'codex-cli/gpt-next');
  assert.strictEqual(m.sel.selectedValue, 'codex-cli/gpt-next');
});

test('Welcome model select: with no explicit choice Claude still becomes the default', () => {
  const m = modelSelect();
  m.offerModels('chatgpt', 'ChatGPT (subscription)', CODEX, 'codex-cli/gpt-top');
  assert.strictEqual(m.offerModels('claude', 'Claude (subscription)', CLAUDE, 'claude-sdk/default'), 'claude-sdk/default');
  assert.strictEqual(m.sel.selectedValue, 'claude-sdk/default');
});

test('Welcome model select: a manual pick that disappears falls back to the default rule', () => {
  const m = modelSelect();
  m.offerModels('claude', 'Claude (subscription)', CLAUDE, 'claude-sdk/default');
  m.offerModels('chatgpt', 'ChatGPT (subscription)', CODEX, 'codex-cli/gpt-top');
  m.choose('codex-cli/gpt-next');
  const pick = m.offerModels('chatgpt', 'ChatGPT (subscription)', ['codex-cli/gpt-top'], 'codex-cli/gpt-top');
  assert.strictEqual(pick, 'claude-sdk/default');
  assert.strictEqual(m.sel.selectedValue, 'claude-sdk/default');
});
