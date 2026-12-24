'use strict';
// Claude and Codex sign-in inside the lockbox: what is written, that nothing long-lived is, and that a link the
// agent planted is never followed. Everything runs in temp folders with made-up tokens.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const toolPolicy = require('../lib/tool-policy');
const lb = require('../lib/lockbox');
const clients = require('../lib/lockbox/clients');

const tmp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lockbox-cl-'));
const NOW = 1_800_000_000_000;
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (exp) => 'h.' + b64url({ exp }) + '.s';
const SECRETS = ['made-up-refresh', 'made-up-api-key', 'made-up-codex-refresh', 'made-up-unknown'];

/** A made-up home with a real-looking sign-in for both clients, its mtime set long ago. */
function fakeHome({ claude = {}, codex = {} } = {}) {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const c = { claudeAiOauth: { accessToken: 'made-up-access', refreshToken: 'made-up-refresh', expiresAt: NOW + 3600_000, scopes: ['user:inference'],
    subscriptionType: 'max', rateLimitTier: 'tier-x', unknownKey: 'made-up-unknown', ...claude }, apiKey: 'made-up-api-key', other: 'made-up-unknown' };
  const x = { OPENAI_API_KEY: 'made-up-api-key', auth_mode: 'chatgpt', tokens: { id_token: 'id-1', access_token: jwt(Math.floor(NOW / 1000) + 3600), refresh_token: 'made-up-codex-refresh', account_id: 'acc-1', ...codex }, last_refresh: '2026-01-01T00:00:00Z', extra: 'made-up-unknown' };
  const cf = path.join(home, '.claude', '.credentials.json');
  const xf = path.join(home, '.codex', 'auth.json');
  fs.writeFileSync(cf, JSON.stringify(c));
  fs.writeFileSync(xf, JSON.stringify(x));
  const old = new Date(NOW - 86400_000 * 3);
  fs.utimesSync(cf, old, old); fs.utimesSync(xf, old, old);
  return { home, cf, xf };
}
const snap = (f) => ({ bytes: fs.readFileSync(f), mtime: fs.statSync(f).mtimeMs });
const same = (f, s) => { const n = snap(f); assert.ok(n.bytes.equals(s.bytes), f + ' bytes'); assert.strictEqual(n.mtime, s.mtime, f + ' mtime'); };
const listing = (d) => fs.readdirSync(d).sort();

test('clientsOf: valid, de-duplicated, in CLIENTS order; dirsOf', () => {
  assert.deepStrictEqual(clients.CLIENTS, ['claude', 'codex']);
  assert.deepStrictEqual(clients.clientsOf({ lockboxClients: ['codex', 'bogus', 'claude', 'codex', 7, null] }), ['claude', 'codex']);
  assert.deepStrictEqual(clients.clientsOf({ lockboxClients: ['codex'] }), ['codex']);
  assert.deepStrictEqual(clients.clientsOf({ lockboxClients: 'claude' }), []);
  assert.deepStrictEqual(clients.clientsOf({}), []);
  assert.deepStrictEqual(clients.clientsOf(null), []);
  assert.deepStrictEqual(clients.dirsOf('/x/y'), { root: '/x/y/clients', claude: '/x/y/clients/claude', codex: '/x/y/clients/codex' });
});

test('signInFor claude: the access token and its small details only; the real file is not touched', () => {
  const h = fakeHome();
  const before = snap(h.cf);
  const text = clients.signInFor('claude', { env: {}, home: h.home, now: NOW });
  const j = JSON.parse(text);
  assert.deepStrictEqual(Object.keys(j), ['claudeAiOauth']);
  assert.deepStrictEqual(j.claudeAiOauth, { accessToken: 'made-up-access', expiresAt: NOW + 3600_000, scopes: ['user:inference'], subscriptionType: 'max', rateLimitTier: 'tier-x' });
  for (const s of SECRETS) assert.ok(!text.includes(s), s);
  same(h.cf, before);
  // only keys that are present
  const bare = fakeHome({ claude: { scopes: undefined, subscriptionType: undefined, rateLimitTier: undefined } });
  assert.deepStrictEqual(JSON.parse(clients.signInFor('claude', { env: {}, home: bare.home, now: NOW })).claudeAiOauth, { accessToken: 'made-up-access', expiresAt: NOW + 3600_000 });
});

