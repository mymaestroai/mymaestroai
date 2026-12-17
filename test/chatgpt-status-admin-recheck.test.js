'use strict';
// server.js /api/welcome/chatgpt-status: the ChatGPT account goes only to a person who is an admin at the moment of answering
// (looked at again after the awaited status, before withChatgptAccount). Source pin: server.js is not started here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const at = SRC.indexOf("pathname === '/api/welcome/chatgpt-status'");
const block = SRC.slice(at, SRC.indexOf("pathname === '/api/welcome/local'", at));

test('the chatgpt-status route re-checks the admin after the await and before withChatgptAccount', () => {
  assert.ok(at > 0 && block.length > 100);
  const awaited = block.indexOf('await ');
  const user = block.indexOf('hubAuth.getUser(');
  const wrap = block.indexOf('withChatgptAccount(');
  assert.ok(awaited >= 0 && user > awaited && wrap > user, 'await, then the fresh user, then withChatgptAccount');
  for (const part of ['access.isAdminSession(req)', "role === 'admin'", '.disabled', 'hubAuth.isLinkUser(', 'req.hubSessionId', 'hubAuth.sessionStillValid(req.hubSessionId']) {
    const i = block.indexOf(part);
    assert.ok(i > awaited && i < wrap, part + ' is checked after the await and before withChatgptAccount');
  }
  assert.ok(!/withChatgptAccount\([^)]*isAdminSession\(req\)\)/.test(block), 'the answer is not decided by the request-time check alone');
});
