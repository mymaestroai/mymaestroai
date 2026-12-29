'use strict';
// The behaviour change calls-read-plain-speech: on for a new install, waiting (off) on an existing one; GET /api/voice/status
// carries callDetailsDefault (300 while it is on, else 40) for the pages.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bc = require('../lib/behaviour-changes');
const routes = require('../lib/voice/routes');

const MANIFEST = path.join(__dirname, '..', 'templates', 'behaviour-changes.json');
const ID = 'calls-read-plain-speech';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mm-readplain-'));

test('the registry entry has everything the review turn and the card need, and the lead may switch it', () => {
  const e = bc.manifest(MANIFEST).find((x) => x.id === ID);
  assert.ok(e, 'the entry is in the manifest');
  for (const k of ['title', 'changes', 'benefits', 'costs', 'check', 'on', 'off']) assert.ok(typeof e[k] === 'string' && e[k].length > 10, k);
  assert.strictEqual(e.leadMay, true, 'not a security or spending change');
  assert.ok(!e.quiet, 'it waits for the owner on an existing install');
  assert.strictEqual(e.title, 'Phone and voice calls read stories and explanations in full');
  assert.match(e.changes, /up to about 300 words/);
  assert.match(e.changes, /Lists, tables and code still go to the chat/);
  assert.match(e.changes, /a value someone picked in their voice settings stays as it is/);
  assert.match(e.costs, /Calls talk longer/);
  assert.strictEqual(routes.CALL_DETAILS_CHANGE, ID);
});

test('a new install gets it on', () => {
  const dir = tmp();
  const stateFile = path.join(dir, 'behaviour-reviews.json');
  bc.seedNew({ stateFile, manifestFile: MANIFEST });
  assert.strictEqual(bc.stateOf(ID, { stateFile }), 'on');
});

test('an existing install gets it waiting and off, other decisions untouched', () => {
  const dir = tmp();
  const stateFile = path.join(dir, 'behaviour-reviews.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [{ name: 'lead' }] }));
  fs.writeFileSync(stateFile, JSON.stringify({ entries: { 'deep-research': { state: 'off', by: 'owner', at: '2026-01-01T00:00:00.000Z' } } }));
  const r = bc.migrate({ agentsFile, stateFile, manifestFile: MANIFEST });
  assert.ok(r.added.includes(ID));
  assert.strictEqual(bc.stateOf(ID, { stateFile }), 'pending');
  assert.strictEqual(bc.isOn(ID, { stateFile }), false);
  assert.strictEqual(bc.stateOf('deep-research', { stateFile }), 'off');
});

test('the status value: 300 while the change is on, 40 when it is off or cannot be read', () => {
  assert.strictEqual(routes.callDetailsDefault({ callDetailsDefault: () => 300 }), 300);
  assert.strictEqual(routes.callDetailsDefault({ callDetailsDefault: () => 40 }), 40);
  assert.strictEqual(routes.callDetailsDefault({ callDetailsDefault: () => { throw new Error('x'); } }), 40);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'voice', 'routes.js'), 'utf8');
  assert.match(src, /cloud: cl, callDetailsDefault: callDetailsDefault\(deps\) \};/, 'the shared status body carries it, for members too');
  assert.match(src, /'\/api\/voice\/status' && method === 'GET'\) \{[\s\S]{0,700}?jsonResponse\(res, 200, fullStatus\(\)\);/, 'GET /api/voice/status answers with that body');
});