test('signInFor claude: null when missing, unreadable, no token, no number, or out of date; CLAUDE_CONFIG_DIR is read, the long-lived variable never', () => {
  const sign = (home, env = {}, now = NOW) => clients.signInFor('claude', { env, home, now });
  assert.strictEqual(sign(tmp()), null, 'missing');
  const bad = tmp(); fs.mkdirSync(path.join(bad, '.claude')); fs.writeFileSync(path.join(bad, '.claude', '.credentials.json'), '{not json');
  assert.strictEqual(sign(bad), null, 'unreadable');
  const dirAsFile = tmp(); fs.mkdirSync(path.join(dirAsFile, '.claude', '.credentials.json'), { recursive: true });
  assert.strictEqual(sign(dirAsFile), null, 'a folder in place of the file');
  assert.strictEqual(sign(fakeHome({ claude: { accessToken: 5 } }).home), null);
  assert.strictEqual(sign(fakeHome({ claude: { accessToken: '' } }).home), null);
  assert.strictEqual(sign(fakeHome({ claude: { expiresAt: '123' } }).home), null);
  assert.strictEqual(sign(fakeHome({ claude: { expiresAt: undefined } }).home), null);
  assert.strictEqual(sign(fakeHome({ claude: { expiresAt: NOW } }).home), null, 'expiresAt equal to now is out of date');
  assert.strictEqual(sign(fakeHome({ claude: { expiresAt: NOW - 1 } }).home), null);
  const ok = fakeHome();
  assert.strictEqual(sign(ok.home, {}, NOW + 7200_000), null, 'the clock moved past the expiry');
  // the variable CLAUDE_CONFIG_DIR picks the folder
  const other = fakeHome({ claude: { accessToken: 'made-up-access-2' } });
  const j = JSON.parse(sign(ok.home, { CLAUDE_CONFIG_DIR: path.join(other.home, '.claude') }));
  assert.strictEqual(j.claudeAiOauth.accessToken, 'made-up-access-2');
  // the long-lived variable is never used, not even with no file
  assert.strictEqual(sign(tmp(), { CLAUDE_CODE_OAUTH_TOKEN: 'made-up-long-lived' }), null);
  assert.ok(!sign(ok.home, { CLAUDE_CODE_OAUTH_TOKEN: 'made-up-long-lived' }).includes('made-up-long-lived'));
});

test('signInFor codex: access token only, no refresh token, no API key', () => {
  const h = fakeHome();
  const before = snap(h.xf);
  const text = clients.signInFor('codex', { env: {}, home: h.home, now: NOW });
  const j = JSON.parse(text);
  assert.strictEqual(j.OPENAI_API_KEY, null);
  assert.strictEqual(j.auth_mode, 'chatgpt');
  assert.strictEqual(j.tokens.refresh_token, '');
  assert.strictEqual(j.tokens.access_token, JSON.parse(fs.readFileSync(h.xf, 'utf8')).tokens.access_token);
  assert.strictEqual(j.tokens.id_token, 'id-1');
  assert.strictEqual(j.tokens.account_id, 'acc-1');
  assert.strictEqual(j.last_refresh, '2026-01-01T00:00:00Z');
  assert.deepStrictEqual(Object.keys(j).sort(), ['OPENAI_API_KEY', 'auth_mode', 'last_refresh', 'tokens']);
  for (const s of SECRETS) assert.ok(!text.includes(s), s);
  same(h.xf, before);
});

test('signInFor codex: null for a missing file, no access token, an out-of-date JWT or an auth_mode other than chatgpt; CODEX_HOME is read', () => {
  const sign = (home, env = {}, now = NOW) => clients.signInFor('codex', { env, home, now });
  assert.strictEqual(sign(tmp()), null);
  assert.strictEqual(sign(fakeHome({ codex: { access_token: 5 } }).home), null);
  assert.strictEqual(sign(fakeHome({ codex: { access_token: undefined } }).home), null);
  assert.strictEqual(sign(fakeHome({ codex: { access_token: jwt(Math.floor(NOW / 1000)) } }).home), null, 'exp equal to now (seconds)');
  assert.strictEqual(sign(fakeHome({ codex: { access_token: jwt(Math.floor(NOW / 1000) - 5) } }).home), null);
  // the exp is in seconds: a value that would be fine as milliseconds is not
  assert.ok(sign(fakeHome({ codex: { access_token: jwt(Math.floor(NOW / 1000) + 5) } }).home));
  const apiOnly = fakeHome(); const a = JSON.parse(fs.readFileSync(apiOnly.xf, 'utf8')); a.auth_mode = 'apikey'; fs.writeFileSync(apiOnly.xf, JSON.stringify(a));
  assert.strictEqual(sign(apiOnly.home), null, 'auth_mode apikey');
  const noMode = fakeHome(); const n = JSON.parse(fs.readFileSync(noMode.xf, 'utf8')); delete n.auth_mode; fs.writeFileSync(noMode.xf, JSON.stringify(n));
  const nj = JSON.parse(sign(noMode.home));
  assert.ok(!('auth_mode' in nj), 'no auth_mode in the real file: none invented');
  assert.strictEqual(JSON.parse(sign(fakeHome({ codex: { access_token: 'not-a-jwt' } }).home)).tokens.access_token, 'not-a-jwt', 'not a JWT: no expiry to check');
  const other = fakeHome({ codex: { account_id: 'acc-2' } });
  assert.strictEqual(JSON.parse(sign(tmp(), { CODEX_HOME: path.join(other.home, '.codex') })).tokens.account_id, 'acc-2');
});

// ── prepare / clear ──────────────────────────────────────────────────
function hubWith(h, agent = 'agent-a') {
  const hubHome = tmp();
  fs.mkdirSync(path.join(hubHome, 'lockbox', agent), { recursive: true });
  return { hubHome, agent, agentDir: path.join(hubHome, 'lockbox', agent), env: {}, home: h.home };
}
const prep = (x, over = {}) => clients.prepare({ hubHome: x.hubHome, agentName: x.agent, clients: ['claude', 'codex'], env: x.env, home: x.home, now: NOW, ...over });
const mode = (p) => fs.statSync(p).mode & 0o777;

