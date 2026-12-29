'use strict';
// A module that gates its own tools per agent (levels + caller identity + approvals): its write-class tools are decided by
// the module, not judged write_outside by the hub's policy. Everything else about connector tools stays as it was.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createConnectors } = require('../lib/connectors');
const tp = require('../lib/tool-policy');

const manifestOf = (id) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'modules', id, 'module.json'), 'utf8'));

function rig(manifests, sources = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgp-'));
  const cx = createConnectors({
    file: path.join(dir, 'connectors.json'), keyFile: path.join(dir, '.auth-key'),
    log: () => {}, publish: () => {}, leadNames: () => [],
    moduleManifest: (id) => manifests[id] || null,
    moduleSource: (id) => (manifests[id] ? (sources[id] || 'builtin') : null),
  });
  return cx;
}
// Registers a module connector the way lib/modules does: tool classes from the manifest, caller identity and approvals flags.
function addModule(cx, id, man, over = {}) {
  const tools = {};
  for (const [t, cls] of Object.entries(man.tools)) if (cls !== 'off' && cls !== 'hub') tools[t] = { cls };
  cx.upsert({ id, label: man.name || id, kind: 'mcp', module: id, command: process.execPath, args: ['-e', ''], tools,
    callerIdentity: !!(man.server && man.server.callerIdentity === true), approvals: man.approvals === true, enabled: false, ...over }, { byModule: true });
}
const worker = { name: 'haiku', category: 'worker' };   // write_outside = deny, send = deny
const decideOf = (cx, tool, input = {}) => {
  const off = tp.registerToolClassifier((q) => cx.classifyToolCall(q));
  try { return tp.decide({ agent: worker, tool, input, cwd: '/tmp' }); } finally { off(); }
};

const rooms = manifestOf('app-rooms'), remote = manifestOf('remote-computers');

test('self-gated modules: app-rooms write tools are allowed by policy for an agent whose write_outside is deny', () => {
  const cx = rig({ 'app-rooms': rooms });
  addModule(cx, 'app-rooms', rooms);
  assert.deepEqual(rooms.levels.gatedTools.slice().sort(), Object.keys(rooms.tools).filter(t => rooms.tools[t] === 'write').sort(), 'gatedTools lists every write tool of the module');
  for (const t of rooms.levels.gatedTools) {
    const c = cx.classifyToolCall({ tool: `app-rooms__${t}`, input: { room: 'a' } });
    assert.equal(c.cls, 'module_gated', t);
    assert.equal(c.destKey, 'app-rooms');
    assert.ok(c.summary && c.detail.tool === t, 'summary and detail kept for the audit');
    const d = decideOf(cx, `app-rooms__${t}`, { room: 'a' });
    assert.equal(d.decision, 'allow', `${t}: ${d.reason}`);
    assert.equal(d.cls, 'module_gated');
  }
});

test('remote-computers (no gatedTools): click is write_outside again and denied; its read tools stay read_outside', () => {
  const cx = rig({ 'remote-computers': remote });
  addModule(cx, 'remote-computers', remote);
  assert.equal(cx.classifyToolCall({ tool: 'remote-computers__click', input: { x: 1 } }).cls, 'write_outside');
  assert.equal(decideOf(cx, 'remote-computers__click', { x: 1 }).decision, 'deny');
  assert.equal(cx.classifyToolCall({ tool: 'remote-computers__screenshot' }).cls, 'read_outside');
});

test('a second write tool of the same module that is not in gatedTools stays write_outside (denied)', () => {
  const man = { ...rooms, tools: { ...rooms.tools, room_extra: 'write' } };
  const cx = rig({ 'app-rooms': man });
  addModule(cx, 'app-rooms', man);
  assert.equal(cx.classifyToolCall({ tool: 'app-rooms__room_put' }).cls, 'module_gated');
  assert.equal(cx.classifyToolCall({ tool: 'app-rooms__room_extra' }).cls, 'write_outside');
  assert.equal(decideOf(cx, 'app-rooms__room_extra').decision, 'deny');
  assert.equal(decideOf(cx, 'app-rooms__room_put').decision, 'allow');
});

