'use strict';
// Level "work" on the owning side: the ALLOW list, serve, the six box tools (fake link box), the knowledge copy, 'full' refused,
// Docker missing and the 'files' removal step. No Docker, no network, nothing outside temp folders.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('net-work-level-iso-');
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([{ name: 'kim', model: 'ollama/test-model', category: 'specialist', box: 'bx-kim' }]));
const L = (p) => require(path.join(ISO.lib, p));
const rules = L('net/rules');
const work = L('net/work-tools');
const { createServe } = L('net/msg/serve');
const toolPolicy = L('tool-policy');
const tw = L('temporal-workers');
const sdk = L('sdk-chat');

const WORK = ['link_bash', 'link_read', 'link_write', 'link_edit', 'link_glob', 'link_grep'];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nwl-'));

// a fake link box: a map of files, records the calls
function fakeBox(files = {}) {
  const calls = [];
  const box = {
    calls, files, avail: true, ensured: [], removed: [],
    available: async () => box.avail,
    ensure: async (id, o) => { box.ensured.push({ id, o }); return { name: 'mm-link-' + id }; },
    remove: async (id) => { box.removed.push(id); },
    exec: async (id, argv, o = {}) => {
      calls.push({ id, argv, o });
      if (argv[0] === 'cat') { const f = files[argv[2]]; return f === undefined ? { stdout: '', stderr: 'cat: no such file', code: 1 } : { stdout: f, stderr: '', code: 0 }; }
      if (argv[0] === 'sh' && argv[1] === '-c' && /cat > /.test(argv[2])) { files[argv[4]] = o.input; return { stdout: '', stderr: '', code: 0 }; }
      return { stdout: 'ran', stderr: '', code: 0 };
    },
  };
  return box;
}
const tools = (box, access = () => ({ ok: true })) => Object.fromEntries(work.workTools({ linkId: 'link-abc123', box, access }).map((t) => [t.name, t.handler]));

test('ALLOW.work is exactly the six tools; a work net is accepted; decide() allows those for role remote at work and nothing else', () => {
  assert.deepStrictEqual(rules.allowedTools('work'), WORK);
  assert.equal(rules.normalizeNet({ linkId: 'l1', level: 'work' }).ok, true);
  const v = tw.createVirtual({ parent: 'kim', model: 'ollama/test-model', toolScope: 'none', kind: 'module-turn', moduleTurn: { moduleId: 'net', system: 's', tools: [] }, net: { linkId: 'lnk1', level: 'work' } });
  const look = tw.createVirtual({ parent: 'kim', model: 'ollama/test-model', toolScope: 'none', kind: 'module-turn', moduleTurn: { moduleId: 'net', system: 's', tools: [] }, net: { linkId: 'lnk1', level: 'look' } });
  try {
    const rec = (x) => ({ name: x.id, category: 'worker', moduleTurn: true, netTurn: true });
    for (const t of WORK) assert.equal(toolPolicy.decide({ agent: rec(v), tool: t, input: {} }).decision, 'allow', t);
    assert.equal(toolPolicy.decide({ agent: rec(v), tool: 'mcp__agent-hub__link_bash', input: {} }).decision, 'allow');
    for (const t of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'consult_agent', 'hand_off', 'link_bash2']) {
      assert.equal(toolPolicy.decide({ agent: rec(v), tool: t, input: { command: 'ls' }, allowances: { has: () => true }, rootGranted: true }).decision, 'deny', t);
    }
    assert.equal(toolPolicy.decide({ agent: rec(look), tool: 'link_bash', input: {} }).decision, 'deny', 'look level has no bash');
  } finally { tw.releaseVirtual(v.id); tw.releaseVirtual(look.id); }
});