test('prepare: private folders (0700), a 0600 sign-in in each, the folders returned, the real files untouched', () => {
  const h = fakeHome(); const x = hubWith(h);
  const cs = snap(h.cf); const xs = snap(h.xf);
  const r = prep(x);
  const d = clients.dirsOf(x.agentDir);
  assert.deepStrictEqual(r, { env: { CLAUDE_CONFIG_DIR: d.claude, CODEX_HOME: d.codex } });
  for (const p of [d.root, d.claude, d.codex]) assert.strictEqual(mode(p), 0o700, p);
  const cj = path.join(d.claude, '.credentials.json'); const xj = path.join(d.codex, 'auth.json');
  assert.strictEqual(mode(cj), 0o600); assert.strictEqual(mode(xj), 0o600);
  assert.strictEqual(fs.readFileSync(cj, 'utf8'), clients.signInFor('claude', { env: {}, home: h.home, now: NOW }));
  assert.strictEqual(fs.readFileSync(xj, 'utf8'), clients.signInFor('codex', { env: {}, home: h.home, now: NOW }));
  assert.deepStrictEqual(listing(d.claude), ['.credentials.json'], 'no temp file left');
  assert.deepStrictEqual(listing(d.codex), ['auth.json']);
  for (const f of [cj, xj]) for (const s of SECRETS) assert.ok(!fs.readFileSync(f, 'utf8').includes(s), s);
  same(h.cf, cs); same(h.xf, xs);
  // a second run replaces, still one file
  prep(x);
  assert.deepStrictEqual(listing(d.claude), ['.credentials.json']);
});

test('prepare: only the granted client gets a folder; an old sign-in of a client no longer granted is removed', () => {
  const h = fakeHome(); const x = hubWith(h);
  const d = clients.dirsOf(x.agentDir);
  assert.deepStrictEqual(prep(x, { clients: ['claude'] }), { env: { CLAUDE_CONFIG_DIR: d.claude } });
  assert.ok(!fs.existsSync(d.codex), 'no folder for the one not granted');
  prep(x);
  assert.ok(fs.existsSync(path.join(d.codex, 'auth.json')));
  assert.deepStrictEqual(prep(x, { clients: ['claude'] }), { env: { CLAUDE_CONFIG_DIR: d.claude } });
  assert.ok(!fs.existsSync(path.join(d.codex, 'auth.json')), 'codex sign-in removed');
  assert.ok(fs.existsSync(path.join(d.claude, '.credentials.json')));
});

test('prepare: a granted client with no usable pass keeps its folder and its variable, only the sign-in file goes; one not granted gets neither', () => {
  const h = fakeHome(); const x = hubWith(h);
  prep(x);
  const d = clients.dirsOf(x.agentDir);
  const dead = fakeHome({ claude: { expiresAt: NOW - 1 } });
  const r = prep({ ...x, home: dead.home }, { clients: ['claude'] });
  assert.deepStrictEqual(r, { env: { CLAUDE_CONFIG_DIR: d.claude } }, 'granted: the variable stays though the pass ran out');
  assert.ok(fs.existsSync(d.claude) && mode(d.claude) === 0o700, 'the folder stays');
  assert.ok(!fs.existsSync(path.join(d.claude, '.credentials.json')));
  assert.ok(!fs.existsSync(path.join(d.codex, 'auth.json')), 'the one not granted goes too');
  const none = hubWith({ home: tmp() }, 'agent-b');
  const nd = clients.dirsOf(none.agentDir);
  assert.deepStrictEqual(clients.prepare({ hubHome: none.hubHome, agentName: 'agent-b', clients: ['claude', 'codex'], env: {}, home: none.home, now: NOW }),
    { env: { CLAUDE_CONFIG_DIR: nd.claude, CODEX_HOME: nd.codex } }, 'no pass at all: both folders made and returned');
  for (const p of [nd.root, nd.claude, nd.codex]) assert.strictEqual(mode(p), 0o700, p);
  assert.deepStrictEqual(listing(nd.claude), []); assert.deepStrictEqual(listing(nd.codex), []);
  const off = hubWith({ home: tmp() }, 'agent-c');
  assert.deepStrictEqual(clients.prepare({ hubHome: off.hubHome, agentName: 'agent-c', clients: [], env: {}, home: off.home, now: NOW }), { env: {} });
  assert.ok(!fs.existsSync(path.join(off.agentDir, 'clients')), 'not granted: nothing made');
});

test('clear: removes both sign-in files, a missing folder is fine, nothing is created', () => {
  const h = fakeHome(); const x = hubWith(h);
  prep(x);
  const d = clients.dirsOf(x.agentDir);
  clients.clear({ hubHome: x.hubHome, agentName: x.agent });
  assert.ok(!fs.existsSync(path.join(d.claude, '.credentials.json')));
  assert.ok(!fs.existsSync(path.join(d.codex, 'auth.json')));
  assert.ok(fs.existsSync(d.claude), 'the folders stay');
  const empty = tmp();
  clients.clear({ hubHome: empty, agentName: 'agent-z' });
  assert.deepStrictEqual(fs.readdirSync(empty), [], 'nothing made');
  const y = hubWith(h, 'agent-q');
  clients.clear({ hubHome: y.hubHome, agentName: 'agent-q' });
  assert.deepStrictEqual(fs.readdirSync(y.agentDir), [], 'no clients folder made');
  assert.throws(() => clients.clear({ hubHome: y.hubHome, agentName: '../x' }));
});

