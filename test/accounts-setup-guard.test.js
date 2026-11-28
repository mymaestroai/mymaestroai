'use strict';
// No first admin while the accounts file can't be read, or is missing while agents still have owners: no setup code is made at
// start, the setup and Welcome-restore routes refuse, and the Welcome page shows the reason instead of a form (member-fail-closed).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const page = fs.readFileSync(path.join(__dirname, '..', 'welcome.html'), 'utf8');
const block = (start, len = 1600) => { const i = src.indexOf(start); assert.ok(i >= 0, start); return src.slice(i, i + len); };

test('the helper: unreadable = blocked; missing = blocked only while an agent has an owner; any error = blocked', () => {
  const fn = block('async function accountsUnestablished()', 500);
  assert.match(fn, /try \{ why = hubAuth\.accountsProblem\(\); \} catch \{ return true; \}/);
  assert.match(fn, /if \(why === 'unreadable'\) return true;/);
  assert.match(fn, /if \(why === 'missing'\) \{ try \{ return \(await getAgents\(\)\)\.some\(\(a\) => a && a\.owner\); \} catch \{ return true; \} \}/);
});

test('POST /api/auth/setup refuses before reading the code or creating an account', () => {
  const r = block("if (pathname === '/api/auth/setup' && req.method === 'POST') {");
  const guard = r.indexOf("if (await accountsUnestablished()) return jsonResponse(res, 409, { error: 'accounts_unreadable'");
  assert.ok(guard > 0);
  assert.ok(guard < r.indexOf('checkSetupToken('), 'refused before the setup code is checked');
  assert.ok(guard < r.indexOf('createUser('), 'and before any account is made');
});

test('the Welcome-page restore refuses too (a backup brings its own accounts)', () => {
  const r = block("if (pathname.startsWith('/api/welcome/restore/') && req.method === 'POST') {");
  const guard = r.indexOf("if (await accountsUnestablished()) return jsonResponse(res, 409, { error: 'accounts_unreadable'");
  assert.ok(guard > 0 && guard < r.indexOf('checkSetupToken('));
});

test('/api/welcome/state says why and never says the code is right', () => {
  const r = block("if (pathname === '/api/welcome/state' && req.method === 'GET') {");
  assert.match(r, /if \(unestablished\) \{ out\.accountsUnreadable = true; out\.codeOk = false; out\.detail = ACCOUNTS_UNREADABLE_DETAIL; \}\s*else if \(!accounts\) out\.codeOk = welcome\.checkSetupToken/);
});

test('at start no setup code is made and no setup link printed while the accounts are unestablished', () => {
  const r = block('if (!hubAuth.hasUsers()) accountsUnestablished().then((blocked) => {', 700);
  assert.ok(r.indexOf('if (blocked) {') < r.indexOf('ensureSetupToken()'));
});

test('the Welcome page shows the reason and no setup form', () => {
  const i = page.indexOf('if (state.accountsUnreadable)');
  assert.ok(i > 0 && i < page.indexOf("if (!state.accounts) return show(state.codeOk ? 's-start' : 's-code', 0);"));
  assert.match(page.slice(i, i + 300), /\$\('loading'\)\.textContent = state\.detail/);
});
