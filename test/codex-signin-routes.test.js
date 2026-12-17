'use strict';
// The ChatGPT sign-in routes (lib/codex-signin-routes + lib/access.js + server.js wiring). No real program: the engine gets a fake spawn.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const R = require('../lib/codex-signin-routes');
const S = require('../lib/codex-signin');
const access = require('../lib/access');

const ADMIN = { id: 'a1', login: 'owner@example.com', name: 'Owner', role: 'admin' };
const MEMBER = { id: 'm1', login: 'sam@example.com', name: 'Sam', role: 'member' };
const asks = {
  admin: { hubIdentKind: 'user', hubUser: ADMIN },
  member: { hubIdentKind: 'user', hubUser: MEMBER },
  token: { hubIdentKind: 'user', hubUser: ADMIN, hubToken: { id: 't1' } },
  service: { hubIdentKind: 'service', hubService: true },
  pending: { hubIdentKind: 'user', hubUser: ADMIN, hubPendingTotp: true },
  nobody: {},
};
const flush = () => new Promise((r) => setImmediate(r));

function engine() {
  const kids = [], kills = [];
  const spawn = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 7000 + kids.length;
    kids.push(c); return c;
  };
  spawn.__fakeSpawn = true;
  const si = S.createSignIn({ spawn, env: () => ({}), findCodex: () => '/fake/codex', kill: (p, s) => kills.push([p, s]),
    loginStatus: async () => ({ loggedIn: true, mode: 'chatgpt' }) });
  return { si, kids, kills };
}
const call = (e, who, method, pathname, body, extra = {}) => R.handle({
  method, pathname, req: asks[who], isAdminSession: access.isAdminSession,
  readBody: async () => (typeof body === 'string' ? body : JSON.stringify(body || {})), signIn: () => e.si, ...extra,
});

test('GET: an admin browser session is told; everyone else gets canSignIn false and nothing more', async () => {
  R.resetSignedInCache();
  const e = engine();
  const a = await call(e, 'admin', 'GET', '/api/codex-signin', null, { signedIn: async () => true });
  assert.strictEqual(a.status, 200);
  assert.deepStrictEqual(a.body, { canSignIn: true, signedIn: true, attempt: null });
  for (const who of ['member', 'token', 'service', 'pending', 'nobody']) {
    const r = await call(e, who, 'GET', '/api/codex-signin', null, { signedIn: async () => true });
    assert.deepStrictEqual(r, { status: 200, body: { canSignIn: false } }, who);
  }
});

test('POST start/cancel: non-admin is refused with a plain sentence and no effect', async () => {
  const e = engine();
  for (const who of ['member', 'token', 'service', 'pending', 'nobody']) {
    for (const p of ['/api/codex-signin/start', '/api/codex-signin/cancel']) {
      const r = await call(e, who, 'POST', p, { id: 'x' });
      assert.strictEqual(r.status, 403, `${who} ${p}`);
      assert.strictEqual(r.body.error, R.NOT_ADMIN, `${who} ${p}`);
    }
  }
  assert.strictEqual(e.kids.length, 0);
  assert.strictEqual(e.si.state().state, 'idle');
});