// ── planted links ────────────────────────────────────────────────────
/** An outside folder with a file in it; after the run it must hold exactly the same, with no token anywhere. */
function outside() {
  const o = tmp();
  fs.writeFileSync(path.join(o, 'precious.txt'), 'untouched');
  fs.mkdirSync(path.join(o, 'claude')); fs.mkdirSync(path.join(o, 'codex'));
  fs.writeFileSync(path.join(o, 'claude', '.credentials.json'), 'outside-claude');
  fs.writeFileSync(path.join(o, 'codex', 'auth.json'), 'outside-codex');
  return o;
}
function unchanged(o) {
  assert.deepStrictEqual(listing(o), ['claude', 'codex', 'precious.txt']);
  assert.strictEqual(fs.readFileSync(path.join(o, 'precious.txt'), 'utf8'), 'untouched');
  assert.deepStrictEqual(listing(path.join(o, 'claude')), ['.credentials.json']);
  assert.deepStrictEqual(listing(path.join(o, 'codex')), ['auth.json']);
  assert.strictEqual(fs.readFileSync(path.join(o, 'claude', '.credentials.json'), 'utf8'), 'outside-claude');
  assert.strictEqual(fs.readFileSync(path.join(o, 'codex', 'auth.json'), 'utf8'), 'outside-codex');
}

test('planted link at <agent>: refused, the outside folder is unchanged', () => {
  const h = fakeHome(); const x = hubWith(h); const o = outside();
  fs.rmdirSync(x.agentDir); fs.symlinkSync(o, x.agentDir);
  assert.throws(() => prep(x), /link/);
  unchanged(o);
  assert.throws(() => clients.clear({ hubHome: x.hubHome, agentName: x.agent }), /link/);
  unchanged(o);
});

test('planted link at clients: refused, the outside folder is unchanged', () => {
  const h = fakeHome(); const x = hubWith(h); const o = outside();
  fs.symlinkSync(o, path.join(x.agentDir, 'clients'));
  assert.throws(() => prep(x), /link/);
  unchanged(o);
  assert.throws(() => clients.clear({ hubHome: x.hubHome, agentName: x.agent }), /link/);
  unchanged(o);
  assert.throws(() => prep(x, { clients: [] }), /link/, 'a client not granted: the removal does not follow it either');
  unchanged(o);
});

test('planted link at claude (and at codex): refused, the outside folder is unchanged', () => {
  const h = fakeHome(); const x = hubWith(h); const o = outside();
  fs.mkdirSync(path.join(x.agentDir, 'clients'));
  fs.symlinkSync(path.join(o, 'claude'), path.join(x.agentDir, 'clients', 'claude'));
  fs.symlinkSync(path.join(o, 'codex'), path.join(x.agentDir, 'clients', 'codex'));
  assert.throws(() => prep(x, { clients: ['claude'] }), /link/);
  assert.throws(() => prep(x, { clients: ['codex'] }), /link/);
  assert.throws(() => prep(x, { clients: [] }), /link/);
  assert.throws(() => clients.clear({ hubHome: x.hubHome, agentName: x.agent }), /link/);
  unchanged(o);
});

test('planted link at <hub home>/lockbox: refused, the outside folder is unchanged', () => {
  const h = fakeHome(); const o = outside();
  const hubHome = tmp(); fs.symlinkSync(o, path.join(hubHome, 'lockbox'));
  assert.throws(() => clients.prepare({ hubHome, agentName: 'agent-a', clients: ['claude'], env: {}, home: h.home, now: NOW }), /link/);
  unchanged(o);
});

test('planted link at .credentials.json / auth.json: the link is replaced, never followed', () => {
  const h = fakeHome(); const x = hubWith(h); const o = outside();
  const d = clients.dirsOf(x.agentDir);
  fs.mkdirSync(d.claude, { recursive: true }); fs.mkdirSync(d.codex, { recursive: true });
  fs.symlinkSync(path.join(o, 'claude', '.credentials.json'), path.join(d.claude, '.credentials.json'));
  fs.symlinkSync(path.join(o, 'codex', 'auth.json'), path.join(d.codex, 'auth.json'));
  prep(x);
  unchanged(o);
  for (const f of [path.join(d.claude, '.credentials.json'), path.join(d.codex, 'auth.json')]) {
    assert.ok(fs.lstatSync(f).isFile(), 'now a regular file');
    assert.ok(/access/.test(fs.readFileSync(f, 'utf8')), 'holds the pass');
    assert.ok(!fs.readFileSync(f, 'utf8').includes('outside-'));
  }
  // and removal takes the link itself, not its target
  fs.unlinkSync(path.join(d.claude, '.credentials.json'));
  fs.symlinkSync(path.join(o, 'claude', '.credentials.json'), path.join(d.claude, '.credentials.json'));
  const dead = fakeHome({ claude: { expiresAt: NOW - 1 } });
  prep({ ...x, home: dead.home }, { clients: ['claude'] });
  assert.ok(!fs.existsSync(path.join(d.claude, '.credentials.json')) && !fs.lstatSync(d.claude).isSymbolicLink());
  unchanged(o);
});

test('a link at the sign-in file is removed by clear without touching its target', () => {
  const h = fakeHome(); const x = hubWith(h); const o = outside();
  const d = clients.dirsOf(x.agentDir);
  fs.mkdirSync(d.claude, { recursive: true }); fs.mkdirSync(d.codex, { recursive: true });
  fs.symlinkSync(path.join(o, 'claude', '.credentials.json'), path.join(d.claude, '.credentials.json'));
  fs.symlinkSync(path.join(o, 'codex', 'auth.json'), path.join(d.codex, 'auth.json'));
  clients.clear({ hubHome: x.hubHome, agentName: x.agent });
  assert.deepStrictEqual(listing(d.claude), []);
  assert.deepStrictEqual(listing(d.codex), []);
  unchanged(o);
});

