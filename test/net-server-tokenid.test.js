'use strict';
// Source checks on server.js: the chat routes pass the token's id (from req.hubToken, never the body) and the task store opens only while the network is on.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const line = (needle) => SRC.split('\n').filter((l) => l.includes(needle));

test('POST /api/chat/stream and POST /api/chat pass tokenId from req.hubToken', () => {
  for (const call of ['return handleChatStream(body, res, {', 'return handleChat(body, res, {']) {
    const ls = line(call);
    assert.equal(ls.length, 1, call);
    assert.match(ls[0], /token: !!req\.hubToken && !req\.hubService,\s*tokenId: req\.hubToken && !req\.hubService && req\.hubToken\.id != null \? String\(req\.hubToken\.id\)/);
    assert.ok(!/body\.tokenId|body\.token_id/.test(ls[0]));
  }
});

test('every ctx that sets token for a chat turn also sets tokenId', () => {
  for (const l of SRC.split('\n')) {
    if (/\bhandleChat(Stream)?\(body, res, \{/.test(l) && /token: /.test(l)) assert.match(l, /tokenId:/);
  }
});

test('the task store is opened at start-up only when isOn()', () => {
  const ls = line("require('./lib/net/tasks').getTasks().init()");
  assert.equal(ls.length, 1);
  assert.match(ls[0], /if \(require\('\.\/lib\/net\/enabled'\)\.isOn\(\)\)/);
  assert.ok(ls[0].indexOf('isOn()') < ls[0].indexOf('.init()'));
  assert.equal(SRC.split('lib/net/tasks').length - 1, 1, 'tasks.js is required nowhere else in server.js');
});
