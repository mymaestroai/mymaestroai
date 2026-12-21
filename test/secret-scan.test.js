'use strict';
// lib/secret-scan: looksLikeSecret refuses real-looking keys, passes plain prose and file paths. Runs on a throwaway install copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('secret-scan-');
const { looksLikeSecret } = require(path.join(ISO.lib, 'secret-scan'));
const journal = require(path.join(ISO.lib, 'settings-journal'));
const linked = require(path.join(ISO.lib, 'net', 'linked-models'));

test('the two source lists are exported', () => {
  assert.ok(Array.isArray(journal.SECRET_PATTERNS) && journal.SECRET_PATTERNS.length > 5);
  assert.ok(Array.isArray(linked.CREDENTIAL_RES) && linked.CREDENTIAL_RES.length > 3);
});

test('real-looking fake keys are flagged', () => {
  const cases = [
    'use sk-abcdefghijklmnop1234567890ABCDEF for it',
    'sk-ant-api03-abcdefghijklmnopqrstuvwx',
    'the token ghp_abcdefghijklmnopqrstuvwxyz0123456789 works',
    'aws key AKIAIOSFODNN7EXAMPLE here',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----',
    'Authorization: Bearer abcdef1234567890abcdef',
    'password: hunter2hunter2',
    'API_KEY=abcd1234efgh',
    'xoxb-1234567890-abcdefghij',
    'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4',
    'Zk3Qx9Lm2Vb7Nc4Rt8Yp1Ws6Hd5Jf0GaXe',          // long mixed token
    '0x' + 'ab12'.repeat(16),
  ];
  for (const c of cases) assert.equal(looksLikeSecret(c), true, c);
});

test('plain prose and file paths are not flagged', () => {
  const cases = [
    'The build finished and the report is in the shared folder.',
    'Agent-a will check the invoice totals tomorrow morning.',
    'See /home/sam/projects/quarterly-report/notes/2026-12-meeting-summary.md for details',
    'lib/team-boards.js and test/team-boards.test.js changed',
    'We need a password policy discussion next week.',
    'The token count per request is about 4000.',
    'Qwen3-30B-A3B-Instruct-2507-Q4_K_M is the local model file',
    'a_very_long_snake_case_function_name_for_parsing_results_2026',
    'commit bb334a68 is the base',
    '',
    undefined,
  ];
  for (const c of cases) assert.equal(looksLikeSecret(c), false, String(c));
});

test('the check does not keep state between calls (global regexes)', () => {
  const t = 'sk-abcdefghijklmnop1234567890ABCDEF';
  for (let i = 0; i < 5; i++) assert.equal(looksLikeSecret(t), true);
});