test('a folder in place of the sign-in file: refused, its content stays, no temp file is left, nothing leaks out', () => {
  const h = fakeHome(); const x = hubWith(h);
  const d = clients.dirsOf(x.agentDir);
  fs.mkdirSync(path.join(d.claude, '.credentials.json'), { recursive: true });
  fs.writeFileSync(path.join(d.claude, '.credentials.json', 'inner.txt'), 'inner');
  assert.throws(() => prep(x, { clients: ['claude'] }));
  assert.deepStrictEqual(listing(d.claude), ['.credentials.json'], 'no temp file left');
  assert.deepStrictEqual(listing(path.join(d.claude, '.credentials.json')), ['inner.txt']);
  assert.strictEqual(fs.readFileSync(path.join(d.claude, '.credentials.json', 'inner.txt'), 'utf8'), 'inner');
  assert.throws(() => clients.clear({ hubHome: x.hubHome, agentName: x.agent }));
  assert.deepStrictEqual(listing(path.join(d.claude, '.credentials.json')), ['inner.txt']);
});

test('a plain file in place of a folder on the way is refused', () => {
  const h = fakeHome(); const x = hubWith(h);
  fs.writeFileSync(path.join(x.agentDir, 'clients'), 'x');
  assert.throws(() => prep(x), /not a folder/);
  assert.strictEqual(fs.readFileSync(path.join(x.agentDir, 'clients'), 'utf8'), 'x');
});

test('prepare: a write that fails leaves no temp file and throws a short reason without file contents', () => {
  const h = fakeHome(); const x = hubWith(h);
  const d = clients.dirsOf(x.agentDir);
  const real = { ...fs, constants: fs.constants };
  const bad = Object.assign(Object.create(fs), { writeSync: () => { const e = new Error('disk full: made-up-access'); e.code = 'ENOSPC'; throw e; } });
  assert.throws(() => prep(x, { fs: bad, clients: ['claude'] }), (e) => /ENOSPC/.test(e.message) && !e.message.includes('made-up-access'));
  assert.deepStrictEqual(listing(d.claude), [], 'the temp file is gone');
  void real;
});

test('prepare writes a long sign-in whole even when a write is short', () => {
  const h = fakeHome({ claude: { accessToken: 'made-up-access-' + 'z'.repeat(5000) } }); const x = hubWith(h);
  const short = Object.assign(Object.create(fs), { writeSync: (fd, buf, off, len) => fs.writeSync(fd, buf, off, Math.min(len, 100)) });
  prep(x, { fs: short, clients: ['claude'] });
  const f = path.join(clients.dirsOf(x.agentDir).claude, '.credentials.json');
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).claudeAiOauth.accessToken.length, 'made-up-access-'.length + 5000);
});

// ── through lib/lockbox decide ───────────────────────────────────────
function world() {
  const hubHome = tmp(); const hubRoot = tmp();
  fs.mkdirSync(path.join(hubRoot, 'data'), { recursive: true });
  for (const n of ['agent-a', 'agent-b']) fs.mkdirSync(path.join(hubRoot, 'workspaces', n), { recursive: true });
  fs.mkdirSync(path.join(hubHome, 'share'), { recursive: true });
  return { hubHome, hubRoot, workspaces: ['agent-a', 'agent-b'] };
}
const okProbe = () => ({ ok: true, reason: '' });
function run(w, h, agent, over = {}) {
  const base = toolPolicy.policyFor(agent);
  const policy = { ...base, ...(over.role ? { role: over.role } : {}), roots: [path.join(w.hubRoot, 'workspaces', agent.name), path.join(w.hubHome, 'share')] };
  const { role, ...rest } = over; void role;
  return lb.decide({ agent, tool: 'Bash', command: 'echo hi', getSetting: () => 'enforce', probe: okProbe, policy, hubHome: w.hubHome, hubRoot: w.hubRoot,
    workspaces: w.workspaces, home: h.home, env: {}, now: NOW, ...rest });
}
const logOf = (w) => lb.readLog({ hubRoot: w.hubRoot });

test('decide: a granted agent gets clientEnv in both modes, the sign-in is written, and no secret is in the profile or the argv', () => {
  for (const m of ['enforce', 'watch']) {
    const h = fakeHome(); const w = world();
    const agent = { name: 'agent-a', lockboxClients: ['claude', 'codex'] };
    const d = run(w, h, agent, { getSetting: () => m });
    const dirs = clients.dirsOf(lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir);
    assert.deepStrictEqual(d.profile.clientEnv, { CLAUDE_CONFIG_DIR: dirs.claude, CODEX_HOME: dirs.codex }, m);
    assert.ok(fs.existsSync(path.join(dirs.claude, '.credentials.json')));
    const argv = lb.argvFor(d.profile, ['true']);
    const decoded = Buffer.from(argv.args[argv.args.indexOf('--profile-b64') + 1], 'base64').toString('utf8');
    for (const s of [...SECRETS, 'made-up-access', 'made-up-long-lived']) {
      assert.ok(!JSON.stringify(d.profile).includes(s), m + ' profile ' + s);
      assert.ok(!decoded.includes(s), m + ' argv ' + s);
      assert.ok(!JSON.stringify(logOf(w)).includes(s), m + ' log ' + s);
    }
    assert.ok(d.profile.writes.includes(lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir), 'its own folder is writable, the clients folder with it');
  }
});