test('NOT_ADMIN is a plain sentence: no command, no terminal, no backticks', () => {
  assert.strictEqual(R.NOT_ADMIN, 'Ask an admin of this Maestro to sign ChatGPT in.');
  assert.doesNotMatch(R.NOT_ADMIN, /mymaestro|terminal|`/);
});

test('start -> attempt with link and code; busy; cancel with the id; 400 malformed, 409 stale', async () => {
  R.resetSignedInCache();
  const e = engine();
  const s = await call(e, 'admin', 'POST', '/api/codex-signin/start');
  assert.strictEqual(s.status, 200);
  assert.strictEqual(s.body.ok, true);
  assert.strictEqual(s.body.attempt.state, 'starting');
  const id = s.body.id;
  await flush();
  e.kids[0].stdout.emit('data', 'Open https://auth.openai.com/codex/device\nenter this one-time code: ABCD-EFGH\n');
  const g = await call(e, 'admin', 'GET', '/api/codex-signin', null, { signedIn: async () => { throw new Error('not asked while running'); } });
  assert.strictEqual(g.body.signedIn, false);
  assert.deepStrictEqual({ ...g.body.attempt, startedAt: 0 }, { state: 'link', id, reason: null, message: null, startedAt: 0, link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH', mode: 'remote', finishesByItself: false });
  const b = await call(e, 'admin', 'POST', '/api/codex-signin/start');
  assert.strictEqual(b.body.ok, false);
  assert.strictEqual(b.body.reason, 'busy');
  for (const bad of ['not json', {}, { id: '' }, { id: 5 }, '']) {
    assert.strictEqual((await call(e, 'admin', 'POST', '/api/codex-signin/cancel', bad)).status, 400);
  }
  assert.strictEqual((await call(e, 'admin', 'POST', '/api/codex-signin/cancel', { id: 'old' })).status, 409);
  assert.strictEqual(e.si.state().state, 'link', 'bad requests changed nothing');
  assert.strictEqual((await call(e, 'admin', 'POST', '/api/codex-signin/cancel', 'x'.repeat(9000))).status, 413);
  const c = await call(e, 'admin', 'POST', '/api/codex-signin/cancel', { id });
  assert.strictEqual(c.status, 200);
  assert.strictEqual(c.body.attempt.state, 'cancelled');
  assert.ok(e.kills.some(([p, sig]) => p === -e.kids[0].pid && sig === 'SIGTERM'));
});

test('done: onDone is called once; the signed-in answer is kept 30 s and refreshed after a sign-in', async () => {
  R.resetSignedInCache();
  const e = engine();
  let done = 0, asked = 0;
  const extra = { onDone: () => { done++; }, signedIn: async () => { asked++; return true; } };
  await call(e, 'admin', 'POST', '/api/codex-signin/start', null, extra);
  await flush();
  e.kids[0].emit('close', 0);
  await flush();
  const a = await call(e, 'admin', 'GET', '/api/codex-signin', null, extra);
  assert.strictEqual(a.body.attempt.state, 'done');
  await call(e, 'admin', 'GET', '/api/codex-signin', null, extra);
  assert.strictEqual(done, 1);
  assert.strictEqual(asked, 1, 'the second read used the kept answer');
});

test('wrong method and other paths', async () => {
  const e = engine();
  assert.strictEqual((await call(e, 'admin', 'GET', '/api/codex-signin/start')).status, 405);
  assert.strictEqual((await call(e, 'admin', 'POST', '/api/codex-signin')).status, 405);
  assert.strictEqual(await call(e, 'admin', 'GET', '/api/codex-signin/code'), null);
  assert.strictEqual(await call(e, 'admin', 'GET', '/api/claude-signin'), null);
});

test('a failed attempt carries its reason and plain words; the engine failing answers 500 without detail', async () => {
  const e = engine();
  await call(e, 'admin', 'POST', '/api/codex-signin/start');
  await flush();
  e.kids[0].stderr.emit('data', 'device code login is not enabled, enable it under security\n');
  const g = await call(e, 'admin', 'GET', '/api/codex-signin');
  assert.strictEqual(g.body.attempt.state, 'failed');
  assert.strictEqual(g.body.attempt.reason, 'code-disabled');
  assert.match(g.body.attempt.message, /Turn on device code sign-in/);
  const boom = await R.handle({ method: 'POST', pathname: '/api/codex-signin/start', req: asks.admin, isAdminSession: access.isAdminSession, readBody: async () => '', signIn: () => { throw new Error('secret detail'); } });
  assert.strictEqual(boom.status, 500);
  assert.ok(!JSON.stringify(boom.body).includes('secret'));
});

test('access class and server wiring', () => {
  assert.deepStrictEqual(access.classifyRoute('/api/codex-signin', 'GET'), { kind: 'session' });
  assert.deepStrictEqual(access.classifyRoute('/api/codex-signin/start', 'POST'), { kind: 'admin' });
  assert.deepStrictEqual(access.classifyRoute('/api/codex-signin/cancel', 'POST'), { kind: 'admin' });
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const claude = src.indexOf("pathname === '/api/claude-signin'");
  const codex = src.indexOf("pathname === '/api/codex-signin'");
  assert.ok(claude > 0 && codex > claude, 'the ChatGPT block follows the Claude block');
  assert.match(src.slice(codex, codex + 1500), /isAdminSession/);
  assert.match(src.slice(codex, codex + 1500), /onDone/);
});

test('the admin session is checked again after the body is read: start and cancel do nothing for a session that ended meanwhile', async () => {
  for (const p of ['/api/codex-signin/start', '/api/codex-signin/cancel']) {
    const e = engine();
    let calls = 0;
    const started = [];
    const origStart = e.si.start, origCancel = e.si.cancel;
    e.si.start = (...a) => { started.push('start'); return origStart(...a); };
    e.si.cancel = (...a) => { started.push('cancel'); return origCancel(...a); };
    const r = await R.handle({
      method: 'POST', pathname: p, req: asks.admin,
      isAdminSession: () => (++calls === 1),   // admin at the top, not any more once the body is in
      readBody: async () => JSON.stringify({ id: 'x' }), signIn: () => e.si,
    });
    assert.strictEqual(r.status, 403, p);
    assert.strictEqual(r.body.error, R.NOT_ADMIN, p);
    assert.deepStrictEqual(started, [], p + ' must not reach the engine');
    assert.strictEqual(e.kids.length, 0);
  }
});

test('server.js: the ChatGPT routes ask the CURRENT account (liveAdminSession), not the role captured on the request', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const m = src.match(/function liveAdminSession\(req\) \{[\s\S]*?\n\}\n/);
  assert.ok(m, 'liveAdminSession exists in server.js');
  const codex = src.indexOf("pathname === '/api/codex-signin'");
  assert.match(src.slice(codex, codex + 600), /isAdminSession: liveAdminSession\b/, 'the codex routes get it as their callback');
  const make = (user, valid) => new Function('hubAuth', 'access', m[0] + '\nreturn liveAdminSession;')({
    getUser: () => user, isLinkUser: () => false, sessionStillValid: () => valid,
  }, access);
  const req = { hubIdentKind: 'user', hubUser: ADMIN, hubSessionId: 's1' };
  assert.strictEqual(make({ ...ADMIN }, true)(req), true, 'still an admin');
  assert.strictEqual(make({ ...ADMIN }, false)(req), false, 'the session ended meanwhile');
  assert.strictEqual(make({ ...ADMIN, role: 'member' }, true)(req), false, 'demoted meanwhile');
  assert.strictEqual(make({ ...ADMIN, disabled: true }, true)(req), false, 'disabled meanwhile');
  assert.strictEqual(make(null, true)(req), false, 'account gone');
});
