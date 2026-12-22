'use strict';
// The lead's follow-up list, the reminder when a hand-off ends, and reports the person asked for reaching them
// (behaviour change lead-follow-through): lib/followups.js, the onEnded hook of lib/hand-offs.js, report_to_owner of hand_off and
// run_job, and the wiring in lib/sdk-chat.js. lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('followups-iso-');
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'zz_lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'zz_studio', display: 'Studio', category: 'primary', model: 'claude-sdk/claude-opus-5-5' },
  { name: 'zz_worker', display: 'Worker', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
  { name: 'zz_spare', display: 'Spare', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
  ...'abcdefgh'.split('').map((c) => ({ name: `zz_lead_${c}`, display: `Lead ${c}`, category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' })),
  { name: 'zz_memberlead', display: 'Member lead', category: 'primary', lead: true, owner: 'u-member', model: 'claude-sdk/claude-opus-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });

const fu = L('followups');
const { HandOffs } = L('hand-offs');
const handOffTools = L('hand-off-tools');
const jobsLib = L('jobs');
const bc = L('behaviour-changes');
const hubEvents = L('hub-events');
const settings = L('settings');
const sdkChat = L('sdk-chat');
L('agents').getAgentsSync(true);
const { turnRegistry, setTestStreamer } = sdkChat.__turn;
const { forOwnerMarks } = sdkChat.__forOwner;
const X = sdkChat.__followUps;

// The behaviour change, switched by the test (sdk-chat asks bc.isOn at each call; the 2 s state cache never gets in the way).
let flag = true;
const realIsOn = bc.isOn;
bc.isOn = (id, o) => (id === 'lead-follow-through' ? flag : realIsOn(id, o));

const temps = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'followups-t-')); temps.push(d); return d; };
after(() => { setTestStreamer(null); bc.isOn = realIsOn; for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });
const tick = () => new Promise((r) => setImmediate(r));
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };

// ── the store ───────────────────────────────────────────────────────────────────────────────────────
const T0 = Date.parse('2026-11-20T12:00:00Z');
function store(over = {}) {
  const dir = tmpDir();
  const file = path.join(dir, 'followups.json');
  const clock = { t: T0 };
  const s = fu.createFollowUps({ file, now: () => clock.t, ...over });
  return { s, file, clock, dir };
}
const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('store: add, list and close through the tool; ids are fu- and 8 hex; the file is mode 0600 with the documented shape', () => {
  const { s, file, clock } = store();
  const out = s.runTool('lead', { action: 'add', text: 'Write the release notes', agent: 'scribe' });
  assert.match(out, /^Added fu-[0-9a-f]{8} \(suits scribe\)\. 1 open item on your list\.$/);
  s.runTool('lead', { action: 'add', text: 'Check the backups' });
  const list = s.runTool('lead', { action: 'list' });
  const [l1, l2] = list.split('\n');
  assert.match(l1, /^1\. Write the release notes \(fu-[0-9a-f]{8}\) suits scribe$/);
  assert.match(l2, /^2\. Check the backups \(fu-[0-9a-f]{8}\)$/);
  const id = /\((fu-[0-9a-f]{8})\)/.exec(l1)[1];
  clock.t += 1000;
  assert.match(s.runTool('lead', { action: 'close', id, note: 'handed to scribe' }), new RegExp(`^Closed ${id}\\. 1 open item left\\.$`));
  assert.doesNotMatch(s.runTool('lead', { action: 'list' }), /release notes/);
  assert.match(s.runTool('lead', { action: 'list', include_done: 'true' }), /release notes.*\[closed: handed to scribe\]/);
  assert.match(s.runTool('lead', { action: 'close', id }), /already closed/);
  assert.match(s.runTool('lead', { action: 'close', id: 'fu-00000000' }), /no item "fu-00000000"/);
  assert.match(s.runTool('lead', { action: 'frob' }), /action add, list or close/);
  assert.match(s.runTool('other', { action: 'list' }), /^No open follow-ups\.$/, 'each lead has its own list');
  const d = onDisk(file);
  assert.equal(d.version, 1);
  assert.deepEqual(Object.keys(d.lists), ['lead', 'lead'].slice(0, 1));
  const items = d.lists.lead.items;
  assert.equal(items.length, 2);
  assert.deepEqual(Object.keys(items[0]).sort(), ['agent', 'closedAt', 'createdAt', 'id', 'note', 'text']);
  assert.deepEqual(d.lists.lead.nudged, []);
  assert.deepEqual(d.lists.lead.days, {});
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('store: the caps: 500 characters, 50 open items (closing frees a place), an empty text', () => {
  const { s } = store();
  assert.match(s.runTool('lead', { action: 'add', text: 'x'.repeat(501) }), /too long \(at most 500 characters\)/);
  assert.match(s.runTool('lead', { action: 'add', text: 'x'.repeat(500) }), /^Added fu-/);
  assert.match(s.runTool('lead', { action: 'add', text: '   ' }), /Say what the follow-up is/);
  for (let i = 1; i < 50; i++) assert.match(s.runTool('lead', { action: 'add', text: `item ${i}` }), /^Added fu-/);
  assert.equal(s.open('lead').length, 50);
  assert.match(s.runTool('lead', { action: 'add', text: 'one too many' }), /already has 50 open items/);
  assert.match(s.runTool('other', { action: 'add', text: 'another lead is not limited' }), /^Added fu-/);
  const first = s.open('lead')[0].id;
  s.runTool('lead', { action: 'close', id: first });
  assert.match(s.runTool('lead', { action: 'add', text: 'now it fits' }), /^Added fu-/);
});

test('store: closed items are pruned after 30 days; open ones are never pruned', () => {
  const { s, file, clock } = store();
  s.runTool('lead', { action: 'add', text: 'old and done' });
  s.runTool('lead', { action: 'add', text: 'old and open' });
  const done = s.open('lead')[0].id;
  s.runTool('lead', { action: 'close', id: done });
  clock.t += 29 * 86400000;
  s.runTool('lead', { action: 'add', text: 'a new one' });
  assert.equal(onDisk(file).lists.lead.items.length, 3, 'still there at 29 days');
  clock.t += 2 * 86400000;
  s.runTool('lead', { action: 'add', text: 'another new one' });
  const texts = onDisk(file).lists.lead.items.map((i) => i.text);
  assert.deepEqual(texts, ['old and open', 'a new one', 'another new one']);
});

test('store: a file that cannot be read is never overwritten (every write refused, the words say so)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'followups.json');
  fs.writeFileSync(file, '{ not json', { mode: 0o600 });
  const s = fu.createFollowUps({ file, now: () => T0 });
  assert.ok(s.loadError);
  assert.match(s.runTool('lead', { action: 'add', text: 'x' }), /can't be read, so nothing was added/);
  assert.match(s.runTool('lead', { action: 'close', id: 'fu-00000000' }), /can't be read, so nothing was closed/);
  assert.equal(s.markNudged('lead', 'ho-00000001'), false);
  assert.equal(s.countDay('lead', '2026-11-20'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json', 'the file is exactly as it was');
  assert.equal(s.runTool('lead', { action: 'list' }), 'No open follow-ups.');
  // a file that is valid JSON but not ours is the same
  fs.writeFileSync(file, '[1,2]');
  const s2 = fu.createFollowUps({ file, now: () => T0 });
  assert.ok(s2.loadError);
  assert.match(s2.runTool('lead', { action: 'add', text: 'x' }), /can't be read/);
  assert.equal(fs.readFileSync(file, 'utf8'), '[1,2]');
});

test('store: nudged keeps the last 200 hand-off ids; days are counted per lead and day', () => {
  const { s, file } = store();
  for (let i = 0; i < 205; i++) assert.equal(s.markNudged('lead', `ho-${String(i).padStart(8, '0')}`), true);
  assert.equal(s.wasNudged('lead', 'ho-00000204'), true);
  assert.equal(s.wasNudged('lead', 'ho-00000004'), false, 'the oldest fell off');
  assert.equal(onDisk(file).lists.lead.nudged.length, 200);
  assert.equal(s.wasNudged('other', 'ho-00000204'), false);
  assert.equal(s.countOn('lead', '2026-11-20'), 0);
  s.countDay('lead', '2026-11-20'); s.countDay('lead', '2026-11-20'); s.countDay('lead', '2026-11-21');
  assert.equal(s.countOn('lead', '2026-11-20'), 2);
  assert.equal(s.countOn('lead', '2026-11-21'), 1);
  assert.equal(s.countOn('other', '2026-11-20'), 0);
  // what was written is read back by a new store on the same file
  const again = fu.createFollowUps({ file, now: () => T0 });
  assert.equal(again.countOn('lead', '2026-11-20'), 2);
  assert.equal(again.wasNudged('lead', 'ho-00000204'), true);
});

test('dailyCap and cleanDailyCap: default 5, integer 0..50, 0 = no reminders', () => {
  assert.equal(fu.dailyCap((k, d) => d), 5);
  assert.equal(fu.dailyCap(() => { throw new Error('no settings'); }), 5);
  assert.equal(fu.dailyCap(() => 3), 3);
  assert.equal(fu.dailyCap(() => 0), 0);
  assert.equal(fu.dailyCap(() => 400), 50);
  assert.equal(fu.dailyCap(() => 'abc'), 5);
  assert.equal(fu.cleanDailyCap('12'), 12);
  assert.equal(fu.cleanDailyCap(-1), 0);
  assert.equal(fu.cleanDailyCap(null), 5);
  const cleaned = L('settings-apply').cleanSettingsPatch({ followUpDailyCap: '7.4' }, { ownSession: false });
  assert.equal(cleaned.patch.followUpDailyCap, 7);
});

test('nudgePrompt: the exact words, at most 5 numbered items, "an agent" when none is known', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: `fu-0000000${i}`, text: `Task ${i + 1}` }));
  assert.equal(fu.nudgePrompt({ count: 7, free: 'zz_worker', items }), [
    '[Follow-up list: started by the hub, not typed by the owner] Your follow-up list has 7 item(s) and zz_worker is free; hand out the next one.',
    'Open items:',
    '1. Task 1 (fu-00000000)', '2. Task 2 (fu-00000001)', '3. Task 3 (fu-00000002)', '4. Task 4 (fu-00000003)', '5. Task 5 (fu-00000004)',
    'Give the next item to zz_worker or to the agent that fits it best with hand_off, then close it with followups (action close). If nothing on the list should go now, say so in one line and hand nothing off.',
  ].join('\n'));
  const one = fu.nudgePrompt({ count: 1, free: '', items: items.slice(0, 1) });
  assert.match(one.split('\n')[0], /has 1 item\(s\) and an agent is free; hand out the next one\.$/);
  assert.match(one.split('\n').pop(), /^Give the next item to an agent or to the agent that fits it best with hand_off/);
});

test('the tool specs: one tool "followups" with matching JSON-schema and zod shapes', () => {
  assert.deepEqual(fu.TOOL_SPECS.map((t) => t.name), ['followups']);
  const spec = fu.TOOL_SPECS[0];
  const js = fu.jsonSchema(spec);
  assert.deepEqual(js.required, ['action']);
  assert.deepEqual(Object.keys(js.properties), ['action', 'text', 'agent', 'id', 'note', 'include_done']);
  const calls = [];
  const z = { string: () => ({ describe() { return this; }, optional() { calls.push('opt'); return this; } }) };
  assert.deepEqual(Object.keys(fu.zodShape(spec, z)), ['action', 'text', 'agent', 'id', 'note', 'include_done']);
  assert.equal(calls.length, 5);
});

// ── the tool gate ───────────────────────────────────────────────────────────────────────────────────
const fakeRes = () => ({ write() { return true; }, on() {}, writableEnded: false, destroyed: false });
const toolNames = (agent, depth = 0) => X && sdkChat.__forOwner.getWorkspaceTools(agent, fakeRes(), depth).map((t) => t.name);

test('tool gate: an admin-side lead, change on, depth 0 only; never another agent, a member\'s lead or a temporary worker', () => {
  flag = true;
  assert.equal(X.followUpsOffered('zz_lead', 0), true);
  assert.equal(X.followUpsOffered('zz_lead', 1), false, 'a consultation or hand-off turn');
  assert.equal(X.followUpsOffered('zz_studio', 0), false, 'not a lead');
  assert.equal(X.followUpsOffered('zz_worker', 0), false);
  assert.equal(X.followUpsOffered('zz_memberlead', 0), false, 'a lead owned by a member is not the install\'s lead');
  assert.equal(X.followUpsOffered('tw-zz_lead-1-ab12', 0), false, 'a temporary worker (not an agent of its own)');
  assert.equal(X.followUpsOffered('nobody', 0), false);
  flag = false;
  assert.equal(X.followUpsOffered('zz_lead', 0), false, 'change off');
  flag = true;
  // the real tool list (gateway and Codex path) follows the same gate
  assert.ok(toolNames('zz_lead', 0).includes('followups'));
  assert.ok(!toolNames('zz_lead', 1).includes('followups'));
  assert.ok(!toolNames('zz_studio', 0).includes('followups'));
  flag = false;
  assert.ok(!toolNames('zz_lead', 0).includes('followups'), 'off: nothing new in the tool list');
  flag = true;
  // both registrations sit next to team_usage, behind the same gate
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.equal((src.match(/\.\.\.\(followUpsOffered\(agentName, consultationDepth\) \? followUpsLib\.TOOL_SPECS\.map\(/g) || []).length, 2, 'gateway/Codex list and SDK server');
});

test('tool gate: the handler checks again when it is called', () => {
  flag = true;
  const lead = 'zz_lead';
  assert.match(X.handleFollowUps(lead, { action: 'add', text: 'from the real handler' }, 0), /^Added fu-/);
  assert.match(X.handleFollowUps(lead, { action: 'list' }, 0), /from the real handler/);
  assert.match(X.handleFollowUps(lead, { action: 'list' }, 1), /not available to you here/);
  assert.match(X.handleFollowUps('zz_studio', { action: 'list' }, 0), /not available to you here/);
  flag = false;
  assert.match(X.handleFollowUps(lead, { action: 'list' }, 0), /not available to you here/, 'the tool list was built with the change on, then it was switched off');
  flag = true;
  // and the list lives in the hub's own data folder, mode 0600
  const file = path.join(ISO.data, 'followups.json');
  assert.ok(fs.existsSync(file));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const it of X.followUpStore().open(lead)) X.followUpStore().close(lead, it.id);
});

// ── hand-offs.js: onEnded ───────────────────────────────────────────────────────────────────────────
function hoSetup(over = {}) {
  const dataDir = tmpDir();
  const files = tmpDir();
  const env = { t: T0, dataDir, files, turns: [], delivered: [], ended: [], missing: new Set(), deliverFails: 0, active: new Set() };
  env.opts = {
    dataDir, log: () => {}, retryMs: 15000, pollMs: 1000000, now: () => env.t,
    startTurn: async (agent, message, extra) => { const turn = { agent, message, origin: extra.origin }; turn.done = new Promise((res) => { turn.finish = res; }); env.turns.push(turn); return { done: turn.done }; },
    deliver: async (agent, message, meta) => { if (env.deliverFails > 0) { env.deliverFails--; throw new Error('busy'); } env.delivered.push({ agent, message, meta }); },
    isAgentActive: (n) => env.active.has(n),
    agentExists: async (n) => !env.missing.has(n),
    filesFolderFor: (a) => path.join(files, a),
    onEnded: (r) => { env.ended.push({ id: r.id, state: r.state, report: r.report && r.report.state }); },
    ...over,
  };
  env.h = new HandOffs(env.opts);
  return env;
}
const mkHo = (env, extra = {}) => env.h.create({ caller: 'sam', target: 'lead', topic: 'Big Job', brief: 'Do the thing', ...extra });

test('onEnded: called once, after the report was delivered and saved (never before, never twice)', async () => {
  const seen = [];
  const env = hoSetup({ onEnded: (r) => { seen.push({ id: r.id, reportState: r.report.state, onDisk: JSON.parse(fs.readFileSync(path.join(env.dataDir, 'hand-offs.json'), 'utf8')).items.find((i) => i.id === r.id) }); } });
  const v = await mkHo(env);
  await env.h.tick();
  env.deliverFails = 1;
  env.h.turnEnded(v.id, 'all done');
  await env.h.tick();
  assert.equal(seen.length, 0, 'a report that did not go is not an end yet');
  env.t += 16000;
  await env.h.tick();
  assert.equal(env.delivered.length, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].reportState, 'delivered');
  assert.equal(seen[0].onDisk.report.state, 'delivered', 'delivered is on disk when it is called');
  assert.equal(seen[0].onDisk.endNotified, true, 'endNotified is on disk before the call');
  await env.h.tick(); env.t += 100000; await env.h.tick();
  assert.equal(seen.length, 1, 'still once');
});

test('onEnded: a cancel calls it (after its save); a dropped report does not; a throwing hook never breaks the hand-off', async () => {
  const env = hoSetup();
  const a = await mkHo(env);
  await env.h.tick();
  env.h.cancel({ caller: 'sam', id: a.id });
  assert.deepEqual(env.ended, [{ id: a.id, state: 'cancelled', report: null }]);
  assert.equal(env.h.get(a.id).endNotified, true);
  assert.throws(() => env.h.cancel({ caller: 'sam', id: a.id }), /has ended/);
  assert.equal(env.ended.length, 1);
  // dropped: the caller is gone
  const b = await mkHo(env, { topic: 'Other job' });
  await env.h.tick();
  env.missing.add('sam');
  env.h.turnEnded(b.id, 'ok');
  await env.h.tick();
  assert.equal(env.h.get(b.id).report.state, 'dropped');
  assert.equal(env.ended.length, 1, 'not called for the dropped branch');
  assert.notEqual(env.h.get(b.id).endNotified, true);
  // a hook that throws (and one that rejects)
  for (const hook of [() => { throw new Error('hook broke'); }, async () => { throw new Error('hook rejected'); }]) {
    const e2 = hoSetup({ onEnded: hook });
    const v = await mkHo(e2);
    await e2.h.tick();
    e2.h.turnEnded(v.id, 'ok');
    await e2.h.tick();
    await flush();
    assert.equal(e2.h.get(v.id).report.state, 'delivered');
    assert.equal(e2.h.get(v.id).endNotified, true);
  }
});

test('onEnded: endNotified survives a restart (a new HandOffs on the same file does not call it again); a failed save of the end is never a second call', async () => {
  const env = hoSetup();
  const v = await mkHo(env);
  await env.h.tick();
  env.h.turnEnded(v.id, 'ok');
  await env.h.tick();
  assert.equal(env.ended.length, 1);
  const again = hoSetup({ dataDir: env.dataDir, files: env.files, filesFolderFor: env.opts.filesFolderFor });
  again.h.start();
  await again.h.tick();
  again.h.stop();
  assert.equal(again.ended.length, 0, 'the restarted runner did not call it');
  assert.equal(again.delivered.length, 0, 'and did not deliver again');
  assert.equal(again.h.get(v.id).endNotified, true);
  // a cancel is the same
  const c = await mkHo(env, { topic: 'second' });
  env.h.cancel({ caller: 'sam', id: c.id });
  const third = hoSetup({ dataDir: env.dataDir, files: env.files, filesFolderFor: env.opts.filesFolderFor });
  third.h.start(); await third.h.tick(); third.h.stop();
  assert.equal(third.ended.length, 0);
});

test('hand-off records: reportToOwner and ownerPersonKey are kept on the saved record, never in view(); a restart keeps them and the report meta carries the flag', async () => {
  const env = hoSetup();
  const v = await mkHo(env, { reportToOwner: true, ownerPersonKey: 'u-admin' });
  assert.equal('reportToOwner' in v || 'ownerPersonKey' in v, false, 'not in the view');
  assert.equal(JSON.stringify(v).includes('u-admin'), false);
  const rec = env.h.get(v.id);
  assert.equal(rec.reportToOwner, true);
  assert.equal(rec.ownerPersonKey, 'u-admin');
  assert.equal(onDisk(path.join(env.dataDir, 'hand-offs.json')).items[0].reportToOwner, true);
  // a hand-off made without the flag has neither field
  const plain = await mkHo(env, { topic: 'plain' });
  assert.equal('reportToOwner' in env.h.get(plain.id), false);
  assert.equal('ownerPersonKey' in env.h.get(plain.id), false);
  // restart: the running one comes back interrupted, and its report still carries the flag
  await env.h.tick();
  const after = hoSetup({ dataDir: env.dataDir, files: env.files, filesFolderFor: env.opts.filesFolderFor, autoResume: () => false });
  assert.equal(after.h.get(v.id).reportToOwner, true, 'on the record after a restart');
  after.h.start();
  await after.h.tick();
  after.h.stop();
  const first = after.delivered.find((d) => d.meta.handOffId === v.id);
  assert.ok(first, 'the interrupted report was delivered');
  assert.equal(first.meta.reportToOwner, true);
  assert.equal(first.meta.ownerPersonKey, 'u-admin');
  const second = after.delivered.find((d) => d.meta.handOffId === plain.id);
  assert.ok(second);
  assert.equal('reportToOwner' in second.meta, false, 'no flag, no field: the meta is as it was');
});

// ── the hand_off tool: report_to_owner ──────────────────────────────────────────────────────────────
test('hand_off report_to_owner: honoured only when the hub says so; the one-line note otherwise; absent = as before', async () => {
  const created = [];
  const runner = { create: async (o) => { created.push(o); return { id: 'ho-0000abcd', folder: '/f/x', state: 'queued' }; } };
  const call = (args, ownerReport) => handOffTools.runTool('hand_off', { agent: 'scout', topic: 't', brief: 'b', ...args }, 'zz_lead', { runner, mayTarget: async () => true, isVirtual: () => false, member: false, ...(ownerReport ? { ownerReport } : {}) });
  const spec = handOffTools.TOOL_SPECS.find((t) => t.name === 'hand_off');
  assert.ok(spec.params.report_to_owner.optional, 'optional, a string flag like include_done');
  assert.deepEqual(handOffTools.jsonSchema(spec).required, ['agent', 'topic', 'brief']);
  let out = await call({ report_to_owner: 'true' }, () => ({ ok: true, personKey: 'u-admin' }));
  assert.equal(created.at(-1).reportToOwner, true);
  assert.equal(created.at(-1).ownerPersonKey, 'u-admin');
  assert.match(out, /show open in their chat/);
  out = await call({ report_to_owner: 'true' }, () => ({ ok: false, why: 'Not a turn the person typed' }));
  assert.equal('reportToOwner' in created.at(-1), false);
  assert.match(out, /\nNot a turn the person typed, so no owner notice will be sent\.$/);
  out = await call({ report_to_owner: 'TRUE' });
  assert.equal('reportToOwner' in created.at(-1), false, 'no hub answer: not honoured');
  assert.match(out, /so no owner notice will be sent\.$/);
  out = await call({ report_to_owner: 'false' }, () => ({ ok: true, personKey: 'u' }));
  assert.equal('reportToOwner' in created.at(-1), false);
  assert.doesNotMatch(out, /owner notice|show open/);
  out = await call({}, () => ({ ok: true, personKey: 'u' }));
  assert.equal('reportToOwner' in created.at(-1), false, 'not asked: not set');
  assert.doesNotMatch(out, /owner notice|show open/);
  out = await call({ report_to_owner: 'true' }, () => { throw new Error('boom'); });
  assert.equal('reportToOwner' in created.at(-1), false, 'a failing check never honours');
});

// A turn of an agent as the hub registers it: the origin, the person behind it, then ownerReportFor is asked from inside it.
async function inTurn(agent, body, ctx, probe) {
  let seen;
  setTestStreamer(async ({ res }) => { res.writeHead(200, {}); seen = await probe(); res.write('data: [DONE]\n\n'); res.end(); });
  const sink = { writableEnded: false, destroyed: false, writeHead() {}, write() {}, end() { this.writableEnded = true; }, on() {}, once() {}, setHeader() {}, flushHeaders() {} };
  await sdkChat.handleChatStream({ agent, message: 'go', ...body }, sink, ctx);
  setTestStreamer(null);
  return seen;
}

test('report_to_owner at call time: a turn the owner typed and a member\'s own typed turn are honoured; scheduled, hub-started, hand-off, consultation and Tiger Team turns are not; off = never', async () => {
  flag = true;
  const ask = (agent) => () => X.ownerReportFor(agent, 0);
  // the owner's own typed message (server.js sets owner_turn from a signed-in admin's session)
  let r = await inTurn('zz_lead', { owner_turn: true }, { userId: 'u-admin', admin: true, accounts: true, person: true }, ask('zz_lead'));
  assert.deepEqual(r, { ok: true, personKey: 'u-admin' });
  // no accounts on this install: the person is 'owner'
  r = await inTurn('zz_lead', { owner_turn: true }, { accounts: false, admin: true, person: true }, ask('zz_lead'));
  assert.deepEqual(r, { ok: true, personKey: 'owner' });
  // a member typing to their own agent (server.js sets member_turn from a signed-in member's browser session)
  r = await inTurn('zz_studio', { member_turn: true }, { userId: 'u-member', admin: false, accounts: true, person: true }, ask('zz_studio'));
  assert.deepEqual(r, { ok: true, personKey: 'u-member' });
  // a person key alone is not proof: an API token's turn has a user id and no owner_turn / member_turn
  r = await inTurn('zz_studio', {}, { userId: 'u-member', admin: false, accounts: true }, ask('zz_studio'));
  assert.equal(r.ok, false, 'a member token: no member_turn');
  r = await inTurn('zz_lead', {}, { userId: 'u-admin', admin: true, accounts: true }, ask('zz_lead'));
  assert.equal(r.ok, false, 'an admin token: owner_turn false');
  r = await inTurn('zz_lead', { owner_turn: false }, { userId: 'u-admin', admin: true, accounts: true, person: true }, ask('zz_lead'));
  assert.equal(r.ok, false);
  // member_turn from the hub service identity, a comms bridge (origin kind comms), an admin account or no accounts is not honoured
  r = await inTurn('zz_studio', { member_turn: true }, { userId: 'u-member', service: true, accounts: true }, ask('zz_studio'));
  assert.equal(r.ok, false, 'the hub service identity');
  r = await inTurn('zz_studio', { member_turn: true, origin: { kind: 'comms', from: 'telegram' } }, { userId: 'u-member', accounts: true }, ask('zz_studio'));
  assert.equal(r.ok, false, 'a comms bridge');
  r = await inTurn('zz_studio', { member_turn: true }, { userId: 'u-member', accounts: false }, ask('zz_studio'));
  assert.equal(r.ok, false, 'no accounts: only owner_turn counts');
  r = await inTurn('zz_studio', { member_turn: true }, { userId: 'u-admin', admin: true, accounts: true }, ask('zz_studio'));
  assert.equal(r.ok, false, 'an admin is the owner_turn case, not a member');
  // the signal ends with the turn
  assert.equal(X.ownerReportFor('zz_studio', 0).ok, false);
  // not typed by a person
  const refused = async (body, ctx, agent = 'zz_lead') => { const x = await inTurn(agent, body, ctx, ask(agent)); assert.equal(x.ok, false, JSON.stringify(body)); assert.match(x.why, /^Not a turn the person typed$/); };
  await refused({ origin: { kind: 'schedule', by: 'hub', taskId: 't1' } });
  await refused({ origin: { kind: 'task', from: 'hub', label: 'Follow-up list' } });
  await refused({ origin: { kind: 'hand_off', from: 'zz_studio', handOff: 'ho-0000abcd' }, consultation_depth: 1 });
  await refused({ origin: { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-0000abcd' } });
  await refused({ origin: { kind: 'job_notice', jobId: 'j1' } });
  await refused({ consulted_by: 'zz_studio', consultation_depth: 1 });
  await refused({ origin: { kind: 'consultation', from: 'zz_studio' } });
  // Tiger Team is switched off by default (a chat body's tiger_team is then ignored); the engine, when on, must still refuse its turns
  L('tiger-team-offered')._setOfferedForTests(true);
  try { await refused({ tiger_team: true, owner_turn: true }, { userId: 'u-admin', admin: true }); } finally { L('tiger-team-offered')._setOfferedForTests(false); }
  await refused({}, undefined);   // no identity at all (an API token, a program)
  // outside any turn
  assert.deepEqual(X.ownerReportFor('zz_lead', 0), { ok: false, why: 'Not a turn the person typed' });
  // depth > 0 is never honoured, even inside a typed turn
  r = await inTurn('zz_lead', { owner_turn: true }, { userId: 'u-admin', admin: true, person: true }, () => X.ownerReportFor('zz_lead', 1));
  assert.equal(r.ok, false);
  // the change off: refused, with its own words
  flag = false;
  r = await inTurn('zz_lead', { owner_turn: true }, { userId: 'u-admin', admin: true, person: true }, ask('zz_lead'));
  assert.deepEqual(r, { ok: false, why: 'Owner notices are not switched on' });
  flag = true;
});

// ── a report or notice the person asked for is marked for them ───────────────────────────────────────
function recordForOwnerEvents() {
  const events = [];
  const off = hubEvents.events.onPublish((ev) => { if (ev && ev.type === 'for_owner') events.push(ev); });
  return { events, stop: () => { try { if (typeof off === 'function') off(); } catch {} } };
}
async function wake(agent, meta, message = '[Hand-off finished] "Quarterly report" (id ho-00001111): agent "zz_worker" finished after 1 turn.') {
  const seen = {};
  setTestStreamer(async ({ agent: a, res }) => {
    res.writeHead(200, {});
    const t = turnRegistry.get(a);
    seen.origin = t && t.origin; seen.turnId = t && t.turnId; seen.mark = forOwnerMarks.get(a) || null;
    res.write('data: [DONE]\n\n'); res.end();
  });
  try { await X.wakeAgent(agent, message, null, meta); await flush(); } finally { setTestStreamer(null); }
  return seen;
}
// a hand-off record the runner knows (the topic names the reason)
const runner = X.getHandOffRunner();
runner.items.set('ho-00001111', { id: 'ho-00001111', caller: 'zz_lead', target: 'zz_worker', topic: 'Quarterly report', state: 'done', turns: 1, notes: [], report: { kind: 'finished', state: 'delivering' } });

for (const [state, reportKind, words] of [
  ['done', 'finished', 'Task finished'],
  ['failed', 'failed', 'Task failed'],
  ['failed', 'ended', 'Task failed'],
  ['interrupted', 'interrupted', 'Task was interrupted'],
  ['cancelled', 'finished', 'Task stopped'],
  ['someday', 'finished', 'Task ended'],
]) {
  test(`the person's notice names how the hand-off really ended: ${state} (${reportKind})`, async () => {
    flag = true;
    const id = 'ho-0000e0d5';
    const put = (topic) => runner.items.set(id, { id, caller: 'zz_lead', target: 'zz_worker', topic, state, turns: 1, notes: [], report: { kind: reportKind, state: 'delivering' } });
    const meta = { kind: 'hand_off_report', from: 'zz_worker', handOffReport: id, label: `Hand-off ${reportKind}: Monthly figures`, reportToOwner: true, ownerPersonKey: 'u-admin' };
    const rec = recordForOwnerEvents();
    try {
      put('Monthly figures');
      const seen = await wake('zz_lead', meta);
      assert.equal(seen.mark.reason, `${words}: Monthly figures`);
      assert.equal(rec.events.find((e) => e.turnId === seen.turnId).reason, `${words}: Monthly figures`, 'the phone notice says the same');
      put('x'.repeat(400));
      const long = await wake('zz_lead', meta);
      assert.equal(long.mark.reason.length, 200, 'cut at 200 characters');
      assert.ok(long.mark.reason.startsWith(`${words}: x`));
    } finally { rec.stop(); runner.items.delete(id); }
  });
}

test('the person\'s notice for a report whose record is gone does not claim it finished', async () => {
  flag = true;
  const seen = await wake('zz_lead', { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-0000e0d6', label: 'Hand-off failed: Monthly figures', reportToOwner: true, ownerPersonKey: 'u-admin' });
  assert.equal(seen.mark.reason, 'Task ended');
});

test('a report the person asked for: origin.forOwner is "requested", the turn is marked as for_owner with requested: true would (marks, transcript row, hub event)', async () => {
  flag = true;
  const rec = recordForOwnerEvents();
  const seen = await wake('zz_lead', { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-00001111', label: 'Hand-off finished: Quarterly report', reportToOwner: true, ownerPersonKey: 'u-admin' });
  rec.stop();
  assert.equal('forOwner' in seen.origin, false, 'the decision is private to the process: nothing in the origin');
  assert.equal('forOwnerWhy' in seen.origin, false);
  assert.equal(seen.origin.kind, 'hand_off_report');
  assert.ok(seen.mark, 'forOwnerMarks has the turn');
  assert.equal(seen.mark.turnId, seen.turnId);
  assert.equal(seen.mark.reason, 'Task finished: Quarterly report');
  const ev = rec.events.find((e) => e.turnId === seen.turnId);
  assert.ok(ev, 'the for_owner hub event was published');
  assert.equal(ev.requested, true);
  assert.equal(ev.onlyPerson, 'u-admin', 'the notice is for the person who asked');
  assert.equal(ev.agent, 'zz_lead');
  assert.equal(ev.reason, 'Task finished: Quarterly report');
  assert.equal(ev.asks, undefined);
  // the transcript archive holds the mark row, one per turn
  const tr = L('transcript');
  const marked = tr.forOwnerTurns ? tr.forOwnerTurns('zz_lead', [seen.turnId]) : null;
  if (marked) assert.ok(marked.has(seen.turnId), 'the transcript system row (tool for_owner)');
  // a later for_owner call in the same turn is harmless: the same turn id, the same single row, one push (the push dedupes by turn id)
  const { handleForOwner } = sdkChat.__forOwner;
  let again;
  setTestStreamer(async ({ agent: a, res }) => {
    res.writeHead(200, {});
    again = handleForOwner(a, { reason: 'Quarterly report done', requested: true }, null, true);
    again2 = forOwnerMarks.get(a);
    res.write('data: [DONE]\n\n'); res.end();
  });
  let again2;
  const rec2 = recordForOwnerEvents();
  await X.wakeAgent('zz_lead', 'x', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-00001111', reportToOwner: true });
  await flush(); setTestStreamer(null); rec2.stop();
  assert.match(again, /^Marked/);
  const turnIds = new Set(rec2.events.map((e) => e.turnId));
  assert.equal(turnIds.size, 1, 'both marks name the one turn, so the push (keyed by turn id) goes once');
  assert.equal(rec2.events.length, 2);
  assert.equal(again2.turnId, [...turnIds][0]);
  // and the push itself: the events of that one turn (the hub's mark, then the agent's own call) make one notice, kind "requested"
  const sent = [];
  const { createPush } = L('push');
  const push = createPush({
    dir: tmpDir(), now: () => 1_000_000, log: () => {},
    ownerOf: () => null, displayName: (a) => a,
    webpush: { generateVAPIDKeys: () => ({ publicKey: 'PUBKEY', privateKey: 'PRIVKEY' }) },
    sender: async (sub, body) => { sent.push(JSON.parse(body)); },
  });
  push.subscribe({ endpoint: 'https://push.example.test/send/1', keys: { p256dh: 'BPkey1', auth: 'auth1' } }, null, { id: 'u_admin', role: 'admin' });
  for (const e of rec2.events) push.onEvent(e);
  await flush();
  assert.equal(sent.length, 1, 'one notice for the turn');
  assert.match(sent[0].title, /something you asked to hear about/, 'the "requested" kind: the person\'s "Requests you made" setting decides it');
  assert.equal(sent[0].tag, 'requested-zz_lead');
});

test('an install without accounts: a legacy-password device follows the settings stored under "*" (off = no notice, on = delivered)', async () => {
  const { createPush } = L('push');
  const { createNotifyPrefs } = L('notify-prefs');
  const run = async (mode) => {
    const dir = tmpDir();
    const prefs = createNotifyPrefs({ file: path.join(dir, 'prefs.json') });
    prefs.setDefault('*', { requested: mode });   // where the settings route keeps an accountless person's choices
    const sent = [];
    const push = createPush({
      dir: path.join(dir, 'push'), now: () => 1_000_000, log: () => {}, prefs, hasAccounts: () => false,
      ownerOf: () => null, displayName: (a) => a, questionDelayMs: () => 0,
      webpush: { generateVAPIDKeys: () => ({ publicKey: 'PUBKEY', privateKey: 'PRIVKEY' }) },
      sender: async (sub, body) => { sent.push(JSON.parse(body)); },
    });
    push.subscribe({ endpoint: 'https://push.example.test/send/legacy', keys: { p256dh: 'BPkeyL', auth: 'authL' } }, null, { id: 'legacy', role: 'admin' });
    push.onEvent({ type: 'for_owner', agent: 'zz_lead', turnId: `t-${mode}`, requested: true, reason: 'Something you asked for', onlyPerson: 'owner' });
    await flush();
    return sent;
  };
  assert.equal((await run('off')).length, 0, 'requested notifications off under "*": nothing delivered');
  assert.equal((await run('on')).length, 1, 'on under "*": delivered');
});

test('a job notice the person asked for is marked the same way: "Job finished: <name>"', async () => {
  flag = true;
  const rec = recordForOwnerEvents();
  const seen = await wake('zz_lead', { kind: 'job_notice', jobId: 'j-1', jobName: 'nightly build', reportToOwner: true, ownerPersonKey: 'u-admin' }, '[Job finished] Job "nightly build"');
  rec.stop();
  assert.equal('forOwner' in seen.origin, false);
  assert.equal(seen.mark.turnId, seen.turnId);
  assert.equal(seen.mark.reason, 'Job finished: nightly build');
  const ev = rec.events.find((e) => e.turnId === seen.turnId);
  assert.ok(ev && ev.requested === true && ev.reason === 'Job finished: nightly build' && ev.onlyPerson === 'u-admin');
  // the job report to a master agent is marked too (that turn carries the result to the person)
  const rep = await wake('zz_lead', { kind: 'job_report', jobId: 'j-1', jobName: 'nightly build', from: 'zz_worker', reportToOwner: true }, '[Job report]');
  assert.equal(rep.mark.reason, 'Job finished: nightly build');
  assert.equal(rep.mark.turnId, rep.turnId);
});

test('off, or no flag: no forOwner on the origin and no mark (exactly today\'s behaviour)', async () => {
  const meta = { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-00001111', label: 'Hand-off finished: Quarterly report' };
  flag = true;
  let rec = recordForOwnerEvents();
  let seen = await wake('zz_lead', meta);
  rec.stop();
  assert.equal('forOwner' in seen.origin, false, 'flag absent');
  assert.ok(!seen.mark || seen.mark.turnId !== seen.turnId, 'no mark for this turn');
  assert.equal(rec.events.filter((e) => e.turnId === seen.turnId).length, 0);
  flag = false;
  rec = recordForOwnerEvents();
  seen = await wake('zz_lead', { ...meta, reportToOwner: true });
  rec.stop();
  assert.equal('forOwner' in seen.origin, false, 'change off: the flag on the record is ignored');
  assert.ok(!seen.mark || seen.mark.turnId !== seen.turnId, 'no mark for this turn');
  assert.equal(rec.events.filter((e) => e.turnId === seen.turnId).length, 0);
  flag = true;
  // an origin.forOwner a request body carries is dropped before it gets anywhere (origin is a hub-only field; the hub service
  // identity keeps its origin, so server.js removes the two fields from it)
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /const HUB_ONLY_CHAT_FIELDS = \[[^\]]*'origin'/);
  assert.match(server, /delete body\.origin\.forOwner; delete body\.origin\.forOwnerWhy;[^\n]*\n\s+if \(!body \|\| typeof body !== 'object' \|\| req\.hubService\) return body;/);
});

test('no notice from a request body: a chat request whose origin carries forOwner "requested" (as the hub service identity would send it) is NOT marked', async () => {
  flag = true;
  const rec = recordForOwnerEvents();
  let seen = null;
  setTestStreamer(async ({ agent: a, res }) => {
    res.writeHead(200, {});
    const t = turnRegistry.get(a);
    seen = { turnId: t && t.turnId, origin: t && t.origin, mark: forOwnerMarks.get(a) || null };
    res.write('data: [DONE]\n\n'); res.end();
  });
  const sink = { writableEnded: false, destroyed: false, writeHead() {}, write() {}, end() { this.writableEnded = true; }, on() {}, once() {}, setHeader() {}, flushHeaders() {} };
  try {
    await sdkChat.handleChatStream({ agent: 'zz_lead', message: 'go', origin: { kind: 'task', from: 'hub', forOwner: 'requested', forOwnerWhy: 'Forged notice' } }, sink, { service: true, userId: null, accounts: true });
  } finally { setTestStreamer(null); rec.stop(); }
  assert.ok(seen, 'the turn ran');
  assert.equal('forOwner' in seen.origin, false, 'dropped from the origin at the top of handleChatStream');
  assert.equal('forOwnerWhy' in seen.origin, false);
  assert.ok(!seen.mark || seen.mark.turnId !== seen.turnId, 'not marked');
  assert.equal(rec.events.filter((e) => e.turnId === seen.turnId).length, 0, 'no for_owner event');
  // and a ctx the HTTP routes build never holds ownerReport: server.js does not mention it
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8'), /ownerReport/);
});

test('the report of a hand-off is wired in getHandOffRunner: the flag goes through deliver, onEnded is passed, the reply callback runs the reminder', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const factory = src.slice(src.indexOf('function getHandOffRunner() {'), src.indexOf("voiceCall.registerProducer('hand_off'"));
  assert.match(factory, /\.\.\.\(meta\.reportToOwner === true \? \{ reportToOwner: true, ownerPersonKey: meta\.ownerPersonKey \|\| null \} : \{\}\)/);
  assert.match(factory, /onEnded: \(r\) => \{ if \(r && r\.state === 'cancelled'\) followUpNudge\(r\); \}/);
});

// ── run_job: report_to_owner ────────────────────────────────────────────────────────────────────────
async function until(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; }

test('run_job report_to_owner: honoured from a typed turn (the job record and its notice carry it, status() hides it); refused with the one-line note otherwise; restart keeps it', async () => {
  const dataDir = tmpDir();
  const notes = [];
  const mkRunner = () => new jobsLib.JobRunner({
    dataDir, spawnMode: 'setsid', pollMs: 60, retryMs: 100, log: () => {},
    notify: async (agent, message, onReply, meta) => { notes.push({ agent, message, meta }); },
    isAgentActive: () => false, agentExists: async () => true, defaultCwd: async () => dataDir,
  });
  const runner1 = mkRunner();
  runner1.start();
  const spec = jobsLib.TOOL_SPECS.find((t) => t.name === 'run_job');
  assert.ok(spec.params.report_to_owner.optional);
  assert.deepEqual(jobsLib.jsonSchema(spec).required, ['name', 'command']);
  const go = async (args, ctx) => JSON.parse(await jobsLib.runTool(runner1, spec, 'zz_lead', { name: 'nightly build', command: 'echo hi', ...args }, ctx));
  try {
    const ok = await go({ report_to_owner: 'true' }, { ownerReport: () => ({ ok: true, personKey: 'u-admin' }) });
    assert.match(ok.ownerNotice, /show open in their chat/);
    assert.equal('reportToOwner' in ok, false, 'hidden from status');
    assert.equal(JSON.stringify(ok).includes('u-admin'), false);
    assert.equal(runner1.jobs.get(ok.id).reportToOwner, true);
    assert.equal(runner1.jobs.get(ok.id).ownerPersonKey, 'u-admin');
    assert.ok(await until(() => notes.some((n) => /Job "nightly build"/.test(n.message))), 'the notice came');
    const notice = notes.find((n) => /Job "nightly build"/.test(n.message));
    assert.equal(notice.meta.reportToOwner, true);
    assert.equal(notice.meta.ownerPersonKey, 'u-admin');
    assert.equal(notice.meta.jobName, 'nightly build');
    // refused: the hub says it was not a typed turn
    const no = await go({ report_to_owner: 'true' }, { ownerReport: () => ({ ok: false, why: 'Not a turn the person typed' }) });
    assert.equal(no.ownerNotice, 'Not a turn the person typed, so no owner notice will be sent.');
    assert.equal('reportToOwner' in runner1.jobs.get(no.id), false);
    // not asked: no field in the result, none on the record
    const plain = await go({}, { ownerReport: () => ({ ok: true, personKey: 'u-admin' }) });
    assert.equal('ownerNotice' in plain, false);
    assert.equal('reportToOwner' in runner1.jobs.get(plain.id), false);
    assert.ok(await until(() => ['finished'].includes(runner1.status(plain.id, 'zz_lead').status) && ['finished'].includes(runner1.status(no.id, 'zz_lead').status)));
    assert.ok(await until(() => notes.length >= 3));
    const noNotice = notes.find((n) => n.meta.jobId === no.id);
    assert.equal('reportToOwner' in noNotice.meta, false, 'the refused job\'s notice carries nothing');
    // a restart keeps the flag: it is on the saved record
    runner1.stop();
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'jobs', 'index.json'), 'utf8'));
    const rec = saved.jobs.find((j) => j.id === ok.id);
    assert.equal(rec.reportToOwner, true);
    assert.equal(rec.ownerPersonKey, 'u-admin');
    const runner2 = mkRunner();
    assert.equal(runner2.jobs.get(ok.id).reportToOwner, true);
    runner2.stop();
  } finally { runner1.stop(); }
});

test('run_job: the hub\'s own check is what decides when the tool context has none (the sdk-chat hook), and it is the turn\'s answer', async () => {
  flag = true;
  X.getJobRunner();   // registers the hook
  const spec = jobsLib.TOOL_SPECS.find((t) => t.name === 'run_job');
  const calls = [];
  const fake = { run: async (o) => { calls.push(o); return { id: 'j-1', status: 'running' }; } };
  const viaTool = async () => JSON.parse(await jobsLib.runTool(fake, spec, 'zz_lead', { name: 'n', command: 'true', report_to_owner: 'true' }, {}));
  const typed = await inTurn('zz_lead', { owner_turn: true }, { userId: 'u-admin', admin: true, person: true }, viaTool);
  assert.equal(calls.at(-1).reportToOwner, true);
  assert.equal(calls.at(-1).ownerPersonKey, 'u-admin');
  assert.match(typed.ownerNotice, /show open/);
  const sched = await inTurn('zz_lead', { origin: { kind: 'schedule', by: 'hub', taskId: 't1' } }, undefined, viaTool);
  assert.equal('reportToOwner' in calls.at(-1), false);
  assert.equal(sched.ownerNotice, 'Not a turn the person typed, so no owner notice will be sent.');
});

// ── the reminder when a hand-off ends ────────────────────────────────────────────────────────────────
const tzMod = L('timezone');
const today = (lead) => tzMod.localDate(tzMod.zoneForAgent(lead));
let leadSeq = 0;
let rigSeq = 0;
// A lead of its own per test (the agents list holds zz_lead only; the store is keyed by name, so the list is the lead's).
function reminderRig({ cap, items = ['Write the docs', 'Run the audit'] } = {}) {
  flag = true;
  settings.updateSettings({ followUpDailyCap: cap === undefined ? 5 : cap });
  const lead = `zz_lead_${'abcdefgh'[rigSeq++ % 8]}`;   // a lead of its own per rig: its list, its nudged ids and its day counts start empty
  const st = X.followUpStore();
  for (const it of st.open(lead)) st.close(lead, it.id);
  for (const t of items) st.add(lead, { text: t });
  const ev = { turns: [], mode: 'admit' };
  setTestStreamer(async ({ agent, res, message }) => {
    ev.turns.push({ agent, message, origin: (turnRegistry.get(agent) || {}).origin });
    if (ev.mode === 'busy') { res.writeHead(409, {}); res.end(JSON.stringify({ error: 'busy' })); return; }
    if (ev.mode === 'halted') { res.writeHead(503, {}); res.end(JSON.stringify({ error: 'halted' })); return; }
    res.writeHead(200, {});
    if (ev.hold) await ev.hold;
    res.write('data: [DONE]\n\n'); res.end();
  });
  const record = (extra = {}) => ({ id: `ho-${String(++leadSeq).padStart(8, '0')}`, caller: lead, target: 'zz_worker', topic: 't', state: 'done', ...extra });
  return { lead, st, ev, record };
}
const logs = [];
const origLog = console.log;

test('reminder: one turn with the exact prompt when the lead is idle and items exist; the hand-off is marked nudged and the day is counted', async () => {
  const { lead, st, ev, record } = reminderRig();
  const r = record();
  await X.followUpNudge(r);
  await flush();
  assert.equal(ev.turns.length, 1);
  assert.equal(ev.turns[0].agent, lead);
  const items = st.open(lead);
  assert.equal(ev.turns[0].message, fu.nudgePrompt({ count: 2, free: 'zz_worker', items }));
  assert.match(ev.turns[0].message, /^\[Follow-up list: started by the hub, not typed by the owner\] Your follow-up list has 2 item\(s\) and zz_worker is free; hand out the next one\.\nOpen items:\n1\. Write the docs \(fu-[0-9a-f]{8}\)\n2\. Run the audit /);
  assert.deepEqual(ev.turns[0].origin, { kind: 'task', from: 'hub', label: 'Follow-up list' });
  assert.equal(st.wasNudged(lead, r.id), true);
  assert.equal(st.countOn(lead, today(lead)), 1, 'counted in the lead\'s local day (lib/timezone zoneForAgent)');
  // the same hand-off again: not twice
  await X.followUpNudge(r);
  await flush();
  assert.equal(ev.turns.length, 1);
  assert.equal(st.countOn(lead, today(lead)), 1);
  setTestStreamer(null);
});

test('reminder: "an agent" when the target is busy; an agent that is not the lead\'s own is never nudged', async () => {
  const { lead, ev, record } = reminderRig();
  let release; const hold = new Promise((r) => { release = r; });
  setTestStreamer(async ({ agent, res, message }) => {
    ev.turns.push({ agent, message });
    res.writeHead(200, {});
    if (agent === 'zz_worker') await hold;
    res.write('data: [DONE]\n\n'); res.end();
  });
  await X.startHubTurn('zz_worker', 'long work', { origin: { kind: 'task', from: 'hub' } });   // the target is busy now
  await flush();
  await X.followUpNudge(record());
  await flush();
  const nudge = ev.turns.find((x) => x.agent === lead);
  assert.ok(nudge, 'the lead was reminded');
  assert.match(nudge.message.split('\n')[0], /and an agent is free; hand out the next one\.$/);
  assert.match(nudge.message.split('\n').pop(), /^Give the next item to an agent or to the agent that fits it best/);
  release(); await flush();
  // not a lead, or a member's lead: nothing
  const before = ev.turns.length;
  await X.followUpNudge({ id: 'ho-0000ffff', caller: 'zz_studio', target: 'zz_worker', state: 'done' });
  await X.followUpNudge({ id: 'ho-0000fffe', caller: 'zz_memberlead', target: 'zz_worker', state: 'done' });
  await flush();
  assert.equal(ev.turns.length, before);
  setTestStreamer(null);
});

test('reminder: none when the list is empty, the change is off, the cap is reached or 0, the lead is busy, or the same hand-off was already nudged', async () => {
  // empty list
  let rig = reminderRig({ items: [] });
  await X.followUpNudge(rig.record()); await flush();
  assert.equal(rig.ev.turns.length, 0, 'empty list');
  assert.equal(rig.st.wasNudged(rig.lead, 'ho-00000000'), false);
  // change off
  rig = reminderRig();
  flag = false;
  await X.followUpNudge(rig.record()); await flush();
  assert.equal(rig.ev.turns.length, 0, 'change off');
  flag = true;
  // cap 0 = no reminders
  rig = reminderRig({ cap: 0 });
  await X.followUpNudge(rig.record()); await flush();
  assert.equal(rig.ev.turns.length, 0, 'cap 0');
  // cap reached: 2 a day
  rig = reminderRig({ cap: 2 });
  for (let i = 0; i < 4; i++) { await X.followUpNudge(rig.record()); await flush(); }
  assert.equal(rig.ev.turns.length, 2, 'only 2 of 4 hand-offs ended that day got a reminder');
  assert.equal(rig.st.countOn(rig.lead, today(rig.lead)), 2);
  // yesterday's reminders do not count today
  rig.st.countDay(rig.lead, '2020-01-01');
  assert.equal(rig.st.countOn(rig.lead, '2020-01-01'), 1);
  // the lead is busy: a held turn of it
  rig = reminderRig({ cap: 5 });
  let release; const hold = new Promise((r) => { release = r; });
  rig.ev.hold = hold;
  const held = X.startHubTurn(rig.lead, 'working', { origin: { kind: 'task', from: 'hub' } });
  await held; await flush();
  assert.equal(rig.ev.turns.length, 1);
  const busyRecord = rig.record();
  await X.followUpNudge(busyRecord); await flush();
  assert.equal(rig.ev.turns.length, 1, 'the lead is busy: no second turn');
  assert.equal(rig.st.countOn(rig.lead, today(rig.lead)), 0, 'not counted');
  release(); await flush(); await flush();
  // the same hand-off is not retried once the lead is free (it was marked nudged)
  rig.ev.hold = null;
  await X.followUpNudge(busyRecord); await flush();
  assert.equal(rig.ev.turns.length, 1);
  setTestStreamer(null);
});

test('reminder: the day counts only when the turn was admitted; a refusal (409 busy, halted) is dropped with one log line and never retried', async () => {
  const rig = reminderRig();
  const lines = [];
  console.log = (...a) => { lines.push(a.join(' ')); };
  try {
    rig.ev.mode = 'busy';
    const r1 = rig.record();
    await X.followUpNudge(r1); await flush();
    assert.equal(rig.ev.turns.length, 1, 'one try');
    assert.equal(rig.st.countOn(rig.lead, today(rig.lead)), 0, 'not counted: no turn was admitted');
    rig.ev.mode = 'halted';
    const r2 = rig.record();
    await X.followUpNudge(r2); await flush();
    assert.equal(rig.st.countOn(rig.lead, today(rig.lead)), 0);
    const mine = lines.filter((l) => /^\[follow-ups\]/.test(l));
    assert.equal(mine.length, 2, 'one log line each');
    assert.match(mine[0], /no reminder for ho-\d+ \(busy\)/);
    assert.match(mine[1], /no reminder for ho-\d+ \(halted\)/);
    // never retried: the same hand-off again does nothing, even when the lead would take a turn now
    rig.ev.mode = 'admit';
    await X.followUpNudge(r1); await flush();
    assert.equal(rig.ev.turns.length, 2, 'only the two first tries');
    // a new hand-off is admitted and counted
    await X.followUpNudge(rig.record()); await flush();
    assert.equal(rig.ev.turns.length, 3);
    assert.equal(rig.st.countOn(rig.lead, today(rig.lead)), 1);
  } finally { console.log = origLog; setTestStreamer(null); }
});

test('reminder: a hand-off\'s report turn ending runs it (wakeAgent\'s reply callback), a cancel runs it at once (onEnded), and neither runs with the change off', async () => {
  let rig = reminderRig();
  const hoId = 'ho-0000cafe';
  runner.items.set(hoId, { id: hoId, caller: rig.lead, target: 'zz_worker', topic: 'Docs', state: 'done', turns: 1, notes: [], report: { kind: 'finished', state: 'delivering' } });
  // the report turn: the reminder comes only after it ended
  let reportDone;
  const turns = [];
  setTestStreamer(async ({ agent, res, message }) => {
    turns.push({ agent, message });
    res.writeHead(200, {});
    if (/^\[Hand-off finished\]/.test(message)) await new Promise((r) => { reportDone = r; });
    res.write('data: [DONE]\n\n'); res.end();
  });
  await X.wakeAgent(rig.lead, '[Hand-off finished] "Docs" (id ho-0000cafe): agent "zz_worker" finished after 1 turn.', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: hoId });
  await flush();
  assert.equal(turns.length, 1, 'the report turn only, so far');
  reportDone(); await flush(); await flush();
  assert.equal(turns.length, 2, 'the reminder came after the report turn ended');
  assert.match(turns[1].message, /^\[Follow-up list: started by the hub/);
  // a cancel: onEnded -> the reminder at once
  const hand = X.getHandOffRunner();
  assert.equal(typeof hand.onEnded, 'function');
  hand.onEnded({ id: 'ho-0000beef', caller: rig.lead, target: 'zz_worker', state: 'cancelled' });
  await flush(); await flush();
  assert.equal(turns.length, 3);
  assert.match(turns[2].message, /^\[Follow-up list: started by the hub/);
  // anything else ending is not nudged from here (a delivered report is nudged from its reply)
  hand.onEnded({ id: 'ho-0000bee0', caller: rig.lead, target: 'zz_worker', state: 'done' });
  await flush();
  assert.equal(turns.length, 3);
  // off
  flag = false;
  runner.items.set('ho-0000cafd', { id: 'ho-0000cafd', caller: rig.lead, target: 'zz_worker', topic: 'Docs 2', state: 'done', turns: 1, notes: [], report: { kind: 'finished', state: 'delivering' } });
  setTestStreamer(async ({ agent, res, message }) => { turns.push({ agent, message }); res.writeHead(200, {}); res.write('data: [DONE]\n\n'); res.end(); });
  await X.wakeAgent(rig.lead, '[Hand-off finished] "Docs 2"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-0000cafd' });
  hand.onEnded({ id: 'ho-0000bee1', caller: rig.lead, target: 'zz_worker', state: 'cancelled' });
  await flush(); await flush();
  assert.equal(turns.length, 4, 'only the report turn itself');
  flag = true;
  setTestStreamer(null);
  rig = null;
});

test('the follow-up list and its hand-off hook leave a hub with the change off exactly as it was (no tool, no meta, no origin field)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /function followUpsOffered\(agentName, depth = 0\) \{\n  try \{\n    if \(depth !== 0\) return false;\n    if \(!require\('\.\/behaviour-changes'\)\.isOn\('lead-follow-through'\)\) return false;/);
  assert.match(src, /if \(meta && require\('\.\/behaviour-changes'\)\.isOn\('lead-follow-through'\)\) \{/);
});

// ── review r1 fixes ────────────────────────────────────────────────────────────────────────────────

test('the requested push goes only to the person who asked (onlyPerson), among the devices that already pass; without it, as before', async () => {
  const mk = () => {
    const sent = [];
    const { createPush } = L('push');
    const push = createPush({
      dir: tmpDir(), now: () => 1_000_000, log: () => {},
      ownerOf: () => null, displayName: (a) => a,
      webpush: { generateVAPIDKeys: () => ({ publicKey: 'PUBKEY', privateKey: 'PRIVKEY' }) },
      sender: async (sub, body) => { sent.push({ endpoint: sub.endpoint, ...JSON.parse(body) }); },
    });
    push.subscribe({ endpoint: 'https://push.example.test/send/a', keys: { p256dh: 'BPkeyA', auth: 'authA' } }, null, { id: 'u_admin', role: 'admin' });
    push.subscribe({ endpoint: 'https://push.example.test/send/b', keys: { p256dh: 'BPkeyB', auth: 'authB' } }, null, { id: 'u_admin2', role: 'admin' });
    return { push, sent };
  };
  const ev = (over) => ({ type: 'for_owner', agent: 'zz_lead', reason: 'Task finished: X', turnId: 't-' + Math.random(), requested: true, ...over });
  let r = mk();
  r.push.onEvent(ev({ onlyPerson: 'u_admin2' })); await flush();
  assert.deepEqual(r.sent.map((s) => s.endpoint), ['https://push.example.test/send/b'], 'only the requester\'s device');
  r = mk();
  r.push.onEvent(ev({})); await flush();
  assert.equal(r.sent.length, 2, 'no onlyPerson: both followers, as today');
  r = mk();
  r.push.onEvent(ev({ onlyPerson: 'u_nobody' })); await flush();
  assert.equal(r.sent.length, 0, 'a person with no device gets nothing, and nobody else does');
  // onlyPerson is read for the requested kind only: an ordinary for_owner mark keeps going to every follower
  r = mk();
  r.push.onEvent(ev({ requested: undefined, onlyPerson: 'u_admin2' })); await flush();
  assert.equal(r.sent.length, 2);
  // the mark itself: the event carries onlyPerson only for a requested mark with a person, and a model's tool arguments cannot set it
  const { handleForOwner } = sdkChat.__forOwner;
  const events = recordForOwnerEvents();
  setTestStreamer(async ({ agent: a, res }) => {
    res.writeHead(200, {});
    handleForOwner(a, { reason: 'r', requested: true, onlyPerson: 'u_evil' }, null, true);
    res.write('data: [DONE]\n\n'); res.end();
  });
  await X.wakeAgent('zz_lead', 'x', null, { kind: 'job_notice', jobId: 'j-9', jobName: 'n' });
  await flush(); setTestStreamer(null); events.stop();
  assert.equal(events.events.length, 1);
  assert.equal('onlyPerson' in events.events[0], false, 'not from the arguments of a tool call');
});

// ── review r2 fixes ────────────────────────────────────────────────────────────────────────────────

test('an install without accounts: the owner\'s own browser turn counts for report_to_owner; a token or service turn does not; with accounts on the path never applies', async () => {
  flag = true;
  const ask = (agent) => () => X.ownerReportFor(agent, 0);
  // accounts off, a browser (route sets browser: no token, not the service), nothing else on the turn
  let r = await inTurn('zz_lead', {}, { accounts: false, browser: true }, ask('zz_lead'));
  assert.deepEqual(r, { ok: true, personKey: 'owner' }, 'accountless browser turn honoured');
  // and for a stream route context (person and browser both set)
  r = await inTurn('zz_studio', {}, { accounts: false, browser: true, person: true }, ask('zz_studio'));
  assert.deepEqual(r, { ok: true, personKey: 'owner' });
  // the signal ends with the turn
  assert.equal(X.ownerReportFor('zz_lead', 0).ok, false);
  // a token turn (the route sets no browser) and the hub service turn
  r = await inTurn('zz_lead', {}, { accounts: false }, ask('zz_lead'));
  assert.equal(r.ok, false, 'an API token turn');
  r = await inTurn('zz_lead', {}, { accounts: false, browser: false }, ask('zz_lead'));
  assert.equal(r.ok, false, 'browser false');
  r = await inTurn('zz_lead', {}, { accounts: false, browser: true, service: true }, ask('zz_lead'));
  assert.equal(r.ok, false, 'the hub service');
  // a body cannot make it: no member_turn / owner_turn / browser flag from the body counts
  r = await inTurn('zz_lead', { browser: true, member_turn: true }, { accounts: false }, ask('zz_lead'));
  assert.equal(r.ok, false, 'not from the request body');
  // accounts on (or unknown): this path never applies, however the turn arrived
  r = await inTurn('zz_lead', {}, { accounts: true, browser: true }, ask('zz_lead'));
  assert.equal(r.ok, false, 'accounts on');
  r = await inTurn('zz_lead', {}, { browser: true }, ask('zz_lead'));
  assert.equal(r.ok, false, 'accounts not stated');
  // origin kinds, consultation, ephemeral, Tiger Team, depth
  const refused = async (body) => { const x = await inTurn('zz_lead', body, { accounts: false, browser: true }, ask('zz_lead')); assert.equal(x.ok, false, JSON.stringify(body)); };
  await refused({ origin: { kind: 'schedule', by: 'hub', taskId: 't1' } });
  await refused({ origin: { kind: 'task', from: 'hub', label: 'Follow-up list' } });
  await refused({ consulted_by: 'zz_studio', consultation_depth: 1 });
  await refused({ consultation_depth: 1 });
  L('tiger-team-offered')._setOfferedForTests(true);
  try { await refused({ tiger_team: true }); } finally { L('tiger-team-offered')._setOfferedForTests(false); }
  await refused({ ephemeral: true });
  r = await inTurn('zz_lead', {}, { accounts: false, browser: true }, () => X.ownerReportFor('zz_lead', 1));
  assert.equal(r.ok, false, 'depth > 0');
  // a hand-off turn
  X.handOffTurnAgents.set('zz_lead', 'ho-0000abcd');
  try { r = await inTurn('zz_lead', {}, { accounts: false, browser: true }, ask('zz_lead')); } finally { X.handOffTurnAgents.delete('zz_lead'); }
  assert.equal(r.ok, false, 'a hand-off turn');
  // the server routes pass browser from the session only
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.equal((srv.match(/browser: !req\.hubToken && !req\.hubService/g) || []).length, 2, 'both chat routes');
});

test('a member who shares a household agent gets the requested push on their own device; another member, an admin and a disabled member do not', async () => {
  const people = {
    u_member: { id: 'u_member', role: 'member' },
    u_other: { id: 'u_other', role: 'member' },
    u_admin: { id: 'u_admin', role: 'admin' },
    u_off: { id: 'u_off', role: 'member', disabled: true },
  };
  const access = L('access');
  const agents = [{ name: 'zz_house', sharedWith: ['u_member', 'u_off'] }];   // a household agent: no owner, shared with two members
  const canAccess = (id, agent) => { const u = people[id]; return !!u && !u.disabled && access.canAccessAgent(u, agent, { agents }); };
  const mk = () => {
    const sent = [];
    const { createPush } = L('push');
    const push = createPush({
      dir: tmpDir(), now: () => 1_000_000, log: () => {}, ownerOf: () => null, displayName: (a) => a, canAccess,
      webpush: { generateVAPIDKeys: () => ({ publicKey: 'PUBKEY', privateKey: 'PRIVKEY' }) },
      sender: async (sub, body) => { sent.push({ endpoint: sub.endpoint, ...JSON.parse(body) }); },
    });
    for (const [k, u] of Object.entries(people)) push.subscribe({ endpoint: `https://push.example.test/send/${k}`, keys: { p256dh: 'BPkey' + k, auth: 'auth' + k } }, null, { id: u.id, role: u.role });
    return { push, sent };
  };
  const ev = (over) => ({ type: 'for_owner', agent: 'zz_house', reason: 'Task finished: X', turnId: 't-' + Math.random(), requested: true, ...over });
  let r = mk();
  r.push.onEvent(ev({ onlyPerson: 'u_member' })); await flush();
  assert.deepEqual(r.sent.map((s) => s.endpoint), ['https://push.example.test/send/u_member'], 'the member who asked, on their own device only (not another member, not the admin)');
  r = mk();
  r.push.onEvent(ev({ onlyPerson: 'u_other' })); await flush();
  assert.equal(r.sent.length, 0, 'a member who may not use the agent gets nothing');
  r = mk();
  r.push.onEvent(ev({ onlyPerson: 'u_off' })); await flush();
  assert.equal(r.sent.length, 0, 'a disabled member gets nothing');
  r = mk();
  r.push.onEvent(ev({ onlyPerson: 'u_gone' })); await flush();
  assert.equal(r.sent.length, 0, 'a deleted account gets nothing');
  // without onlyPerson: exactly as today (deviceSees: the household agent goes to the admin's device only)
  r = mk();
  r.push.onEvent(ev({})); await flush();
  assert.deepEqual(r.sent.map((s) => s.endpoint), ['https://push.example.test/send/u_admin']);
  // an ordinary for_owner mark (not requested) is untouched by onlyPerson and canAccess
  r = mk();
  r.push.onEvent(ev({ requested: undefined, onlyPerson: 'u_member' })); await flush();
  assert.deepEqual(r.sent.map((s) => s.endpoint), ['https://push.example.test/send/u_admin']);
  // a canAccess that throws refuses; with none given, deviceSees decides (the member's device is not an admin's)
  const { createPush } = L('push');
  const sent = [];
  const mk2 = (extra) => { const p = createPush({ dir: tmpDir(), now: () => 1_000_000, log: () => {}, ownerOf: () => null, displayName: (a) => a, ...extra, webpush: { generateVAPIDKeys: () => ({ publicKey: 'P', privateKey: 'K' }) }, sender: async (s) => { sent.push(s.endpoint); } }); p.subscribe({ endpoint: 'https://push.example.test/send/m', keys: { p256dh: 'BPm', auth: 'am' } }, null, { id: 'u_member', role: 'member' }); return p; };
  mk2({ canAccess: () => { throw new Error('x'); } }).onEvent(ev({ onlyPerson: 'u_member' })); await flush();
  assert.equal(sent.length, 0, 'a failing test refuses');
  mk2({}).onEvent(ev({ onlyPerson: 'u_member' })); await flush();
  assert.equal(sent.length, 0, 'no canAccess given: deviceSees\'s own rule (a household agent is not a member\'s device)');
});

test('report_to_owner is advertised only while lead-follow-through is on: hand_off and run_job, gateway schema and zod shape', () => {
  const zod = () => { const mkT = () => ({ describe() { return this; }, optional() { return this; } }); return { string: mkT, number: mkT }; };
  const hs = handOffTools.TOOL_SPECS.find((t) => t.name === 'hand_off');
  const js = jobsLib.TOOL_SPECS.find((t) => t.name === 'run_job');
  const real = bc.isOn;
  try {
    bc.isOn = (id) => (id === 'lead-follow-through' ? false : real(id));
    for (const [lib, spec] of [[handOffTools, hs], [jobsLib, js]]) {
      assert.equal('report_to_owner' in lib.jsonSchema(spec).properties, false, `${spec.name}: gateway schema, off`);
      assert.equal('report_to_owner' in lib.zodShape(spec, zod()), false, `${spec.name}: zod shape, off`);
      assert.ok(!lib.jsonSchema(spec).required.includes('report_to_owner'));
    }
    assert.deepEqual(Object.keys(handOffTools.jsonSchema(hs).properties), ['agent', 'topic', 'brief', 'project', 'title', 'summary', 'continues']);   // the project fields: test/projects-lineage.test.js
    bc.isOn = (id) => (id === 'lead-follow-through' ? true : real(id));
    for (const [lib, spec] of [[handOffTools, hs], [jobsLib, js]]) {
      const p = lib.jsonSchema(spec).properties.report_to_owner;
      assert.ok(p && /hear when it is done/.test(p.description), `${spec.name}: gateway schema, on`);
      assert.ok('report_to_owner' in lib.zodShape(spec, zod()), `${spec.name}: zod shape, on`);
      assert.ok(!lib.jsonSchema(spec).required.includes('report_to_owner'));
    }
  } finally { bc.isOn = real; }
  // the handler's own refusal stays while off
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'hand-off-tools.js'), 'utf8'), /honour = !!\(owner && owner\.ok === true\)/);
});

test('FOLLOWING THROUGH is not given in a turn working on a hand-off for another agent; the lead\'s report turn still gets it', async () => {
  flag = true;
  const text = async (agent, body, ctx) => inTurn(agent, body, ctx, () => X.workPracticesTextFor(agent));
  assert.match(await text('zz_lead', {}, { userId: 'u-admin', admin: true, accounts: true, person: true }), /FOLLOWING THROUGH/);
  assert.match(await text('zz_lead', { origin: { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-0000abcd' } }), /FOLLOWING THROUGH/, 'the report turn is not a hand-off turn');
  // a turn of a hand-off (handOffTurnAgents is set where the turn is admitted, from the hub-only origin.handOff)
  X.handOffTurnAgents.set('zz_lead', 'ho-0000abcd');
  try { assert.doesNotMatch(await X.workPracticesTextFor('zz_lead'), /FOLLOWING THROUGH/); } finally { X.handOffTurnAgents.delete('zz_lead'); }
  assert.match(await X.workPracticesTextFor('zz_lead'), /FOLLOWING THROUGH/);
});

test('the reminder runs only after a report turn that ended normally: an errored or refused report turn starts none', async () => {
  flag = true;
  const rig = reminderRig();
  const turns = [];
  const mkRecord = (id) => runner.items.set(id, { id, caller: rig.lead, target: 'zz_worker', topic: 'T ' + id, state: 'done', turns: 1, notes: [], report: { kind: 'finished', state: 'delivering' } });
  // an error inside the turn: wakeAgent's reply callback gets ''
  mkRecord('ho-0000fa11');
  setTestStreamer(async ({ agent, message }) => { turns.push({ agent, message }); throw new Error('provider down'); });
  try { await X.wakeAgent(rig.lead, '[Hand-off finished] "T"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-0000fa11' }); } catch {}
  await flush(); await flush();
  assert.equal(turns.length, 1, 'the report turn only: no reminder after an errored turn');
  // a refusal of the turn (not admitted)
  mkRecord('ho-0000fa12');
  setTestStreamer(async ({ agent, res, message }) => { turns.push({ agent, message }); res.writeHead(503, {}); res.end(); });
  try { await X.wakeAgent(rig.lead, '[Hand-off finished] "T2"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-0000fa12' }); } catch {}
  await flush(); await flush();
  assert.equal(turns.length, 2, 'no reminder after a refused turn');
  // the same record, a normal turn: the reminder comes (nothing was marked nudged by the failed ones)
  mkRecord('ho-0000fa13');
  setTestStreamer(async ({ agent, res, message }) => { turns.push({ agent, message }); res.writeHead(200, {}); res.write('data: [DONE]\n\n'); res.end(); });
  await X.wakeAgent(rig.lead, '[Hand-off finished] "T3"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: 'ho-0000fa13' });
  await flush(); await flush();
  assert.equal(turns.length, 4, 'a normal report turn: its reminder follows');
  assert.match(turns[3].message, /^\[Follow-up list: started by the hub/);
  setTestStreamer(null);
});

test('jobs.setOwnerReport is registered at module level, so getJobRunner keeps its original first lines', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const i = src.indexOf('function getJobRunner() {');
  assert.match(src.slice(i, i + 200), /voiceCall,/);
  assert.doesNotMatch(src.slice(i, i + 400), /setOwnerReport/);
  assert.match(src, /\njobs\.setOwnerReport\(\(agent\) => ownerReportFor\(agent, 0\)\);\n/);
});

test('server.js marks a member\'s own typed message (member_turn) on both chat routes with the owner_turn conditions, and the waiting-message release recomputes it', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const cond = "req.hubIdentKind === 'user' && !req.hubPendingTotp && !req.hubToken && !req.hubService";
  assert.equal(server.split(`body.member_turn = ${cond} && !!req.hubUser && !access.isAdmin(req.hubUser);`).length - 1, 2);
  // (not in HUB_ONLY_CHAT_FIELDS: every route assigns it from the session, so a body's own value never survives)
  assert.match(server, /const memberTurnNow = \(\) => \{ const u = freshUser\(\); return sessionIsUser && !!u && !u\.disabled && !access\.isAdmin\(u\); \};/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8'), /body = \{ \.\.\.w\.body, owner_turn: ot, member_turn: mt \};/);
});

// ── review r3 fixes ───────────────────────────────────────────────────────────────────────

test('an install without accounts: a requested push for onlyPerson owner reaches a device with no user and one with the legacy password identity; with accounts on, a no-user device is not the owner', async () => {
  const mk = (hasAccounts) => {
    const sent = [];
    const { createPush } = L('push');
    const push = createPush({
      dir: tmpDir(), now: () => 1_000_000, log: () => {}, ownerOf: () => null, displayName: (a) => a, hasAccounts,
      webpush: { generateVAPIDKeys: () => ({ publicKey: 'PUBKEY', privateKey: 'PRIVKEY' }) },
      sender: async (sub, body) => { sent.push({ endpoint: sub.endpoint, ...JSON.parse(body) }); },
    });
    return { push, sent };
  };
  const ev = (over) => ({ type: 'for_owner', agent: 'zz_lead', reason: 'Task finished: X', turnId: 't-' + Math.random(), requested: true, ...over });
  const NOUSER = { endpoint: 'https://push.example.test/send/nouser', keys: { p256dh: 'BPkeyN', auth: 'authN' } };
  const LEGACY = { endpoint: 'https://push.example.test/send/legacy', keys: { p256dh: 'BPkeyL', auth: 'authL' } };
  // no accounts, a device stored with no user
  let r = mk(() => false);
  r.push.subscribe(NOUSER, null, null);
  r.push.onEvent(ev({ onlyPerson: 'owner' })); await flush();
  assert.deepEqual(r.sent.map((s) => s.endpoint), [NOUSER.endpoint], 'no accounts: a device with no user is the owner\'s');
  // no accounts, a device stored with the legacy identity (server.js: { id: 'legacy', role: 'admin' })
  r = mk(() => false);
  r.push.subscribe(LEGACY, null, { id: 'legacy', role: 'admin' });
  r.push.onEvent(ev({ onlyPerson: 'owner' })); await flush();
  assert.deepEqual(r.sent.map((s) => s.endpoint), [LEGACY.endpoint], 'no accounts: the legacy password sign-in device is the owner\'s');
  // a requested notice without onlyPerson is as before
  r = mk(() => false);
  r.push.subscribe(LEGACY, null, { id: 'legacy', role: 'admin' });
  r.push.onEvent(ev({})); await flush();
  assert.equal(r.sent.length, 1);
  // accounts on: nobody is 'owner'; a no-user device is not theirs and onlyPerson 'owner' reaches nothing
  r = mk(() => true);
  r.push.subscribe(NOUSER, null, null);
  r.push.subscribe(LEGACY, null, { id: 'legacy', role: 'admin' });
  r.push.onEvent(ev({ onlyPerson: 'owner' })); await flush();
  assert.equal(r.sent.length, 0, 'accounts on: a no-user or legacy device is not the owner');
  // accounts on: an account's own device still gets its own notice; and a failing hasAccounts is treated as accounts on
  r = mk(() => { throw new Error('x'); });
  r.push.subscribe(NOUSER, null, null);
  r.push.onEvent(ev({ onlyPerson: 'owner' })); await flush();
  assert.equal(r.sent.length, 0);
  r = mk(() => true);
  r.push.subscribe({ endpoint: 'https://push.example.test/send/acct', keys: { p256dh: 'BPkeyA', auth: 'authA' } }, null, { id: 'u_admin', role: 'admin' });
  r.push.onEvent(ev({ onlyPerson: 'u_admin' })); await flush();
  assert.equal(r.sent.length, 1);
  // without accounts, an account person's id never matches a no-user device
  r = mk(() => false);
  r.push.subscribe(NOUSER, null, null);
  r.push.onEvent(ev({ onlyPerson: 'u_admin' })); await flush();
  assert.equal(r.sent.length, 0);
});

test('the singleton push is wired with the live hasUsers() for the accountless owner test', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'push.js'), 'utf8');
  assert.match(src, /hasAccounts: \(\) => \{ try \{ return require\('\.\/auth'\)\.getAuth\(\)\.hasUsers\(\); \} catch \{ return true; \} \},/);
  assert.match(src, /if \(only === 'owner'\) return !!noAccountsNow && \(!user \|\| String\(user\.id\) === 'legacy'\);/);
  assert.match(src, /const isThem = \(sub\) => !only \|\| personKeyMatches\(only, sub\.user, noAccounts\(\)\);/);
  assert.match(src, /if \(String\(personId\) === 'owner' && !noAccounts\(\)\) return false;/);
});

test('the voice-call for_owner cue is only for the person who asked (onlyPerson), on both pages; without onlyPerson it cues as before; sw.js is v115', () => {
  const root = path.join(__dirname, '..');
  const mobile = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  // run each handler's guard against a fake page
  const guardOf = (src, startRe) => {
    const i = src.search(startRe); assert.ok(i > 0, 'handler found');
    const m = src.slice(i, i + 3000).match(/if \(ev\.onlyPerson\) \{.*\}\n/);
    assert.ok(m, 'the onlyPerson guard is in the handler');
    return m[0];
  };
  const mg = guardOf(mobile, /function voiceCallForOwner\(ev\)/);
  const ag = guardOf(app, /case 'for_owner': \{/);
  assert.ok(app.slice(app.search(/case 'for_owner': \{/)).indexOf(ag) < 800 && mobile.slice(mobile.search(/function voiceCallForOwner/)).indexOf(mg) < 800, 'right after the origin test, before any cue');
  const cue = (guard, page, ev) => new Function('ev', 'window', 'hubMe', `${guard.replace(/typeof hubMe !== 'undefined' \? hubMe : null/, 'hubMe')} return 'cue';`)(ev, page.window, page.hubMe);
  const pages = {
    account: { window: { hubMe: { user: { id: 'u_a' }, accounts: true } }, hubMe: { user: { id: 'u_a' }, accounts: true } },
    noAccounts: { window: { hubMe: { user: null, accounts: false } }, hubMe: { user: null, accounts: false } },
    legacy: { window: { hubMe: { user: { id: 'legacy' }, accounts: false } }, hubMe: { user: { id: 'legacy' }, accounts: false } },
    unknown: { window: { hubMe: null }, hubMe: null },
  };
  for (const [name, g] of [['mobile', mg], ['app', ag]]) {
    assert.equal(cue(g, pages.account, { onlyPerson: 'u_b' }), undefined, `${name}: another person's report: no cue`);
    assert.equal(cue(g, pages.account, { onlyPerson: 'u_a' }), 'cue', `${name}: the requester is cued`);
    assert.equal(cue(g, pages.account, {}), 'cue', `${name}: no onlyPerson: cue as before`);
    assert.equal(cue(g, pages.account, { onlyPerson: 'owner' }), undefined, `${name}: accounts on: nobody is owner`);
    assert.equal(cue(g, pages.noAccounts, { onlyPerson: 'owner' }), 'cue', `${name}: no accounts: the page's person is owner`);
    assert.equal(cue(g, pages.legacy, { onlyPerson: 'owner' }), 'cue', `${name}: legacy sign-in without accounts: owner`);
    assert.equal(cue(g, pages.noAccounts, { onlyPerson: 'u_b' }), undefined, `${name}: no accounts: an account's report is not theirs`);
    assert.equal(cue(g, pages.unknown, { onlyPerson: 'u_a' }), undefined, `${name}: an unknown person is not the requester`);
    assert.equal(cue(g, pages.unknown, {}), 'cue', `${name}: unknown person, no onlyPerson: cue as before`);
  }
});

// ── the reminder survives a restart: the pending list ────────────────────────────────────────────────

test('pending store: round-trips through save and a fresh load; deduped; newest 50; skips a nudged hand-off; removePending saves only when it removed something', () => {
  const { s, file, clock } = store();
  assert.deepEqual(s.pendingList(), []);
  assert.equal(s.addPending('lead', 'ho-00000001'), true);
  assert.equal(s.addPending('lead', 'ho-00000001'), true, 'deduped, still ok');
  clock.t += 5;
  s.addPending('lead', 'ho-00000002');
  assert.deepEqual(s.pendingList(), [{ lead: 'lead', handOffId: 'ho-00000001', at: T0 }, { lead: 'lead', handOffId: 'ho-00000002', at: T0 + 5 }]);
  assert.deepEqual(onDisk(file).pending, s.pendingList());
  const fresh = fu.createFollowUps({ file, now: () => T0 });
  assert.deepEqual(fresh.pendingList(), s.pendingList(), 'a fresh load reads it back');
  // a copy: changing it changes nothing
  fresh.pendingList()[0].lead = 'x';
  assert.equal(fresh.pendingList()[0].lead, 'lead');
  // a nudged hand-off is not added
  s.markNudged('lead', 'ho-00000003');
  assert.equal(s.addPending('lead', 'ho-00000003'), false);
  assert.equal(s.pendingList().length, 2);
  // remove: saves only when something went
  const mtime = () => fs.statSync(file).mtimeMs;
  fs.utimesSync(file, new Date(1000), new Date(1000));
  assert.equal(s.removePending('lead', 'ho-00000099'), false);
  assert.equal(mtime(), 1000, 'nothing removed, nothing written');
  assert.equal(s.removePending('lead', 'ho-00000001'), true);
  assert.deepEqual(onDisk(file).pending.map((p) => p.handOffId), ['ho-00000002']);
  // the cap: the newest 50
  for (let i = 0; i < 60; i++) s.addPending('lead', `ho-${String(100 + i).padStart(8, '0')}`);
  const list = s.pendingList();
  assert.equal(list.length, 50);
  assert.equal(list.at(-1).handOffId, 'ho-00000159');
  assert.equal(list[0].handOffId, 'ho-00000110');
  assert.equal(onDisk(file).pending.length, 50);
});

test('pending store: a malformed or missing pending loads as [] with no loadError; bad entries are dropped', () => {
  const { file } = store();
  const write = (o) => fs.writeFileSync(file, JSON.stringify(o));
  write({ version: 1, lists: {} });
  let s = fu.createFollowUps({ file, now: () => T0 });
  assert.deepEqual(s.pendingList(), []);
  assert.equal(s.loadError, null);
  for (const bad of ['nope', 7, { a: 1 }, null]) {
    write({ version: 1, lists: {}, pending: bad });
    s = fu.createFollowUps({ file, now: () => T0 });
    assert.deepEqual(s.pendingList(), []);
    assert.equal(s.loadError, null);
  }
  write({ version: 1, lists: {}, pending: [
    { lead: 'a', handOffId: 'ho-00000001', at: 5 }, { lead: 'a', handOffId: 'ho-00000001', at: 6 }, null, 'x', { lead: 'a', handOffId: 'ho-00000002' },
    { lead: '', handOffId: 'ho-00000003', at: 5 }, { lead: 'a', handOffId: 4, at: 5 }, { lead: 'b', handOffId: 'ho-00000004', at: 'later' }, { lead: 'b', handOffId: 'ho-00000005', at: 9 },
  ] });
  s = fu.createFollowUps({ file, now: () => T0 });
  assert.equal(s.loadError, null);
  assert.deepEqual(s.pendingList(), [{ lead: 'a', handOffId: 'ho-00000001', at: 5 }, { lead: 'b', handOffId: 'ho-00000005', at: 9 }]);
  // saving an old file (no pending) keeps working and writes the field
  write({ version: 1, lists: { a: { items: [], nudged: [], days: {} } } });
  s = fu.createFollowUps({ file, now: () => T0 });
  s.addPending('a', 'ho-00000007');
  assert.equal(onDisk(file).pending.length, 1);
  assert.ok(onDisk(file).lists.a);
});

// ── the reminder survives a restart: the wiring in sdk-chat ──────────────────────────────────────────
let hoSeq = 0x90000000;
function reportRig(opts) {
  const rig = reminderRig(opts);
  // entries other tests left owed would be picked up by a resume pass: every rig starts with none
  for (const p of rig.st.pendingList()) rig.st.removePending(p.lead, p.handOffId);
  const mkHo = (extra = {}, reportState = 'delivered') => {
    const id = `ho-${(hoSeq++).toString(16)}`;
    runner.items.set(id, { id, caller: rig.lead, target: 'zz_worker', topic: 'Docs', state: 'done', turns: 1, notes: [], report: { kind: 'finished', state: reportState }, ...extra });
    return id;
  };
  const pend = () => rig.st.pendingList().filter((p) => p.lead === rig.lead);
  return { ...rig, mkHo, pend };
}
const restart = () => X.followUpStore()._reload();
// runs the first scheduled call (the start-up pass) at once; later ones (the re-checks) are only recorded, never run
const immediate = (waits = []) => { let first = true; return (fn, ms) => { waits.push(ms); if (first) { first = false; setTimeout(fn, 0); } }; };
// every scheduled call is queued with its wait; tick() runs what is queued now (a re-check queued meanwhile waits for the next tick)
// The resume pass's own clock (resumeFollowUpNudges({ now })): starts at the real time, moved only by the test, so a slow machine
// never ages an entry by accident.
const clock = (start = Date.now()) => { let t = start; const f = () => t; f.add = (ms) => { t += ms; }; return f; };
const manual = () => {
  const q = [];
  const s = (fn, ms) => { q.push({ fn, ms }); };
  s.waits = () => q.map((x) => x.ms);
  s.tick = async () => { const batch = q.splice(0); await Promise.all(batch.map((x) => x.fn())); await flush(); await flush(); };
  return s;
};

test('restart: an admitted report turn leaves a pending entry (with the list empty too); a normal end fires the reminder and clears it', async () => {
  const rig = reportRig({ items: [] });
  const id = rig.mkHo();
  let done;
  const turns = [];
  setTestStreamer(async ({ agent, res, message }) => {
    turns.push({ agent, message });
    res.writeHead(200, {});
    if (/^\[Hand-off finished\]/.test(message)) await new Promise((r) => { done = r; });
    res.write('data: [DONE]\n\n'); res.end();
  });
  await X.wakeAgent(rig.lead, '[Hand-off finished] "Docs"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: id });
  await flush();
  assert.deepEqual(rig.pend().map((p) => p.handOffId), [id], 'owed while the report turn runs, though the list was empty then');
  assert.ok(Math.abs(rig.pend()[0].at - Date.now()) < 60000);
  rig.st.add(rig.lead, { text: 'Added during the report turn' });
  done(); await flush(); await flush();
  assert.equal(turns.length, 2, 'the reminder came');
  assert.deepEqual(rig.pend(), [], 'cleared');
  assert.equal(rig.st.wasNudged(rig.lead, id), true);
  setTestStreamer(null);
});

test('restart: an errored or refused report turn clears the entry and starts no reminder; a refused wake never adds one', async () => {
  const rig = reportRig();
  // the turn is admitted, then the stream fails
  const id = rig.mkHo();
  let fail;
  const turns = [];
  setTestStreamer(async ({ agent, res, message }) => {
    turns.push({ agent, message });
    res.writeHead(200, {});
    await new Promise((r) => { fail = r; });
    throw new Error('boom');
  });
  const oldErr = console.error; console.error = () => {};
  try {
    await X.wakeAgent(rig.lead, '[Hand-off finished] "Docs"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: id });
    await flush();
    assert.equal(rig.pend().length, 1);
    fail(); await flush(); await flush();
  } finally { console.error = oldErr; }
  assert.equal(turns.length, 1, 'no reminder');
  assert.deepEqual(rig.pend(), []);
  assert.equal(rig.st.wasNudged(rig.lead, id), false);
  // refused (busy): the wake rejects, no entry
  const id2 = rig.mkHo();
  setTestStreamer(async ({ agent, res, message }) => { turns.push({ agent, message }); res.writeHead(409, {}); res.end(JSON.stringify({ error: 'busy' })); });
  await assert.rejects(X.wakeAgent(rig.lead, '[Hand-off finished] "Docs"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: id2 }));
  await flush();
  assert.deepEqual(rig.pend(), []);
  setTestStreamer(null);
});

test('restart: with the change off, or for a caller that is not a lead, a report turn adds no entry', async () => {
  const rig = reportRig();
  setTestStreamer(async ({ res }) => { res.writeHead(200, {}); res.write('data: [DONE]\n\n'); res.end(); });
  flag = false;
  await X.wakeAgent(rig.lead, '[Hand-off finished] "A"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: rig.mkHo() });
  flag = true;
  await X.wakeAgent('zz_studio', '[Hand-off finished] "B"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: rig.mkHo({ caller: 'zz_studio' }) });
  await flush();
  assert.deepEqual(rig.st.pendingList().filter((p) => p.lead === rig.lead || p.lead === 'zz_studio'), []);
  setTestStreamer(null);
});

test('restart: an entry left by a cut-off turn fires exactly one reminder after a restart, is cleared, the day counted; a second pass fires nothing', async () => {
  const rig = reportRig();
  const id = rig.mkHo();
  rig.st.addPending(rig.lead, id);
  restart();   // the hub came back: the store is read from the file again
  const st = X.followUpStore();
  assert.equal(st.pendingList().filter((p) => p.lead === rig.lead).length, 1, 'survived the reload');
  const before = st.countOn(rig.lead, today(rig.lead));
  const waits = [];
  const lines = []; console.log = (...a) => { lines.push(a.join(' ')); };
  try {
    await X.resumeFollowUpNudges({ schedule: immediate(waits) }); await flush();
  } finally { console.log = origLog; }
  assert.deepEqual(waits, [15000], 'one pass after the default delay');
  assert.equal(rig.ev.turns.length, 1);
  assert.equal(rig.ev.turns[0].agent, rig.lead);
  assert.match(rig.ev.turns[0].message, /^\[Follow-up list: started by the hub/);
  assert.deepEqual(rig.pend(), []);
  assert.equal(st.wasNudged(rig.lead, id), true);
  assert.equal(st.countOn(rig.lead, today(rig.lead)), before + 1);
  assert.ok(lines.some((l) => /^\[follow-ups\] .*resuming the reminder for/.test(l)));
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  assert.equal(rig.ev.turns.length, 1, 'a second pass fires nothing');
  setTestStreamer(null);
});


test('restart (A): an entry whose hand-off is already in nudged (crash between markNudged and the turn\'s admission) still gets exactly one reminder, counted once', async () => {
  const rig = reportRig();
  const id = rig.mkHo();
  rig.st.addPending(rig.lead, id); rig.st.markNudged(rig.lead, id);
  const before = rig.st.countOn(rig.lead, today(rig.lead));
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  assert.equal(rig.ev.turns.length, 1, 'the owed reminder is given');
  assert.match(rig.ev.turns[0].message, /^\[Follow-up list: started by the hub/);
  assert.deepEqual(rig.pend(), []);
  assert.equal(rig.st.countOn(rig.lead, today(rig.lead)), before + 1);
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  assert.equal(rig.ev.turns.length, 1, 'nothing left to give');
  // the other checks still hold on the resume path: no open items -> nothing, the entry cleared
  const rig2 = reportRig({ items: [] });
  const id2 = rig2.mkHo(); rig2.st.addPending(rig2.lead, id2); rig2.st.markNudged(rig2.lead, id2);
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  assert.equal(rig2.ev.turns.length, 0); assert.deepEqual(rig2.pend(), []);
  // ... and the ordinary path (a normal end) with the hand-off already nudged still gives none
  const rig3 = reportRig();
  const r3 = rig3.mkHo(); rig3.st.markNudged(rig3.lead, r3);
  await X.followUpNudge(runner.items.get(r3)); await flush();
  assert.equal(rig3.ev.turns.length, 0);
  setTestStreamer(null);
});

test('restart (A): store.given counts the day and removes the entry in ONE save', () => {
  const file = path.join(os.tmpdir(), `fu-given-${process.pid}-${Date.now()}.json`);
  let saves = 0;
  const s = fu.createFollowUps({ file, now: () => 1000 });
  s.addPending('a', 'ho-00000001'); s.addPending('a', 'ho-00000002');
  const orig = fs.writeFileSync; const origRename = fs.renameSync;
  const wf = []; fs.writeFileSync = function (p, ...r) { if (String(p).startsWith(file)) { saves++; wf.push(String(p)); } return orig.call(this, p, ...r); };
  let ok; try { ok = s.given('a', 'ho-00000001', '2026-11-28'); } finally { fs.writeFileSync = orig; fs.renameSync = origRename; }
  assert.equal(ok, true);
  assert.equal(saves, 1, 'one write');
  assert.equal(s.countOn('a', '2026-11-28'), 1);
  assert.deepEqual(s.pendingList().map((p) => p.handOffId), ['ho-00000002']);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.lists.a.days['2026-11-28'], 1);
  assert.deepEqual(disk.pending.map((p) => p.handOffId), ['ho-00000002']);
  assert.equal(s.given('a', 'ho-00000002', 'not-a-day'), false);
});

test('restart (B): a stopped or errored report turn clears the entry and starts no reminder; a normal end starts one', async () => {
  const rig = reportRig();
  // stopped: the person presses Stop while the report turn runs
  const id = rig.mkHo();
  const turns = [];
  let gotRelease;
  setTestStreamer(async ({ agent, res, message, signal }) => {
    turns.push({ agent, message });
    res.writeHead(200, {});
    if (/^\[Hand-off finished\]/.test(message)) await new Promise((r) => { gotRelease = r; });
    res.write('data: [DONE]\n\n'); res.end();
  });
  await X.wakeAgent(rig.lead, '[Hand-off finished] "Docs"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: id });
  await flush();
  assert.equal(rig.pend().length, 1);
  const t = turnRegistry.get(rig.lead);
  assert.ok(t && t.abortController, 'the turn is registered with its abort controller');
  t.abortController.abort();
  gotRelease(); await flush(); await flush();
  assert.equal(turns.length, 1, 'a stopped turn starts no reminder');
  assert.deepEqual(rig.pend(), [], 'the entry is cleared');
  assert.equal(rig.st.wasNudged(rig.lead, id), false);
  // normal end: one reminder (the errored case is the test above)
  const id2 = rig.mkHo();
  await X.wakeAgent(rig.lead, '[Hand-off finished] "Docs"', null, { kind: 'hand_off_report', from: 'zz_worker', handOffReport: id2 });
  await flush();
  gotRelease(); await flush(); await flush();
  assert.equal(turns.length, 3, 'the report turn and one reminder');
  assert.deepEqual(rig.pend(), []);
  setTestStreamer(null);
});

test('restart (B): wakeAgent hands the reply callback ok false for a stopped turn, true for a normal end (every other reader of ok is none)', async () => {
  const rig = reportRig();
  const seen = [];
  let rel;
  setTestStreamer(async ({ res }) => { res.writeHead(200, {}); await new Promise((r) => { rel = r; }); res.write('data: [DONE]\n\n'); res.end(); });
  await X.wakeAgent(rig.lead, 'job notice', (text, ok) => seen.push(ok), { kind: 'job_notice', from: 'hub' });
  await flush(); turnRegistry.get(rig.lead).abortController.abort(); rel(); await flush(); await flush();
  await X.wakeAgent(rig.lead, 'job notice', (text, ok) => seen.push(ok), { kind: 'job_notice', from: 'hub' });
  await flush(); rel(); await flush(); await flush();
  assert.deepEqual(seen, [false, true]);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /if \(res && typeof res\.hubTurnEnded === 'function'\) \{ try \{ res\.hubTurnEnded\(!turnError && !stopped\);/);
  // resume-2: wakeAgent also passes { limit } (the plan's usage limit this turn hit) as a third argument; ok is still admitted && turnEndedOk
  assert.match(src, /reply\(chunks\.join\(''\), admitted && turnEndedOk, \{ limit: planLimit\.limit\(\) \}\)/);
  setTestStreamer(null);
});

test('restart: an entry older than maxAgeMs, or of a hand-off that no longer exists, is cleared with no turn', async () => {
  const rig = reportRig();
  const old = rig.mkHo(); const missing = 'ho-90ffffff';
  rig.st.addPending(rig.lead, old); rig.st.addPending(rig.lead, missing);
  const c0 = clock(); c0.add(25);   // 25 ms later on the pass's clock
  await X.resumeFollowUpNudges({ schedule: immediate(), maxAgeMs: 10, now: c0 }); await flush();
  assert.equal(rig.ev.turns.length, 0);
  assert.deepEqual(rig.pend(), []);
  // fresh enough, but missing
  rig.st.addPending(rig.lead, missing);
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  assert.equal(rig.ev.turns.length, 0);
  assert.deepEqual(rig.pend(), []);
  assert.equal(rig.st.wasNudged(rig.lead, missing), false);
  setTestStreamer(null);
});

test('restart: an undelivered report keeps its entry (the re-delivered report turn will remind), and so does the change being off', async () => {
  const rig = reportRig();
  const pending = rig.mkHo({}, 'pending'); const delivering = rig.mkHo({}, 'delivering'); const ok = rig.mkHo();
  for (const id of [pending, delivering, ok]) rig.st.addPending(rig.lead, id);
  flag = false;
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  flag = true;
  assert.equal(rig.ev.turns.length, 0, 'off: no turn');
  assert.equal(rig.pend().length, 3, 'off: nothing touched');
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  assert.equal(rig.ev.turns.length, 1, 'only the delivered one fires');
  assert.deepEqual(rig.pend().map((p) => p.handOffId), [pending, delivering], 'the undelivered ones stay');
  setTestStreamer(null);
});

test('restart: when the daily cap is reached the entry is cleared with no turn', async () => {
  const rig = reportRig({ cap: 2 });
  const day = today(rig.lead);
  while (rig.st.countOn(rig.lead, day) < 2) rig.st.countDay(rig.lead, day);
  const atCap = rig.st.countOn(rig.lead, day);
  const id = rig.mkHo(); rig.st.addPending(rig.lead, id);
  await X.resumeFollowUpNudges({ schedule: immediate() }); await flush();
  assert.equal(rig.ev.turns.length, 0);
  assert.deepEqual(rig.pend(), []);
  assert.equal(rig.st.countOn(rig.lead, day), atCap, 'not counted');
  setTestStreamer(null);
});

test('restart (D): a busy lead is re-checked every retryMs (well past the old tries*retryMs) and fires once idle, while another lead\'s entry is not held up; past maxAgeMs while busy it is dropped', async () => {
  const busy = reportRig();
  let release; busy.ev.hold = new Promise((r) => { release = r; });
  await X.startHubTurn(busy.lead, 'working', { origin: { kind: 'task', from: 'hub' } }); await flush();
  const other = reportRig();   // its own lead; the held turn above keeps running on its own closure
  const turns = [];
  setTestStreamer(async ({ agent, res, message }) => {   // serves both leads from here on
    turns.push({ agent, message });
    res.writeHead(200, {});
    res.write('data: [DONE]\n\n'); res.end();
  });
  const idB = busy.mkHo(); busy.st.addPending(busy.lead, idB);
  const idO = other.mkHo(); other.st.addPending(other.lead, idO);
  const sched = manual();
  const pass = X.resumeFollowUpNudges({ delayMs: 7, retryMs: 11, schedule: sched });
  assert.deepEqual(sched.waits(), [7]);
  await sched.tick(); await pass;
  assert.equal(turns.filter((t) => t.agent === other.lead).length, 1, 'the other lead is reminded at once');
  assert.deepEqual(other.pend(), []);
  assert.equal(busy.pend().length, 1, 'the busy lead\'s entry waits');
  assert.deepEqual(sched.waits(), [11], 'one re-check for the busy entry only');
  for (let i = 0; i < 30; i++) await sched.tick();   // far more than the old 10 tries
  assert.equal(busy.pend().length, 1, 'still owed after 30 re-checks');
  assert.equal(busy.st.wasNudged(busy.lead, idB), false);
  // the lead becomes idle: the next re-check gives the reminder
  busy.ev.hold = null; release(); await flush();
  await sched.tick();
  assert.equal(turns.filter((t) => t.agent === busy.lead && /^\[Follow-up list/.test(t.message)).length, 1);
  assert.deepEqual(busy.pend(), []);
  assert.equal(busy.st.wasNudged(busy.lead, idB), true);
  // an entry past maxAgeMs while the lead stays busy is dropped (with the age check on every re-check)
  const b2 = reportRig();
  let rel2; const hold2 = new Promise((r) => { rel2 = r; });
  setTestStreamer(async ({ res }) => { res.writeHead(200, {}); await hold2; res.write('data: [DONE]\n\n'); res.end(); });
  await X.startHubTurn(b2.lead, 'working', { origin: { kind: 'task', from: 'hub' } }); await flush();
  const id2 = b2.mkHo(); b2.st.addPending(b2.lead, id2);
  const s2 = manual();
  const lines = []; console.log = (...a) => { lines.push(a.join(' ')); };
  try {
    const c2 = clock(Date.now() + 1000);   // starts just after the entry's stamp: its age is about a second, never negative
    const p2 = X.resumeFollowUpNudges({ retryMs: 5, maxAgeMs: 60 * 1000, schedule: s2, now: c2 });
    await s2.tick(); await p2;
    assert.equal(b2.pend().length, 1, 'young enough: kept');
    c2.add(60 * 1000);   // past maxAgeMs on the pass's clock
    await s2.tick();
  } finally { console.log = origLog; }
  assert.deepEqual(b2.pend(), []);
  assert.equal(b2.st.wasNudged(b2.lead, id2), false);
  assert.ok(lines.some((l) => /dropped the pending reminder for .*too old/.test(l)));
  rel2(); await flush();
  setTestStreamer(null);
});

test('restart (D): the source has no tries cap, the defaults are 15 s / 60 s / 6 h, and an entry is never checked twice at once', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /function resumeFollowUpNudges\(\{ delayMs = 15000, retryMs = 60000, maxAgeMs = 6 \* 3600 \* 1000, schedule = null, now = Date\.now \} = \{\}\)/);
  assert.match(src, /if \(now\(\) - p\.at > maxAgeMs\) return drop\('too old'\);/, 'the age check reads the injected clock');
  assert.match(src, /const inFlight = new Set\(\);/);
  assert.match(src, /if \(inFlight\.has\(p\.handOffId\)\) return;/);
  assert.doesNotMatch(src, /tries = 10/);
});

test('restart (C): a report that is not delivered at the first check, then is recovered without any report turn, still gets one reminder at a later check', async () => {
  const rig = reportRig();
  const id = rig.mkHo({}, 'delivering'); rig.st.addPending(rig.lead, id);
  const sched = manual();
  const pass = X.resumeFollowUpNudges({ retryMs: 9, schedule: sched });
  await sched.tick(); await pass;
  assert.equal(rig.ev.turns.length, 0, 'not delivered yet');
  assert.equal(rig.pend().length, 1);
  assert.deepEqual(sched.waits(), [9], 'asked again later');
  await sched.tick();
  assert.equal(rig.ev.turns.length, 0, 'still not delivered');
  // hand-offs marks it delivered (alreadyDelivered: no new report turn)
  runner.items.get(id).report.state = 'delivered';
  await sched.tick();
  assert.equal(rig.ev.turns.length, 1, 'one reminder');
  assert.match(rig.ev.turns[0].message, /^\[Follow-up list: started by the hub/);
  assert.deepEqual(rig.pend(), []);
  assert.deepEqual(sched.waits(), [], 'no further re-check');
  await sched.tick();
  assert.equal(rig.ev.turns.length, 1, 'never twice');
  // a report that never gets delivered is dropped when the entry is too old
  const old = rig.mkHo({}, 'pending'); rig.st.addPending(rig.lead, old);
  const s2 = manual();
  const c2 = clock(Date.now() + 1000);
  const p2 = X.resumeFollowUpNudges({ retryMs: 5, maxAgeMs: 60 * 1000, schedule: s2, now: c2 });
  await s2.tick(); await p2;
  assert.equal(rig.pend().length, 1, 'young enough: kept');
  c2.add(60 * 1000);   // past maxAgeMs on the pass's clock
  await s2.tick();
  assert.deepEqual(rig.pend(), []);
  assert.equal(rig.ev.turns.length, 1);
  setTestStreamer(null);
});

test('restart: the wiring pins: the report turn adds the entry at admission and a failed one removes it; followUpNudge clears it in a finally; resume is exported', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /admitted = true; if \(handOff\) handOffHook\('started', handOff, null, agentName\); if \(reportRec\) \{ try \{ if \(followUpsOffered\(reportRec\.caller, 0\)\) followUpStore\(\)\.addPending\(reportRec\.caller, reportRec\.id\);/);
  assert.match(src, /onReply = \(text, ok\) => \{\n\s+if \(ok === true\) followUpNudge\(rec\);\n\s+else \{ try \{ followUpStore\(\)\.removePending\(rec\.caller, rec\.id\);/);
  assert.match(src, /if \(!store\.given\(lead, record\.id, day\)\) retryFollowUpSave\(/);
  assert.match(src, /await followUpNudgeBody\(record, resume\);\n  \} finally \{[\s\S]*?try \{ if \(record && record\.id && record\.caller\) followUpStore\(\)\.removePending\(record\.caller, record\.id\);/);
  assert.equal(typeof sdkChat.resumeFollowUpNudges, 'function');
  assert.equal(X.resumeFollowUpNudges, sdkChat.resumeFollowUpNudges);
});

test('start-up resumes owed reminders right after the hand-off runner starts (server.js), and never stops the start-up', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const runner = src.indexOf("try { require('./lib/sdk-chat').getHandOffRunner().start(); }");
  const resume = src.indexOf("try { require('./lib/sdk-chat').resumeFollowUpNudges(); } catch (e) { console.error('[follow-ups] could not resume reminders:', e.message); }");
  assert.ok(runner > 0, 'the hand-off runner start');
  assert.ok(resume > runner, 'the reminders resume after the runner has re-read its hand-offs');
});

test('a given reminder whose save fails is written again until it is on disk: after a reload one reminder and one day count, never the old owed entry', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'followups.json');
  const s = fu.createFollowUps({ file, now: () => T0 });
  s.add('lead', { text: 'Write the notes' });
  assert.equal(s.addPending('lead', 'ho-a1'), true);
  assert.equal(s.markNudged('lead', 'ho-a1'), true);
  const realRename = fs.renameSync;
  let failing = 2;
  fs.renameSync = function (...a) { if (failing > 0) { failing--; throw new Error('ENOSPC: no space left on device'); } return realRename.apply(this, a); };
  const waits = [];
  try {
    assert.equal(s.given('lead', 'ho-a1', '2026-11-20'), false, 'the first write fails');
    X.retryFollowUpSave(s, 'lead ho-a1', { ms: 7, later: (fn, ms) => { waits.push(ms); fn(); } });
  } finally { fs.renameSync = realRename; }
  assert.deepEqual(waits, [7, 7], 'tried again until the write went through (one more failure, then saved)');
  const fresh = fu.createFollowUps({ file, now: () => T0 });
  assert.deepEqual(fresh.pendingList(), [], 'the owed entry is gone on disk');
  assert.equal(fresh.countOn('lead', '2026-11-20'), 1, 'the day counted once');
  assert.equal(fresh.wasNudged('lead', 'ho-a1'), true);
});

test('retryFollowUpSave gives up after its tries and never throws; followUpNudgeBody retries when given() fails', () => {
  let n = 0;
  const store = { flush: () => { n++; if (n === 2) throw new Error('boom'); return false; } };
  assert.doesNotThrow(() => X.retryFollowUpSave(store, 'x', { left: 3, ms: 1, later: (fn) => fn() }));
  assert.equal(n, 3, 'three tries, a throw counts as a failed one');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /if \(!store\.given\(lead, record\.id, day\)\) retryFollowUpSave\(store, `\$\{lead\} \$\{record\.id\}`\);/);
});

test('a given reminder whose save failed is written at an orderly shutdown before the first retry: after a reload no owed entry and one day count', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'followups.json');
  const s = fu.createFollowUps({ file, now: () => T0 });
  s.add('lead', { text: 'Write the notes' });
  s.addPending('lead', 'ho-b1');
  s.markNudged('lead', 'ho-b1');
  const realRename = fs.renameSync;
  let failing = 1;
  fs.renameSync = function (...a) { if (failing > 0) { failing--; throw new Error('ENOSPC: no space left on device'); } return realRename.apply(this, a); };
  const timers = [];
  try {
    assert.equal(s.given('lead', 'ho-b1', '2026-11-20'), false, 'the write fails');
    X.retryFollowUpSave(s, 'lead ho-b1', { ms: 30000, later: (fn) => timers.push(fn) });   // the first retry has not run yet
    assert.equal(typeof sdkChat.flushFollowUps, 'function', 'the public export gracefulShutdown calls');
    assert.equal(sdkChat.flushFollowUps(), true, 'the shutdown writes it (the disk has room again)');
  } finally { fs.renameSync = realRename; }
  const fresh = fu.createFollowUps({ file, now: () => T0 });
  assert.deepEqual(fresh.pendingList(), [], 'no owed entry on disk');
  assert.equal(fresh.countOn('lead', '2026-11-20'), 1, 'the day counted once');
  timers.forEach((fn) => fn());   // the retry that was waiting finds nothing owed and writes nothing more
  assert.equal(sdkChat.flushFollowUps(), true, 'nothing owed any more');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const exitAt = src.indexOf('process.exit(code);');
  const flushAt = src.indexOf("try { require('./lib/sdk-chat').flushFollowUps(); } catch {}");
  assert.ok(flushAt > 0 && flushAt < exitAt, 'gracefulShutdown writes the follow-up list before the exit');
});