test('decide: a head agent is granted too; no grant means clientEnv null and no clients folder', () => {
  const h = fakeHome(); const w = world();
  const head = run(w, h, { name: 'agent-a', category: 'primary', lockboxClients: ['codex'] });
  assert.deepStrictEqual(Object.keys(head.profile.clientEnv), ['CODEX_HOME']);
  const none = run(w, h, { name: 'agent-b' });
  assert.strictEqual(none.profile.clientEnv, null);
  assert.ok(!fs.existsSync(path.join(w.hubHome, 'lockbox', 'agent-b', 'clients')));
});

test('decide: lead, member, wallet, module turn and link turns get nothing even with the field set; a leftover file is removed', () => {
  for (const role of ['lead', 'member', 'wallet', 'module-turn', 'remote']) {
    const h = fakeHome(); const w = world();
    const agent = { name: 'agent-a', lockboxClients: ['claude', 'codex'] };
    const d = run(w, h, agent, { role });
    assert.strictEqual(d.profile.clientEnv, null, role);
    assert.ok(!fs.existsSync(path.join(w.hubHome, 'lockbox', 'agent-a', 'clients')), role + ': nothing made');
    // a file left by an earlier grant goes at the decision
    const dirs = clients.dirsOf(path.join(w.hubHome, 'lockbox', 'agent-a'));
    fs.mkdirSync(dirs.claude, { recursive: true });
    fs.writeFileSync(path.join(dirs.claude, '.credentials.json'), 'left');
    const d2 = run(w, h, agent, { role });
    assert.strictEqual(d2.profile.clientEnv, null, role);
    assert.ok(!fs.existsSync(path.join(dirs.claude, '.credentials.json')), role + ': leftover removed');
  }
});

test('decide: mode off touches nothing for an agent with no grant; with a grant it only removes the sign-in files, and creates nothing', () => {
  const h = fakeHome(); const w = world();
  const dirs = clients.dirsOf(path.join(w.hubHome, 'lockbox', 'agent-a'));
  fs.mkdirSync(dirs.claude, { recursive: true });
  fs.mkdirSync(dirs.codex, { recursive: true });
  fs.writeFileSync(path.join(dirs.claude, '.credentials.json'), 'left');
  fs.writeFileSync(path.join(dirs.codex, 'auth.json'), 'left');
  // no grant: nothing at all is touched
  assert.deepStrictEqual(run(w, h, { name: 'agent-a', lockbox: 'off' }), { mode: 'off' });
  assert.strictEqual(fs.readFileSync(path.join(dirs.claude, '.credentials.json'), 'utf8'), 'left');
  // a grant, a temporary worker: untouched too
  assert.deepStrictEqual(run(w, h, { name: 'agent-a', lockbox: 'off', lockboxClients: ['claude'] }, { temporary: true }), { mode: 'off' });
  assert.strictEqual(fs.readFileSync(path.join(dirs.claude, '.credentials.json'), 'utf8'), 'left');
  // a grant: the passes go, the folders stay
  assert.deepStrictEqual(run(w, h, { name: 'agent-a', lockbox: 'off', lockboxClients: ['claude'] }), { mode: 'off' });
  assert.ok(!fs.existsSync(path.join(dirs.claude, '.credentials.json')), 'claude pass removed');
  assert.ok(!fs.existsSync(path.join(dirs.codex, 'auth.json')), 'codex pass removed too');
  assert.ok(fs.existsSync(dirs.claude));
  const w2 = world();
  assert.deepStrictEqual(run(w2, h, { name: 'agent-a', lockboxClients: ['claude'] }, { getSetting: () => 'off' }), { mode: 'off' });
  assert.deepStrictEqual(fs.readdirSync(w2.hubHome), ['share'], 'no lockbox folder made');
  assert.deepStrictEqual(run(w2, h, { name: 'agent-a', lockboxClients: ['claude'] }, { sandboxed: true }), { mode: 'off' });
  assert.deepStrictEqual(fs.readdirSync(w2.hubHome), ['share']);
  // a clear that fails does not throw
  const bad = { ...require('fs'), openSync() { const e = new Error('no'); e.code = 'EIO'; throw e; } };
  assert.deepStrictEqual(run(w, h, { name: 'agent-a', lockbox: 'off', lockboxClients: ['claude'] }, { fs: bad }), { mode: 'off' });
});

test('decide: taking the grant away removes the sign-in file at the next decision', () => {
  const h = fakeHome(); const w = world();
  const dirs = clients.dirsOf(lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir);
  run(w, h, { name: 'agent-a', lockboxClients: ['claude', 'codex'] });
  assert.ok(fs.existsSync(path.join(dirs.claude, '.credentials.json')) && fs.existsSync(path.join(dirs.codex, 'auth.json')));
  run(w, h, { name: 'agent-a', lockboxClients: ['codex'] });
  assert.ok(!fs.existsSync(path.join(dirs.claude, '.credentials.json')), 'claude taken away');
  assert.ok(fs.existsSync(path.join(dirs.codex, 'auth.json')));
  const d = run(w, h, { name: 'agent-a' });
  assert.ok(!fs.existsSync(path.join(dirs.codex, 'auth.json')), 'all taken away');
  assert.strictEqual(d.profile.clientEnv, null);
});