test('an add-on module that lists gatedTools stays write_outside (denied)', () => {
  const cx = rig({ 'app-rooms': rooms }, { 'app-rooms': 'addon' });
  addModule(cx, 'app-rooms', rooms);
  assert.equal(cx.classifyToolCall({ tool: 'app-rooms__room_put' }).cls, 'write_outside');
  assert.equal(decideOf(cx, 'app-rooms__room_put').decision, 'deny');
});

test('manifest validation: gatedTools naming an unknown or non-write tool is refused', () => {
  const { validateManifest } = require('../lib/modules/manifest');
  const probs = (man) => { const r = validateManifest(man); return Array.isArray(r) ? r : (r && (r.problems || r.errors)) || []; };
  assert.deepEqual(probs(rooms).filter(x => /gatedTools/.test(x)), []);
  const bad = (gated) => probs({ ...rooms, levels: { ...rooms.levels, gatedTools: gated } }).filter(x => /gatedTools/.test(x));
  assert.ok(bad(['room_nope']).length, 'unknown tool');
  assert.ok(bad(['room_list']).length, 'read tool');
  assert.ok(bad([]).length, 'empty list');
  assert.ok(bad(['room_put', 'room_put']).length, 'duplicate');
  assert.ok(bad('room_put').length, 'not a list');
});

test('a module that is not fully self-gated keeps write_outside (deny for this agent)', () => {
  const noLevels = { ...rooms, levels: undefined };
  const noApprovals = { ...rooms, approvals: false };
  const badLevels = { ...rooms, levels: { setting: 'levels', choices: [] } };
  const cases = [
    ['no levels block', noLevels, {}],
    ['invalid levels block', badLevels, {}],
    ['no approvals', noApprovals, {}],
    ['no caller identity', rooms, { callerIdentity: false }],
  ];
  for (const [label, man, over] of cases) {
    const cx = rig({ plain: man });
    addModule(cx, 'plain', man, { approvals: man.approvals === true, ...over });
    assert.equal(cx.classifyToolCall({ tool: 'plain__room_put' }).cls, 'write_outside', label);
    const d = decideOf(cx, 'plain__room_put');
    assert.equal(d.decision, 'deny', label);
  }
  // a module connector whose manifest cannot be found
  const cx = rig({});
  addModule(cx, 'app-rooms', rooms);
  assert.equal(cx.classifyToolCall({ tool: 'app-rooms__room_put' }).cls, 'write_outside');
});

test('a send-class tool of a self-gated module is still judged as send; money too', () => {
  const man = { ...rooms, tools: { ...rooms.tools, room_mail: 'send', room_pay: 'money' } };
  const cx = rig({ 'app-rooms': man });
  addModule(cx, 'app-rooms', man);
  assert.equal(cx.classifyToolCall({ tool: 'app-rooms__room_mail' }).cls, 'send');
  assert.equal(decideOf(cx, 'app-rooms__room_mail').decision, 'deny');
  assert.equal(cx.classifyToolCall({ tool: 'app-rooms__room_pay' }).cls, 'money');
  assert.equal(cx.classifyToolCall({ tool: 'app-rooms__room_status' }).cls, 'read_outside');
});

test('a custom connector (not a module) is unchanged: write -> write_outside, even with the same flags', () => {
  const cx = rig({ custom: rooms });
  cx.upsert({ id: 'custom', label: 'Custom', kind: 'mcp', command: process.execPath, args: ['-e', ''], tools: { do_it: { cls: 'write' } }, callerIdentity: true, approvals: true, enabled: false });
  assert.equal(cx.classifyToolCall({ tool: 'custom__do_it' }).cls, 'write_outside');
  assert.equal(decideOf(cx, 'custom__do_it').decision, 'deny');
});
