'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const HINT = 'Programs using this token must reach your Maestro at localhost or 127.0.0.1. The computer\'s own name or any other address is refused.';
const NEW_REASON = 'this token works only on the computer your Maestro runs on, at localhost or 127.0.0.1';
const OLD_REASON = 'this token works from the computer your Maestro runs on only';

test('users.html shows the token-local hint', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'users.html'), 'utf8');
  assert.ok(html.includes('id="token-local-hint"'), 'users.html must contain id="token-local-hint"');
  assert.ok(html.includes(HINT), 'users.html must contain the exact hint sentence');
});

test('lib/auth.js uses the new refusal string', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'auth.js'), 'utf8');
  assert.ok(src.includes(NEW_REASON), 'lib/auth.js must contain the new refusal string');
  assert.ok(!src.includes(OLD_REASON), 'lib/auth.js must not contain the old refusal string');
});