test('decide: a temporary worker gets no clientEnv, nothing is written or removed, and the clients folder is a read and write hole', () => {
  const h = fakeHome(); const w = world();
  const agent = { name: 'agent-a', lockboxClients: ['claude'] };
  run(w, h, agent);
  const dirs = clients.dirsOf(lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir);
  const file = path.join(dirs.claude, '.credentials.json');
  const before = fs.readFileSync(file, 'utf8');
  for (const role of ['worker', 'lead']) {
    const d = run(w, h, agent, { temporary: true, role });
    assert.strictEqual(d.profile.clientEnv, null, role);
    assert.ok(d.profile.writeHoles.includes(dirs.root), role + ' write hole');
    assert.ok(d.profile.readHoles.includes(dirs.root), role + ' read hole');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'the parent\'s file is left alone');
  }
  // also with the role's own read holes lifted (admin allow): the clients folder is still a hole
  const adm = toolPolicy.policyFor(agent);
  const d = lb.decide({ agent, tool: 'Bash', command: 'x', getSetting: () => 'enforce', probe: okProbe, temporary: true, home: h.home, env: {}, now: NOW,
    policy: { ...adm, rules: { ...adm.rules, admin: 'allow' }, roots: [path.join(w.hubRoot, 'workspaces', 'agent-a')] }, hubHome: w.hubHome, hubRoot: w.hubRoot, workspaces: w.workspaces });
  assert.ok(d.profile.readHoles.includes(dirs.root) && d.profile.writeHoles.includes(dirs.root));
  // a temporary worker with no clients folder yet: the hole is named all the same (a folder made later while a long command runs stays closed)
  const w2 = world();
  const d2 = run(w2, h, { name: 'agent-a', lockboxClients: ['claude'] }, { temporary: true });
  const root2 = clients.dirsOf(lb.agentDirs('agent-a', { hubHome: w2.hubHome }).dir).root;
  assert.ok(d2.profile.writeHoles.includes(root2) && d2.profile.readHoles.includes(root2), 'hole even before the folder exists');
  assert.ok(!fs.existsSync(root2), 'and nothing was made');
  assert.ok(fs.existsSync(path.join(w2.hubHome, 'lockbox', 'agent-a', 'tmp')) && fs.existsSync(path.join(w2.hubHome, 'lockbox', 'agent-a', 'npm')), 'the temp folders are made before the profile');
  // a normal (not temporary) decision has no such hole
  const n = run(w, h, agent);
  assert.ok(!n.profile.writeHoles.includes(dirs.root));
});

test('buildProfile: clientEnv keeps only the two names with absolute paths; a temporary profile never carries one', () => {
  const w = world();
  const agent = { name: 'agent-a' };
  const pol = { ...toolPolicy.policyFor(agent), roots: [path.join(w.hubRoot, 'workspaces', 'agent-a')] };
  const mk = (extra) => lb.buildProfile({ agent, policy: pol, mode: 'enforce', tool: 'Bash', command: 'x', hubHome: w.hubHome, hubRoot: w.hubRoot, home: '/home/sam', workspaces: w.workspaces, ...extra });
  assert.strictEqual(mk({}).clientEnv, null);
  assert.deepStrictEqual(mk({ clientEnv: { CLAUDE_CONFIG_DIR: '/a/b', PATH: '/evil', CODEX_HOME: 'relative', LD_PRELOAD: '/x' } }).clientEnv, { CLAUDE_CONFIG_DIR: '/a/b' });
  assert.strictEqual(mk({ clientEnv: { PATH: '/evil' } }).clientEnv, null);
  assert.strictEqual(mk({ clientEnv: { CLAUDE_CONFIG_DIR: '/a/b' }, temporary: true }).clientEnv, null);
});

test('buildProfile: log.daily and log.areas', () => {
  const w = world();
  const agent = { name: 'agent-a' };
  const pol = { ...toolPolicy.policyFor(agent), roots: [] };
  const p = lb.buildProfile({ agent, policy: pol, mode: 'watch', tool: 'Bash', command: 'x', hubHome: w.hubHome, hubRoot: w.hubRoot, home: '/home/sam', workspaces: [] });
  assert.strictEqual(p.log.daily, path.join(w.hubRoot, 'data', 'lockbox', 'daily'));
  assert.deepStrictEqual(p.log.areas, [['~/.claude', '/home/sam/.claude'], ['~/.codex', '/home/sam/.codex'], ['~/.ssh', '/home/sam/.ssh'],
    ['hub data', path.join(w.hubRoot, 'data')], ['other lockbox folders', path.join(w.hubHome, 'lockbox')], ['workspaces', path.join(w.hubRoot, 'workspaces')],
    ['hub code', w.hubRoot], ['share', path.join(w.hubHome, 'share')], ['~/.cache', '/home/sam/.cache'], ['~/.config', '/home/sam/.config'], ['home', '/home/sam']]);
});

test('decide: when the client folders cannot be prepared (a planted link), the command still runs in its mode with the client paths set and the log says so', () => {
  for (const m of ['enforce', 'watch']) {
    const h = fakeHome(); const w = world(); const o = outside();
    const agentDir = lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir;
    fs.mkdirSync(agentDir, { recursive: true });
    fs.symlinkSync(o, path.join(agentDir, 'clients'));
    const d = run(w, h, { name: 'agent-a', lockboxClients: ['claude', 'codex'] }, { getSetting: () => m });
    assert.strictEqual(d.mode, m, 'the command still runs in its mode');
    const dd = clients.dirsOf(agentDir);
    assert.deepStrictEqual(d.profile.clientEnv, { CLAUDE_CONFIG_DIR: dd.claude, CODEX_HOME: dd.codex }, m + ': both paths stay');
    const e = logOf(w).find(x => x.rule === 'clients-unavailable');
    assert.ok(e, m + ': logged');
    assert.ok(!/made-up/.test(JSON.stringify(e)), 'no contents in the reason');
    assert.ok(e.path.length > 0 && e.path.length <= 120);
    unchanged(o);
  }
});