test('serve: a work share is no longer refused, the net is level work, the card says work', async () => {
  const LINK = 'link-one'; const started = [];
  const shares = { getLink: () => ({ id: LINK, state: 'active', userId: 'u1' }), shareFor: (id, a) => (a === 'alpha' ? { agent: a, level: 'work', id: 'sh1', knowledge: 'persona' } : null), sharesOf: () => ({ agents: [{ agent: 'alpha' }] }) };
  const tasks = { async start(o) { started.push(o); return { taskId: 'tk_' + crypto.randomBytes(12).toString('hex'), state: 'working' }; } };
  const journal = { putRoute() {}, get: () => ({ generation: 1 }), getRoute: () => null, putContext() {}, hasContext: () => false };
  const serve = createServe({ linkId: LINK, kind: 'install', shares, rules, tasks, journal, getAgent: (name) => ({ name, displayName: 'Alpha', blurb: 'x' }), bootId: 'b1' });
  const list = await serve.agentsList({});
  assert.equal(list.result.agents[0].card.x_maestro.level, 'work');
  const r = await serve.sendMessage({ message: { messageId: 'a'.repeat(32), role: 'ROLE_USER', parts: [{ text: 'hi' }] }, metadata: { agent: 'alpha', caller: 'bob' } }, {});
  assert.notDeepEqual(r, { error: 'denied' });
  assert.equal(started.length, 1);
  assert.equal(started[0].net.level, 'work');
});

test('paths: outside /work and /knowledge refused; leading "-" refused; NUL refused; /knowledge is read-only; .. cannot climb out', async () => {
  const box = fakeBox({ '/work/a.txt': 'hello', '/knowledge/k.txt': 'k' });
  const t = tools(box);
  assert.match(await t.link_read({ path: '/etc/passwd' }), /not allowed/);
  assert.match(await t.link_read({ path: '/workx/a' }), /not allowed/);
  assert.match(await t.link_read({ path: '../etc/passwd' }), /not allowed/);
  assert.match(await t.link_read({ path: '/work/../etc/passwd' }), /not allowed/);
  assert.match(await t.link_read({ path: '-x' }), /not allowed/);
  assert.match(await t.link_read({ path: '-rf' }), /not allowed/);
  assert.match(await t.link_grep({ pattern: 'x', path: '/etc' }), /not allowed/);
  assert.match(await t.link_glob({ pattern: '*', path: '/' }), /not allowed/);
  assert.match(await t.link_read({ path: '/work/a\0b' }), /not allowed/);
  assert.match(await t.link_write({ path: '/knowledge/k.txt', content: 'x' }), /read-only/);
  assert.equal(box.calls.length, 0, 'nothing reached the box');
  assert.equal(await t.link_read({ path: 'a.txt' }), 'hello', 'relative = under /work');
  assert.deepEqual(box.calls[0].argv, ['cat', '--', '/work/a.txt']);
  assert.equal(await t.link_read({ path: '/knowledge/k.txt' }), 'k');
});

test('tools build their box commands; write sends content on stdin; bash is capped and bounded', async () => {
  const box = fakeBox();
  const t = tools(box);
  await t.link_bash({ command: 'ls', timeoutSec: 9999 });
  assert.deepEqual(box.calls[0].argv, ['sh', '-c', 'umask 000; eval "$1"', 'sh', 'ls']);
  assert.equal(box.calls[0].o.timeoutMs, 600000);
  assert.equal(await t.link_write({ path: 'd/n.txt', content: 'body' }), 'Wrote /work/d/n.txt');
  assert.deepEqual(box.calls[1].argv, ['sh', '-c', 'umask 000; mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', '/work/d/n.txt']);
  assert.equal(box.calls[1].o.input, 'body');
  await t.link_grep({ pattern: '-v', path: 'src' });
  assert.deepEqual(box.calls[2].argv, ['grep', '-rn', '--max-count=200', '-e', '-v', '--', '/work/src']);
  const big = fakeBox(); big.exec = async () => ({ stdout: 'x'.repeat(200000), stderr: '', code: 0 });
  assert.ok((await tools(big).link_bash({ command: 'yes' })).length < 66000);
});

test('link_edit: one match edits via the box, several or none are refused', async () => {
  const box = fakeBox({ '/work/f': 'aa bb aa', '/work/g': 'one two' });
  const t = tools(box);
  assert.match(await t.link_edit({ path: 'f', old: 'aa', new: 'cc' }), /occurs 2 times/);
  assert.equal(box.files['/work/f'], 'aa bb aa');
  assert.match(await t.link_edit({ path: 'g', old: 'zzz', new: 'y' }), /not found/);
  assert.match(await t.link_edit({ path: 'g', old: 'two', new: '2' }), /Edited/);
  assert.equal(box.files['/work/g'], 'one 2');
});

