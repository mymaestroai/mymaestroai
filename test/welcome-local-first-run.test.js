'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const welcomeLib = require('../lib/welcome');
const { firstRunTwoFactor } = welcomeLib;

test('the setup code is required again: no isLocalFirstRun exemption exists', () => {
  assert.strictEqual(welcomeLib.isLocalFirstRun, undefined);
  assert.strictEqual(typeof welcomeLib.isAtMachine, 'function', 'isAtMachine stays for the sign-in mode');
});

test('firstRunTwoFactor: ask by default, later only for exactly "later"', () => {
  assert.strictEqual(firstRunTwoFactor(undefined), 'ask');
  assert.strictEqual(firstRunTwoFactor('ask'), 'ask');
  assert.strictEqual(firstRunTwoFactor('later'), 'later');
  for (const v of ['LATER', 'off', '', null, 0, true, {}]) assert.strictEqual(firstRunTwoFactor(v), 'ask', String(v));
});

test('server: setup and the restore routes always need the setup code; state no longer says localSetup', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(!/isLocalFirstRun/.test(src), 'no exemption left in server.js');
  assert.ok(!/localSetup/.test(src), 'state does not say localSetup');
  assert.ok(!/const atMachine/.test(src), 'no atMachine bypass');
  assert.match(src, /if \(!welcome\.checkSetupToken\(b\.setupToken\)\) return jsonResponse\(res, 403, \{ error: 'setup_code'/);
  assert.match(src, /const sentToken = String\(req\.headers\['x-setup-token'\] \|\| ''\);\s*\n\s*if \(!welcome\.checkSetupToken\(sentToken\)\) return jsonResponse\(res, 403, \{ error: 'setup_code' \}\)/);
  assert.match(src, /out\.firstRunTwoFactor = require\('\.\/lib\/welcome'\)\.firstRunTwoFactor\(hubSettings\.getSetting\('firstRunTwoFactor', 'ask'\)\)/);
  // setup only runs while no account exists
  // (accounts-setup-guard: the "accounts file can't be read" refusal comes right after, before the body is read)
  assert.match(src, /if \(hubAuth\.hasUsers\(\)\) return jsonResponse\(res, 403, \{ error: 'setup already done' \}\);\s*\n\s*if \(await accountsUnestablished\(\)\) return jsonResponse\(res, 409[^\n]*\n\s*const b = await authJson\(\)/);
});

test('admin two-factor rule never blocks the first-run flow: required() is read only by invite accept, totp disable and the state', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const uses = src.split('\n').filter(l => /admin2fa\.required\(\)/.test(l));
  for (const l of uses) assert.ok(/needsTotpEnrol|admin2faRequired|totp\/disable|REQUIRED_MESSAGE/.test(l), `unexpected gate: ${l.trim()}`);
  assert.ok(!/\/api\/welcome\/[^\n]*admin2fa\.required/.test(src), 'no /api/welcome route refuses for lack of two-factor');
});