test('envFor: pure; only the granted clients, in CLIENTS order, pointing into the agent folder', () => {
  assert.deepStrictEqual(clients.envFor('/x/y', ['codex', 'claude']), { CLAUDE_CONFIG_DIR: '/x/y/clients/claude', CODEX_HOME: '/x/y/clients/codex' });
  assert.deepStrictEqual(clients.envFor('/x/y', ['codex']), { CODEX_HOME: '/x/y/clients/codex' });
  assert.deepStrictEqual(clients.envFor('/x/y', []), {});
  assert.deepStrictEqual(clients.envFor('/x/y', undefined), {});
});

test('decide: when prepare() fails for another reason (disk full through an injected fs), the client paths are still set, in both modes', () => {
  for (const m of ['enforce', 'watch']) {
    const h = fakeHome(); const w = world();
    const full = { ...fs, constants: fs.constants, mkdirSync(p, ...a) {
      if (/\/clients(\/|$)/.test(String(p)) && !/lockbox\/agent-a\/(tmp|npm)$/.test(String(p))) { const e = new Error('no space'); e.code = 'ENOSPC'; throw e; }
      return fs.mkdirSync(p, ...a);
    } };
    const d = run(w, h, { name: 'agent-a', lockboxClients: ['claude', 'codex'] }, { getSetting: () => m, fs: full });
    const dd = clients.dirsOf(lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir);
    assert.strictEqual(d.mode, m);
    assert.ok(d.profile, m + ': the command is still boxed');
    assert.deepStrictEqual(d.profile.clientEnv, { CLAUDE_CONFIG_DIR: dd.claude, CODEX_HOME: dd.codex }, m);
    const e = logOf(w).find(x => x.rule === 'clients-unavailable');
    assert.ok(e && /ENOSPC/.test(e.path), m + ': logged with the reason');
    assert.ok(!fs.existsSync(dd.root), 'nothing was made');
  }
});

test('decide: a clear that fails is logged as clients-unavailable and the command goes on', () => {
  const h = fakeHome(); const w = world(); const o = outside();
  const agentDir = lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir;
  fs.mkdirSync(agentDir, { recursive: true });
  fs.symlinkSync(o, path.join(agentDir, 'clients'));
  const d = run(w, h, { name: 'agent-a' });
  assert.ok(d.profile);
  assert.ok(logOf(w).some(x => x.rule === 'clients-unavailable'));
  unchanged(o);
});

test('decide: the real sign-in files are byte for byte and mtime unchanged after everything above', () => {
  const h = fakeHome(); const w = world();
  const cs = snap(h.cf); const xs = snap(h.xf);
  run(w, h, { name: 'agent-a', lockboxClients: ['claude', 'codex'] });
  run(w, h, { name: 'agent-a', lockboxClients: ['claude'] }, { temporary: true });
  run(w, h, { name: 'agent-a' });
  lb.clearClientSignIn('agent-a', { hubHome: w.hubHome });
  same(h.cf, cs); same(h.xf, xs);
  assert.deepStrictEqual(listing(path.join(h.home, '.claude')), ['.credentials.json']);
  assert.deepStrictEqual(listing(path.join(h.home, '.codex')), ['auth.json']);
});

test('clearClientSignIn: exported, removes the files, takes the hub home as an option', () => {
  const h = fakeHome(); const w = world();
  run(w, h, { name: 'agent-a', lockboxClients: ['claude', 'codex'] });
  const dirs = clients.dirsOf(lb.agentDirs('agent-a', { hubHome: w.hubHome }).dir);
  lb.clearClientSignIn('agent-a', { hubHome: w.hubHome });
  assert.ok(!fs.existsSync(path.join(dirs.claude, '.credentials.json')));
  assert.ok(!fs.existsSync(path.join(dirs.codex, 'auth.json')));
});

test('appendLog also counts the day: one line per entry, no file names, no command text', () => {
  const w = world();
  lb.appendLog({ ts: 't', agent: 'agent-a', tool: 'Bash', mode: 'watch', cmd: 'secret-command /etc/x', op: 'run', path: '/etc/x', rule: 'clients-unavailable' }, { hubRoot: w.hubRoot });
  const dir = path.join(w.hubRoot, 'data', 'lockbox', 'daily');
  const files = fs.readdirSync(dir);
  assert.strictEqual(files.length, 1);
  const text = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.deepStrictEqual(JSON.parse(text.trim()), { a: 'agent-a', r: 'clients-unavailable', p: '', n: 1 });
  assert.ok(!text.includes('secret-command') && !text.includes('/etc'));
  // a daily folder that cannot be written never stops the log
  const w2 = world();
  fs.mkdirSync(path.join(w2.hubRoot, 'data', 'lockbox'), { recursive: true });
  fs.writeFileSync(path.join(w2.hubRoot, 'data', 'lockbox', 'daily'), 'a file, not a folder');
  lb.appendLog({ ts: 't', agent: 'agent-a', tool: 'Bash', mode: 'watch', cmd: 'c', op: 'run', path: '', rule: 'r' }, { hubRoot: w2.hubRoot });
  assert.strictEqual(lb.readLog({ hubRoot: w2.hubRoot }).length, 1);
});
