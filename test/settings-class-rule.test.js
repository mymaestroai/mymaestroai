'use strict';
// The shared class rule: lib/settings-tool.js classOfRecord (module-level, pure) is the one rule for a record's class
// ('once' | 'confirm' | 'screen'); the tool's own classOf calls it, and lib/feature-guide.js switchable() uses it for an
// admin with no agent. Both are loaded from a throwaway install (test/helpers/isolated-install.js): settings-apply's
// check() reads data/settings.json, and the real install's data/ must not be touched under the data-guard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall, REAL } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('scrule-');
const settingsApply = require(path.join(inst.lib, 'settings-apply'));
const settingsTool = require(path.join(inst.lib, 'settings-tool'));
const classOfRecord = settingsTool.classOfRecord;
const G = require(path.join(inst.lib, 'feature-guide'));
const records = JSON.parse(fs.readFileSync(path.join(REAL, 'templates', 'settings-records.json'), 'utf8')).records;

test('classOfRecord: hand-built records give the expected class', () => {
  const admin = { isAdmin: true };
  const member = { isAdmin: false };
  // a dangerous record: screen, no matter what the lead says
  assert.equal(classOfRecord({ id: 'X-1', kind: 'setting', danger: 'dangerous', lead: 'apply', storedAs: 'settings.dangerousThing' }, { settingsApply, person: admin }), 'screen');
  // a lead 'apply' record: at once
  assert.equal(classOfRecord({ id: 'X-2', kind: 'setting', danger: 'everyday', lead: 'apply', storedAs: 'settings.sidebarGuide' }, { settingsApply, person: admin }), 'once');
  // a lead 'confirm' record: a card
  assert.equal(classOfRecord({ id: 'X-3', kind: 'setting', danger: 'care', lead: 'confirm', storedAs: 'settings.workersAtOnce.claude-sdk' }, { settingsApply, person: admin }), 'confirm');
  // a device-stored record (localStorage): its screen only
  assert.equal(classOfRecord({ id: 'X-4', kind: 'setting', danger: 'everyday', lead: 'apply', storedAs: 'localStorage:hub-files-sort' }, { settingsApply, person: admin }), 'screen');
  // a non-admin person, a who: 'admin' record and a non-agent target: its screen only
  assert.equal(classOfRecord({ id: 'X-5', kind: 'setting', danger: 'everyday', lead: 'apply', who: 'admin', storedAs: 'settings.sidebarGuide' }, { settingsApply, person: member }), 'screen');
  // the same record for an admin: at once (the who rule is a member's only)
  assert.equal(classOfRecord({ id: 'X-5', kind: 'setting', danger: 'everyday', lead: 'apply', who: 'admin', storedAs: 'settings.sidebarGuide' }, { settingsApply, person: admin }), 'once');
  // the kill switch (an action target): at once for an admin, screen for a member
  const halt = { id: 'X-6', kind: 'setting', lead: 'apply', storedAs: 'data/hub-halt.json' };
  assert.equal(classOfRecord(halt, { settingsApply, person: admin }), 'once');
  assert.equal(classOfRecord(halt, { settingsApply, person: member }), 'screen');
  // an agent Access row: screen without an agent name, and a card only when the agent is not a member's
  const access = { id: 'X-7', kind: 'setting', danger: 'care', lead: 'confirm', leadAgentAccess: true, storedAs: 'agents[].sandbox' };
  assert.equal(classOfRecord(access, { settingsApply, person: admin }), 'screen');
  assert.equal(classOfRecord(access, { settingsApply, person: admin, agentName: 'x', resolveAgent: () => null }), 'screen');
  assert.equal(classOfRecord(access, { settingsApply, person: admin, agentName: 'x', resolveAgent: () => ({ name: 'x' }), isMemberAgent: () => false }), 'confirm');
  assert.equal(classOfRecord(access, { settingsApply, person: admin, agentName: 'x', resolveAgent: () => ({ name: 'x' }), isMemberAgent: () => true }), 'screen');
});

test('switchable: every eligible record matches classOfRecord for an admin with no agent', () => {
  const person = { isAdmin: true };
  const seen = [];
  for (const r of records) {
    if (r.mergedInto) continue;
    if (r.kind !== 'setting' && settingsApply.target(r).kind !== 'action') continue;
    seen.push(r.id);
    const expected = classOfRecord(r, { settingsApply, person }) !== 'screen';
    assert.equal(G.switchable(r, settingsApply), expected, r.id);
  }
  assert.ok(seen.length > 0, 'the record file gave no eligible record (wrong file?)');
  // switchable's own guards: a non-object or a merged record is never switchable
  assert.equal(G.switchable(null, settingsApply), false);
  assert.equal(G.switchable('nope', settingsApply), false);
  assert.equal(G.switchable({ id: 'M-1', kind: 'setting', lead: 'apply', storedAs: 'settings.sidebarGuide', mergedInto: 'OPT-0001' }, settingsApply), false);
});
