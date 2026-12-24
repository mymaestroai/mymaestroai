'use strict';
// The behaviour change 'verified-figures-guidance': verifiedFiguresTextFor in lib/sdk-chat.js, run in a small sandbox with fake agents and a
// temp table file (VERIFIED_FIGURES_FILE); plus the manifest entry and the new-install / existing-install defaults (lib/behaviour-changes).
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SDK = fs.readFileSync(path.join(ROOT, 'lib', 'sdk-chat.js'), 'utf8');
const bc = require('../lib/behaviour-changes');
const MANIFEST = path.join(ROOT, 'templates', 'behaviour-changes.json');
const ID = 'verified-figures-guidance';
const LINE = '\n\n## VERIFIED FIGURES\nBefore quoting a yearly limit, rate or threshold, check figure_lookup; when you verify one from an official source, save it with figure_record (link and the exact words that show it).';

const temps = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vfg-')); temps.push(d); return d; };
after(() => { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });

const grab = (head) => {
  const i = SDK.indexOf(head);
  assert.ok(i >= 0, head);
  let depth = 0;
  for (let k = SDK.indexOf(') {', i) + 2; k < SDK.length; k++) { if (SDK[k] === '{') depth++; else if (SDK[k] === '}') { depth--; if (depth === 0) return SDK.slice(i, k + 1); } }
  throw new Error('unbalanced ' + head);
};
const AGENTS = [
  { name: 'maestro', category: 'primary', lead: true },
  { name: 'ana_main', category: 'primary', owner: 'u-admin' },
  { name: 'ana_helper', category: 'worker', owner: 'u-admin' },
  { name: 'unowned_specialist', category: 'specialist' },
  { name: 'kim_main', category: 'primary', owner: 'u-kim' },
  { name: 'kim_helper', category: 'specialist', owner: 'u-kim' },
];
function sandbox({ on = { [ID]: true }, figures = 1, virtual = [] } = {}) {
  const dir = tempDir();
  const file = path.join(dir, 'verified-figures.json');
  if (figures !== null) fs.writeFileSync(file, JSON.stringify({ v: 1, figures: Array.from({ length: figures }, (_, i) => ({ id: 'f' + i })) }));
  const env = { VERIFIED_FIGURES_FILE: file };
  const ctx = {
    require: (p) => { if (p === './behaviour-changes') return { isOn: (id) => !!on[id] }; throw new Error('unexpected ' + p); },
    process: { env }, fs, path, __dirname: path.join(ROOT, 'lib'),
    temporalWorkers: { isVirtual: (n) => virtual.includes(n) },
    isIsolatedTurn: () => false,
    getAgents: async () => AGENTS,
    adminIdSet: () => new Set(['u-admin']),
  };
  vm.createContext(ctx);
  vm.runInContext(`${grab('function verifiedFigureCount(')}\n${grab('async function verifiedFiguresTextFor(')}\nthis.text = verifiedFiguresTextFor;`, ctx);
  return { ctx, file };
}

test('ON and one figure: every admin-side agent (lead, primary, worker, unowned) gets the line', async () => {
  const s = sandbox();
  for (const n of ['maestro', 'ana_main', 'ana_helper', 'unowned_specialist']) assert.strictEqual(await s.ctx.text(n), LINE, n);
});

test("a member's agent never gets it, on or not; nor a temporary worker or an unknown agent", async () => {
  const s = sandbox({ virtual: ['tw-1'] });
  for (const n of ['kim_main', 'kim_helper', 'tw-1', 'nobody']) assert.strictEqual(await s.ctx.text(n), '', n);
});

test('OFF, pending or missing: no line for anyone, even with figures in the table', async () => {
  for (const on of [{}, { [ID]: false }, { 'team-guidance': true }]) {
    const s = sandbox({ on, figures: 3 });
    for (const a of AGENTS) assert.strictEqual(await s.ctx.text(a.name), '', `${a.name} ${JSON.stringify(on)}`);
  }
  // pending in a real state file reads as not on
  const d = tempDir(); const stateFile = path.join(d, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ entries: { [ID]: { state: 'pending', by: 'update', at: '2026-01-01T00:00:00.000Z' } } }));
  assert.strictEqual(bc.isOn(ID, { stateFile }), false);
});

test('ON but the table is empty, missing or unreadable: no line', async () => {
  assert.strictEqual(await sandbox({ figures: 0 }).ctx.text('ana_main'), '');
  assert.strictEqual(await sandbox({ figures: null }).ctx.text('ana_main'), '', 'no file');
  const s = sandbox({ figures: 1 });
  fs.writeFileSync(s.file, '{broken');
  assert.strictEqual(await s.ctx.text('ana_main'), '', 'unreadable');
  fs.writeFileSync(s.file, JSON.stringify({ v: 1, figures: 'x' }));
  assert.strictEqual(await s.ctx.text('ana_main'), '', 'wrong shape');
  fs.writeFileSync(s.file, JSON.stringify({ v: 1, figures: [{ id: 'a' }] }));
  assert.strictEqual(await s.ctx.text('ana_main'), LINE, 'the table read fresh each turn');
});

test('the manifest entry is lead-switchable and new installs get it ON, existing installs get it pending (off)', () => {
  const e = bc.manifest(MANIFEST).find((c) => c.id === ID);
  assert.ok(e && e.leadMay === true);
  assert.match(e.changes, /^Your agents check the shared list of verified figures \(tax limits, benefit amounts, rates\) before quoting one, and add figures they verify from an official government source/);
  const n = tempDir();
  const fresh = { stateFile: path.join(n, 'state.json'), manifestFile: MANIFEST, agentsFile: path.join(n, 'agents.json') };
  assert.strictEqual(bc.seedNew(fresh).seeded, true);
  assert.strictEqual(bc.isOn(ID, { stateFile: fresh.stateFile }), true, 'new install');
  const x = tempDir();
  const old = { stateFile: path.join(x, 'state.json'), manifestFile: MANIFEST, agentsFile: path.join(x, 'agents.json') };
  fs.writeFileSync(old.agentsFile, '[]');
  assert.ok(bc.migrate(old).added.includes(ID));
  assert.strictEqual(bc.readState(old.stateFile).entries[ID].state, 'pending');
  assert.strictEqual(bc.isOn(ID, { stateFile: old.stateFile }), false, 'existing install');
});

test('the line is appended at the gateway, SDK and Codex sites and counted in the slim profile; gated by the change and by the table', () => {
  assert.strictEqual((SDK.match(/\(await askLeadTextFor\(agentName\)\) \+ \(await verifiedFiguresTextFor\(agentName\)\)/g) || []).length, 3);
  assert.match(SDK, /\[teamGuidanceTextFor, askLeadTextFor, verifiedFiguresTextFor, workPracticesTextFor\]/);
  assert.match(grab('async function verifiedFiguresTextFor('), /isOn\('verified-figures-guidance'\)\) return '';[\s\S]*verifiedFigureCount\(\) < 1\) return '';/);
});