test('the share is checked live before each call: a refusal comes back and the box is not reached', async () => {
  const box = fakeBox({ '/work/a': 'x' });
  let on = true;
  const t = tools(box, () => (on ? { ok: true } : { refusal: 'Error: this link can no longer use this agent.' }));
  assert.equal(await t.link_read({ path: 'a' }), 'x');
  on = false;
  for (const call of [() => t.link_bash({ command: 'ls' }), () => t.link_read({ path: 'a' }), () => t.link_write({ path: 'a', content: 'y' }), () => t.link_edit({ path: 'a', old: 'x', new: 'y' }), () => t.link_glob({ pattern: '*' }), () => t.link_grep({ pattern: 'x' })]) {
    assert.match(await call(), /no longer use/);
  }
  assert.equal(box.calls.length, 1);
  assert.match(await tools(box, () => { throw new Error('boom'); }).link_read({ path: 'a' }), /no longer use/, 'an access error fails closed');
});

test('the knowledge copy: a set is copied without links, a symlink refuses the task, persona has none, full is refused; cleanup removes it', () => {
  const data = tmp(); const src = tmp();
  fs.writeFileSync(path.join(src, 'a.md'), 'A'); fs.mkdirSync(path.join(src, 'dir')); fs.writeFileSync(path.join(src, 'dir', 'b.md'), 'B');
  const share = { knowledgeSet: [path.join(src, 'a.md'), path.join(src, 'dir')] };
  const k = work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_1', share, knowledge: 'set', dataDir: data });
  assert.equal(path.basename(k.dir), 'knowledge-tk-1');
  assert.equal(fs.readFileSync(path.join(k.dir, '1-a.md'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(k.dir, '2-dir', 'b.md'), 'utf8'), 'B');
  work.removeKnowledge(k.dir, 'link-abc123', data);
  assert.equal(fs.existsSync(k.dir), false);
  // a link inside a shared folder
  fs.symlinkSync('/etc/hostname', path.join(src, 'dir', 'evil'));
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_2', share, knowledge: 'set', dataDir: data }), /link/);
  assert.equal(fs.existsSync(path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-2')), false, 'a refused copy is removed');
  // a shared item that is itself a link
  fs.symlinkSync(path.join(src, 'a.md'), path.join(src, 'ln.md'));
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_3', share: { knowledgeSet: [path.join(src, 'ln.md')] }, knowledge: 'set', dataDir: data }), /link/);
  assert.deepEqual(work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_4', share, knowledge: 'persona', dataDir: data }), { dir: null });
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_5', share, knowledge: 'full', dataDir: data }), (e) => e.code === 'work_full_knowledge');
  // cleanup never removes a folder that is not a knowledge-* child of the link
  fs.mkdirSync(path.join(data, 'net', 'links', 'link-abc123', 'files'), { recursive: true });
  work.removeKnowledge(path.join(data, 'net', 'links', 'link-abc123', 'files'), 'link-abc123', data);
  assert.ok(fs.existsSync(path.join(data, 'net', 'links', 'link-abc123', 'files')));
});

test('startWork: full + work is refused, Docker missing gives work_unavailable, a good start ensures the box with the knowledge dir and cleans up', async () => {
  const box = fakeBox(); work.setBoxForTests(box);
  const data = tmp(); const src = tmp(); fs.writeFileSync(path.join(src, 'a.md'), 'A');
  const share = { level: 'work', knowledge: 'set', knowledgeSet: [path.join(src, 'a.md')] };
  try {
    await assert.rejects(work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_9', knowledge: 'full' }, share, access: () => ({ ok: true }), dataDir: data }), (e) => e.code === 'work_full_knowledge');
    box.avail = false;
    await assert.rejects(work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_9', knowledge: 'set' }, share, access: () => ({ ok: true }), dataDir: data }), (e) => e.code === 'work_unavailable');
    assert.equal(box.ensured.length, 0);
    box.avail = true;
    const w = await work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_9', knowledge: 'set' }, share, access: () => ({ ok: true }), dataDir: data });
    assert.deepEqual(w.tools.map((x) => x.name), WORK);
    assert.equal(box.ensured[0].id, 'link-abc123');
    assert.equal(box.ensured[0].o.knowledgeDir, path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-9'));
    assert.ok(fs.existsSync(box.ensured[0].o.knowledgeDir));
    w.cleanup();
    assert.equal(fs.existsSync(box.ensured[0].o.knowledgeDir), false);
    // a box that cannot start: no copy is left behind
    box.ensure = async () => { throw new Error('docker said no'); };
    await assert.rejects(work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_10', knowledge: 'set' }, share, access: () => ({ ok: true }), dataDir: data }), (e) => e.code === 'work_unavailable');
    assert.equal(fs.existsSync(path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-10')), false);
  } finally { work.setBoxForTests(null); }
});

test('runNetTurn at level work: Docker missing fails with work_unavailable and the words; the model never starts', async () => {
  const box = fakeBox(); box.avail = false; work.setBoxForTests(box);
  try {
    await assert.rejects(sdk.runNetTurn({ agent: 'kim', net: { linkId: 'link-abc123', level: 'work', knowledge: 'persona', caller: 'sam', taskId: 'tk_1' }, share: { level: 'work', knowledge: 'persona', model: 'ollama/test-model' }, message: 'do it' }), (e) => e.code === 'work_unavailable');
    assert.equal(rules.REFUSALS.work_unavailable, 'Work needs Docker on this computer.');
  } finally { work.setBoxForTests(null); }
});

test('removal step "files": the box is removed, then data/net/links/<id> and nothing else; a link folder that is a symlink out is refused', async () => {
  const box = fakeBox(); work.setBoxForTests(box);
  const data = tmp();
  try {
    const dir = path.join(data, 'net', 'links', 'link-abc123');
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true }); fs.writeFileSync(path.join(dir, 'files', 'x'), 'x');
    fs.mkdirSync(path.join(data, 'net', 'links', 'other-link'), { recursive: true });
    await work.removeLinkFiles('link-abc123', data);
    assert.deepEqual(box.removed, ['link-abc123']);
    assert.deepEqual(box.calls[0].argv, ['sh', '-c', 'find /work -mindepth 1 -delete'], 'the box empties /work first');
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(path.join(data, 'net', 'links', 'other-link')), true);
    await work.removeLinkFiles('link-abc123', data);   // idempotent; the box is removed again though the folder is gone
    assert.deepEqual(box.removed, ['link-abc123', 'link-abc123']);
    const outside = tmp(); fs.writeFileSync(path.join(outside, 'keep'), 'k');
    fs.symlinkSync(outside, path.join(data, 'net', 'links', 'link-evil123'));
    await assert.rejects(work.removeLinkFiles('link-evil123', data), /refusing/);
    assert.ok(fs.existsSync(path.join(outside, 'keep')));
    await assert.rejects(work.removeLinkFiles('../x', data), /bad link id/);
    assert.ok(L('net/removal').stepNames().includes('files'), "the 'files' step is registered");
  } finally { work.setBoxForTests(null); }
});

test('removal step "files": box exec, then box remove, then the host folder; the box is removed even with no folder; a host delete failure throws', async () => {
  const order = []; const box = fakeBox();
  const ex = box.exec; box.exec = async (...a) => { order.push('exec'); return ex(...a); };
  const rm = box.remove; box.remove = async (...a) => { order.push('remove'); order.push(fs.existsSync(dir) ? 'folder-still-there' : 'folder-gone'); return rm(...a); };
  work.setBoxForTests(box);
  const data = tmp(); const dir = path.join(data, 'net', 'links', 'link-abc123');
  try {
    await work.removeLinkFiles('link-nofolder1', data);   // no folder at all
    assert.deepEqual(order.filter((x) => x !== 'folder-gone'), ['exec', 'remove']);
    assert.deepEqual(box.removed, ['link-nofolder1']);
    order.length = 0;
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    await work.removeLinkFiles('link-abc123', data);
    assert.deepEqual(order, ['exec', 'remove', 'folder-still-there']);
    assert.equal(fs.existsSync(dir), false);
    if (process.getuid && process.getuid() !== 0) {   // the hub cannot delete a file: the step throws so it is retried
      fs.mkdirSync(path.join(dir, 'files'), { recursive: true }); fs.writeFileSync(path.join(dir, 'files', 'x'), 'x');
      fs.chmodSync(path.join(dir, 'files'), 0o500);
      try { await assert.rejects(work.removeLinkFiles('link-abc123', data)); }
      finally { fs.chmodSync(path.join(dir, 'files'), 0o700); }
    }
  } finally { work.setBoxForTests(null); }
});
