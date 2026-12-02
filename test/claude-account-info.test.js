'use strict';
// Tests for lib/claude-account-info.js. Every config file is written into a
// throwaway folder from fs.mkdtempSync; the real home is never touched.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readClaudeAccount, readCodexAccount } = require('../lib/claude-account-info.js');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'));
}

function writeClaude(dir, obj) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(obj));
  return {
    env: { CLAUDE_CONFIG_DIR: dir },
    homedir: path.join(dir, 'unused-home')
  };
}

function base64url(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function writeCodex(dir, obj) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(obj));
  return {
    env: { CODEX_HOME: dir },
    homedir: path.join(dir, 'unused-home')
  };
}

// 1. email + plan + a real company org -> all three.
test('readClaudeAccount returns email, plan and a company org', () => {
  const dir = tmp();
  const { env, homedir } = writeClaude(dir, {
    oauthAccount: {
      emailAddress: 'owner@example.com',
      planDisplayName: 'Max',
      organizationName: 'Acme Robotics Inc.'
    },
    accessToken: 'fake-token-0000',
    userID: 'fake-user-id'
  });
  const r = readClaudeAccount({ env, homedir });
  assert.deepStrictEqual(r, {
    email: 'owner@example.com',
    plan: 'Max',
    org: 'Acme Robotics Inc.'
  });
});

// 2. personal-looking orgs -> org null.
test('readClaudeAccount nulls out personal-looking orgs', () => {
  for (const org of [
    "owner@example.com's Organization",
    'Personal',
    'owner@example.com'
  ]) {
    const dir = tmp();
    const { env, homedir } = writeClaude(dir, {
      oauthAccount: {
        emailAddress: 'owner@example.com',
        planDisplayName: 'Max',
        organizationName: org
      }
    });
    const r = readClaudeAccount({ env, homedir });
    assert.strictEqual(r.email, 'owner@example.com');
    assert.strictEqual(r.org, null, `org should be null for: ${org}`);
  }
  // a mixed-case "Personal" prefix is also nulled
  const dir2 = tmp();
  const c2 = writeClaude(dir2, {
    oauthAccount: {
      emailAddress: 'owner@example.com',
      organizationName: "PERSONAL Workspace"
    }
  });
  assert.strictEqual(readClaudeAccount(c2).org, null);
});

// 3. CLAUDE_CONFIG_DIR set -> reads <dir>/.claude.json, not homedir.
test('readClaudeAccount respects CLAUDE_CONFIG_DIR', () => {
  const dir = tmp();
  const home = tmp(); // homedir has no .claude.json at all
  const { env } = writeClaude(dir, {
    oauthAccount: { emailAddress: 'owner@example.com' }
  });
  const r = readClaudeAccount({ env, homedir: home });
  assert.deepStrictEqual(r, { email: 'owner@example.com', plan: null, org: null });

  // with no CLAUDE_CONFIG_DIR the homedir path is used
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    oauthAccount: { emailAddress: 'owner@example.com' }
  }));
  const r2 = readClaudeAccount({ env: {}, homedir: home });
  assert.strictEqual(r2.email, 'owner@example.com');
});

// 4. each of these -> null.
test('readClaudeAccount returns null on bad input', () => {
  // missing file
  const missing = tmp();
  assert.strictEqual(readClaudeAccount({
    env: { CLAUDE_CONFIG_DIR: missing }, homedir: missing
  }), null);

  // invalid JSON
  const badJson = tmp();
  fs.mkdirSync(badJson, { recursive: true });
  fs.writeFileSync(path.join(badJson, '.claude.json'), '{not json');
  assert.strictEqual(readClaudeAccount({
    env: { CLAUDE_CONFIG_DIR: badJson }, homedir: badJson
  }), null);

  // no oauthAccount
  const noOAuth = tmp();
  const c1 = writeClaude(noOAuth, { somethingElse: 1 });
  assert.strictEqual(readClaudeAccount(c1), null);

  // oauthAccount present but emailAddress not a string
  const noEmail = tmp();
  const c2 = writeClaude(noEmail, { oauthAccount: { emailAddress: 12345 } });
  assert.strictEqual(readClaudeAccount(c2), null);

  // an email with a space
  const spaced = tmp();
  const c3 = writeClaude(spaced, { oauthAccount: { emailAddress: 'own er@example.com' } });
  assert.strictEqual(readClaudeAccount(c3), null);

  // a file over 5 MB
  const big = tmp();
  fs.mkdirSync(big, { recursive: true });
  const bigFile = path.join(big, '.claude.json');
  const fh = fs.openSync(bigFile, 'w');
  // write 5 MB + 1 byte of '0'
  const chunk = Buffer.alloc(1024 * 1024, '0');
  for (let i = 0; i < 5; i++) fs.writeSync(fh, chunk);
  fs.writeSync(fh, '0');
  fs.closeSync(fh);
  assert.strictEqual(readClaudeAccount({
    env: { CLAUDE_CONFIG_DIR: big }, homedir: big
  }), null);
});

