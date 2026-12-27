'use strict';
// The lead agent's look (lib/lead-look): icon and blurb on a new install, the one-time fill for an existing one, the roster that
// leaves the shipped lead text out, the words for a default model, and the phone header rules. Temp folders only.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('lead-look-');
const L = (p) => require(path.join(ISO.inst, 'lib', p));
const { LEAD_ICON, LEAD_BLURB } = L('lead-look');
const agentsLib = L('agents.js');
const wp = L('worker-policy');
const billing = L('billing');
const REAL = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(REAL, f), 'utf8');

const temps = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lead-look-t-')); temps.push(d); return d; };
after(() => { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });
function setup(agents) {
  const d = tempDir();
  const agentsFile = path.join(d, 'agents.json'), markerFile = path.join(d, 'lead-look-filled.json');
  if (agents !== undefined) fs.writeFileSync(agentsFile, typeof agents === 'string' ? agents : JSON.stringify(agents, null, 2));
  return { agentsFile, markerFile, disk: () => JSON.parse(fs.readFileSync(agentsFile, 'utf8')), run: () => agentsLib.fillLeadLook({ agentsFile, markerFile }) };
}
const lead = (extra = {}) => ({ name: 'boss', model: 'claude-sdk/default', display: 'Boss', category: 'primary', lead: true, ...extra });
const other = () => ({ name: 'sam', model: 'claude-sdk/default', display: 'Sam', category: 'specialist' });

test('the constants and the example file', () => {
  assert.strictEqual(LEAD_ICON, '🎻');
  assert.ok(!/\uFE0F/.test(LEAD_ICON));
  const ex = JSON.parse(read('data/agents.example.json')).find(a => a.lead === true);
  assert.strictEqual(ex.icon, LEAD_ICON);
  assert.strictEqual(ex.blurb, LEAD_BLURB);
  assert.ok(LEAD_BLURB.length <= 120);
  assert.deepStrictEqual(agentsLib.validateIcon(ex.icon), { ok: true, icon: LEAD_ICON });
  assert.match(read('lib/agents.js'), /lead: true, icon: LEAD_ICON, blurb: LEAD_BLURB/);
});

test('fill sets both when empty, and writes the marker', () => {
  const s = setup([lead({ icon: '', blurb: '  ' }), other()]);
  assert.strictEqual(s.run().changed, 2);
  const l = s.disk()[0];
  assert.strictEqual(l.icon, LEAD_ICON); assert.strictEqual(l.blurb, LEAD_BLURB);
  assert.strictEqual(s.disk()[1].icon, undefined);
  assert.ok(fs.existsSync(s.markerFile));
});

test('fill sets only the empty one and never changes own values', () => {
  const a = setup([lead({ icon: '🔥' })]);
  assert.strictEqual(a.run().changed, 1);
  assert.strictEqual(a.disk()[0].icon, '🔥'); assert.strictEqual(a.disk()[0].blurb, LEAD_BLURB);
  const b = setup([lead({ blurb: 'My own words.' })]);
  assert.strictEqual(b.run().changed, 1);
  assert.strictEqual(b.disk()[0].blurb, 'My own words.'); assert.strictEqual(b.disk()[0].icon, LEAD_ICON);
  const c = setup([lead({ icon: '🔥', blurb: 'Mine' })]);
  assert.strictEqual(c.run().changed, 0);
  assert.deepStrictEqual(c.disk()[0], lead({ icon: '🔥', blurb: 'Mine' }));
  assert.ok(fs.existsSync(c.markerFile), 'marker also when nothing was filled');
});

test('a second run after the owner cleared the blurb changes nothing', () => {
  const s = setup([lead()]);
  assert.strictEqual(s.run().changed, 2);
  const list = s.disk(); list[0].blurb = ''; fs.writeFileSync(s.agentsFile, JSON.stringify(list));
  assert.deepStrictEqual(s.run(), { changed: 0, reason: 'already filled' });
  assert.strictEqual(s.disk()[0].blurb, '');
});

test('no marker when agents.json is missing, unreadable or not a list', () => {
  for (const content of [undefined, '{ not json', '{"a":1}']) {
    const s = setup(content);
    assert.strictEqual(s.run().changed, 0);
    assert.ok(!fs.existsSync(s.markerFile));
  }
});

test('no lead: nothing filled, marker written', () => {
  const s = setup([other()]);
  assert.strictEqual(s.run().changed, 0);
  assert.ok(fs.existsSync(s.markerFile));
  assert.strictEqual(s.disk()[0].icon, undefined);
});

test('start-up calls it after the team guidance migration', () => {
  const src = read('server.js');
  const i = src.indexOf('.migrateTeamGuidance()'), j = src.indexOf('.fillLeadLook()');
  assert.ok(i > 0 && j > i);
});