// 5. exactly the keys email, plan, org; other fields never leak.
test('readClaudeAccount result has exactly email, plan, org', () => {
  const dir = tmp();
  const { env, homedir } = writeClaude(dir, {
    oauthAccount: {
      emailAddress: 'owner@example.com',
      planDisplayName: 'Max',
      organizationName: 'Acme Robotics Inc.',
      accessToken: 'fake-token-0000',
      userID: 'fake-user-id',
      scopes: ['a', 'b']
    },
    projects: { '/a': 1 },
    globalConfig: { theme: 'dark' }
  });
  const r = readClaudeAccount({ env, homedir });
  assert.deepStrictEqual(Object.keys(r).sort(), ['email', 'org', 'plan']);
  const s = JSON.stringify(r);
  assert.ok(!s.includes('fake-token-0000'));
  assert.ok(!s.includes('fake-user-id'));
  assert.ok(!s.includes('theme'));
});

// 6. readCodexAccount happy path: fake 3-part id token.
test('readCodexAccount decodes the claims part and hides tokens', () => {
  const dir = tmp();
  const idToken = 'x.' + base64url({
    email: 'owner@example.com',
    'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' }
  }) + '.y';
  const { env, homedir } = writeCodex(dir, {
    tokens: {
      id_token: idToken,
      access_token: 'fake-access-0000',
      refresh_token: 'fake-refresh-0000'
    }
  });
  const r = readCodexAccount({ env, homedir });
  assert.deepStrictEqual(r, { email: 'owner@example.com', plan: 'ChatGPT Pro' });
  assert.deepStrictEqual(Object.keys(r).sort(), ['email', 'plan']);
  const s = JSON.stringify(r);
  assert.ok(!s.includes(idToken));
  assert.ok(!s.includes('fake-access-0000'));
  assert.ok(!s.includes('fake-refresh-0000'));
});

// 7. readCodexAccount edge cases.
test('readCodexAccount edge cases', () => {
  // CODEX_HOME respected: homedir/.codex has no auth.json, CODEX_HOME does
  const home = tmp();
  const codex = tmp();
  const good = {
    email: 'owner@example.com',
    'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' }
  };
  const goodToken = 'x.' + base64url(good) + '.y';
  const { env, homedir } = writeCodex(codex, { tokens: { id_token: goodToken } });
  const r = readCodexAccount({ env, homedir: home });
  assert.deepStrictEqual(r, { email: 'owner@example.com', plan: 'ChatGPT Plus' });

  // missing file -> null
  const missing = tmp();
  assert.strictEqual(readCodexAccount({
    env: { CODEX_HOME: missing }, homedir: missing
  }), null);

  // id_token with 2 parts -> null
  const two = tmp();
  const c2 = writeCodex(two, { tokens: { id_token: 'aa.bb' } });
  assert.strictEqual(readCodexAccount(c2), null);

  // middle part not JSON -> null
  const bad = tmp();
  const c3 = writeCodex(bad, { tokens: { id_token: 'x.' + Buffer.from('not json at all').toString('base64url') + '.y' } });
  assert.strictEqual(readCodexAccount(c3), null);

  // unknown plan type -> plan null (email still returned)
  const unknown = tmp();
  const c4 = writeCodex(unknown, {
    tokens: {
      id_token: 'x.' + base64url({
        email: 'owner@example.com',
        'https://api.openai.com/auth': { chatgpt_plan_type: 'enterprise_edu' }
      }) + '.y'
    }
  });
  assert.deepStrictEqual(readCodexAccount(c4), { email: 'owner@example.com', plan: null });

  // no email in claims -> null
  const noEmail = tmp();
  const c5 = writeCodex(noEmail, {
    tokens: {
      id_token: 'x.' + base64url({
        'https://api.openai.com/auth': { chatgpt_plan_type: 'free' }
      }) + '.y'
    }
  });
  assert.strictEqual(readCodexAccount(c5), null);
});