test('buildSpecialists leaves out the lead with the shipped text, keeps a lead with its own', () => {
  const names = (list) => wp.buildSpecialists(list).map(x => x.name);
  assert.deepStrictEqual(names([lead({ blurb: LEAD_BLURB }), other()]), ['sam']);
  assert.deepStrictEqual(names([lead({ blurb: '  ' + LEAD_BLURB + ' ' }), other()]), ['sam']);
  assert.deepStrictEqual(names([lead({ blurb: 'Runs the team.' }), other()]), ['boss', 'sam']);
});

test('a default model reads Claude (default)', () => {
  assert.strictEqual(billing.plainModelName('claude-sdk/default'), 'Claude (default)');
  const b = billing.billingOf('claude-sdk/default');
  assert.strictEqual(b.name, 'Claude (default)');
  assert.ok(b.display.startsWith('Claude (default) · ') && b.short.startsWith('Claude (default) · '));
  assert.strictEqual(billing.billingOf('claude-sdk/claude-opus-5-6').name, 'claude-opus-5-6');
});

function tailLine(src) {
  const line = src.split('\n').find(l => /^\s*function modelTail\(model\) \{/.test(l));
  assert.ok(line, 'modelTail in source');
  return line.trim().replace(/\s*\/\/.*$/, '');
}
test('the app.js helper, the phone helper and shortModel', () => {
  for (const f of ['app.js', 'mobile.js']) {
    const t = vm.runInNewContext('(' + tailLine(read(f)) + ')');
    assert.strictEqual(t('claude-sdk/default'), 'Claude (default)');
    assert.strictEqual(t('local/default'), 'Default model');
    assert.strictEqual(t('claude-sdk/claude-opus-5-6'), 'claude-opus-5-6');
    assert.strictEqual(t('local/qwen3.8-27b'), 'qwen3.8-27b');
    assert.strictEqual(t(undefined), '');
  }
  const mobile = read('mobile.js');
  const a = mobile.indexOf('function shortModel(model)');
  const ctx = vm.createContext({});
  vm.runInContext(tailLine(mobile) + '\n' + mobile.slice(a, mobile.indexOf('\n}\n', a) + 3), ctx);
  assert.strictEqual(ctx.shortModel('claude-sdk/default'), 'Claude (default)');
  assert.strictEqual(ctx.shortModel('claude-sdk/claude-opus-5-6'), 'claude-opus-5-6');
  assert.strictEqual(ctx.shortModel('local/qwen3.8-27b'), 'qwen3.8-27b');
});

test('the desktop row: the description stands in for a default model only; a real model name stays in the line', () => {
  const src = read('app.js');
  const a = src.indexOf('    function agentButton(agent) {');
  const ctx = vm.createContext({ hubEsc: (s) => String(s), capName: (s) => s, agentRowNameAttrs: () => '', buildLineHtml: () => '' });
  vm.runInContext(tailLine(src) + '\n' + src.slice(a, src.indexOf('\n    }\n', a) + 6), ctx);
  const row = (x) => ctx.agentButton({ name: 'boss', model: 'claude-sdk/default', ...x });
  const lineOf = (h) => /<span class="model">([^<]*)/.exec(h)[1], tipOf = (h) => /title="([^"]*)"/.exec(h)[1];
  const d = row({ blurb: 'Helps.' });
  assert.strictEqual(lineOf(d), 'Helps.');
  assert.strictEqual(tipOf(d), 'Helps. · Claude (default)');
  assert.strictEqual(lineOf(row({})), 'Claude (default)');
  const m = row({ blurb: 'Helps.', model: 'claude-sdk/claude-opus-5-6' });
  assert.strictEqual(lineOf(m), 'claude-opus-5-6');
  assert.strictEqual(tipOf(m), 'Helps.');
  assert.strictEqual(lineOf(row({ blurb: 'Helps.', autoModel: true })), 'Auto');
});

test('the phone header rules exist for #agents-head', () => {
  const h = read('mobile.html');
  for (const r of [
    /#agents-head\.has-mode-toggle \.iconbtn \{ min-width: 36px; \}/,
    /#agents-head\.has-mode-toggle \.mode-toggle \{ gap: 3px; padding: 0 2px; font-size: 11px; \}/,
    /#agents-head\.has-mode-toggle \.mode-toggle \.mt-track \{ width: 26px; \}/,
    /#agents-head\.has-mode-toggle \.mode-toggle\[aria-checked="true"\] \.mt-knob \{ transform: translateX\(9px\); \}/,
    /#agents-head\.has-mode-toggle #owner-view \{ padding: 0 4px; \}/,
    /@media \(min-width: 381px\) \{ #agents-head\.has-mode-toggle h1 \{ flex-shrink: 0; \} \}/,
  ]) assert.match(h, r);
});
