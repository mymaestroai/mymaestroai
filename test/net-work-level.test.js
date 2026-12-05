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
    calls, files, avail: true, started: [], ended: [], removed: [], endFails: 0,
    available: async () => box.avail,
    tagOf: (t) => require('node:crypto').createHash('sha256').update(String(t)).digest('hex').slice(0, 12),
    startTask: async (id, tag, o) => { box.started.push({ id, tag, o }); return { name: `mm-link-${id}-${tag}` }; },
    endTask: async (name) => { if (box.endFails > 0) { box.endFails--; throw new Error('rm failed'); } box.ended.push(name); },
    removeLink: async (id) => { box.removed.push(id); if (box.removeFails) throw new Error('rm failed'); },
    exec: async (id, argv, o = {}) => {
      calls.push({ id, argv, o });
      if (box.order) box.order.push('exec');
      if (argv[0] === 'cat') { const f = files[argv[2]]; return f === undefined ? { stdout: '', stderr: 'cat: no such file', code: 1 } : { stdout: f, stderr: '', code: 0 }; }
      if (argv[0] === 'sh' && argv[1] === '-c' && /cat > /.test(argv[2])) { files[argv[4]] = o.input; return { stdout: '', stderr: '', code: 0 }; }
      return { stdout: 'ran', stderr: '', code: 0 };
    },
  };
  return box;
}
const tools = (box, access = () => ({ ok: true })) => Object.fromEntries(work.workTools({ name: 'mm-link-link-abc123-abcd1234', linkId: 'link-abc123', box, access }).map((t) => [t.name, t.handler]));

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
  const realCopy = fs.openSync; let copies = 0;   // a copy is now by descriptor: count the files opened for writing
  fs.openSync = (...a) => { if (a[1] === 'wx') copies++; return realCopy(...a); };
  try {
    assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_2', share, knowledge: 'set', dataDir: data }), /link/);
    assert.equal(copies, 0, 'the walk refused the nested symlink before anything was copied');
    assert.equal(fs.existsSync(path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-2')), false, 'nothing was created');
    // a nested protected file (.env)
    fs.rmSync(path.join(src, 'dir', 'evil'));
    fs.writeFileSync(path.join(src, 'dir', '.env'), 'SECRET=1');
    assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_2b', share, knowledge: 'set', dataDir: data }), /protected/);
    assert.equal(copies, 0);
    fs.rmSync(path.join(src, 'dir', '.env'));
    // more than 64 entries, not truncated
    const many = Array.from({ length: 65 }, (_, i) => path.join(src, 'a.md') + (i ? '' : ''));
    assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_2c', share: { knowledgeSet: many }, knowledge: 'set', dataDir: data }), /more than 64/);
    assert.equal(copies, 0);
    // a size over the limit (sparse file, 201 MB)
    const bigDir = tmp(); const bf = path.join(bigDir, 'big.bin'); fs.closeSync(fs.openSync(bf, 'w')); fs.truncateSync(bf, 201 * 1024 * 1024);
    assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_2d', share: { knowledgeSet: [bf] }, knowledge: 'set', dataDir: data }), /too large/);
    assert.equal(copies, 0);
    // a good copy does copy file by file
    const good = work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_2e', share, knowledge: 'set', dataDir: data });
    assert.equal(copies, 2); work.removeKnowledge(good.dir, 'link-abc123', data);
  } finally { fs.openSync = realCopy; }
  fs.symlinkSync('/etc/hostname', path.join(src, 'dir', 'evil'));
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
    assert.equal(box.started.length, 0);
    box.avail = true;
    const w = await work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_9', knowledge: 'set' }, share, access: () => ({ ok: true }), dataDir: data });
    assert.deepEqual(w.tools.map((x) => x.name), WORK);
    assert.equal(box.started[0].id, 'link-abc123');
    assert.match(box.started[0].tag, /^[a-z0-9]{8,16}$/);
    assert.equal(box.started[0].o.knowledgeDir, path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-9'));
    assert.ok(fs.existsSync(box.started[0].o.knowledgeDir));
    await w.cleanup(); await w.cleanup();
    assert.deepEqual(box.ended, [w.name], 'ended once, however often cleanup runs');
    assert.equal(fs.existsSync(box.started[0].o.knowledgeDir), false);
    // endTask fails once: retried once and still done; fails twice: logged, no throw, copy still removed
    box.endFails = 1; const w2 = await work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_11', knowledge: 'set' }, share, access: () => ({ ok: true }), dataDir: data });
    await w2.cleanup(); assert.deepEqual(box.ended.at(-1), w2.name);
    box.endFails = 2; const w3 = await work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_12', knowledge: 'set' }, share, access: () => ({ ok: true }), dataDir: data });
    const errs = []; const oe = console.error; console.error = (m) => errs.push(m);
    try { await w3.cleanup(); } finally { console.error = oe; }
    assert.match(errs.join(), /could not be removed/);
    assert.equal(fs.existsSync(path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-12')), false);
    // a refusal by the share ends the box at once
    let on = true; const w4 = await work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_13', knowledge: 'persona' }, share, access: () => (on ? { ok: true } : { refusal: 'Error: gone' }), dataDir: data });
    on = false; const before = box.ended.length;
    assert.match(await Object.fromEntries(w4.tools.map((t) => [t.name, t.handler])).link_bash({ command: 'ls' }), /gone/);
    await w4.cleanup(); assert.equal(box.ended.length, before + 1);
    // a box that cannot start: no copy is left behind
    box.startTask = async () => { throw new Error('docker said no'); };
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

test('runNetTurn ends the task container on completed, failed, aborted and refused-by-share paths', async () => {
  const net = { linkId: 'link-abc123', level: 'work', knowledge: 'persona', caller: 'sam', taskId: 'tk_end' };
  const share = { level: 'work', knowledge: 'persona', model: 'ollama/test-model' };
  const run = async (box, opts = {}) => { work.setBoxForTests(box); try { return await sdk.runNetTurn({ agent: 'kim', net, share, message: 'do it', ...opts }); } finally { work.setBoxForTests(null); } };
  // aborted before the model starts
  const ac = new AbortController(); ac.abort();
  const b1 = fakeBox();
  await assert.rejects(run(b1, { signal: ac.signal }), (e) => e.code === 'cancelled');
  assert.equal(b1.started.length, 0, 'aborted before anything started: no container was made');
  // failed: the model call fails (no model server in the test), still ended
  const b2 = fakeBox();
  await assert.rejects(run(b2));
  assert.equal(b2.started.length, 1); assert.equal(b2.ended.length, 1, 'failed: ended');
  // aborted while running
  const ac2 = new AbortController(); const b3 = fakeBox();
  const p = run(b3, { signal: ac2.signal }); setTimeout(() => ac2.abort(), 5);
  await p.catch(() => {});
  assert.equal(b3.ended.length, 1, 'aborted mid-turn: ended once');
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
    assert.equal(box.calls.length, 0, 'nothing is run inside a box any more');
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

test('removal step "files": the containers are removed first, then the host folder; a container rm failure throws and keeps the folder', async () => {
  const order = []; const box = fakeBox();
  const rm = box.removeLink; box.removeLink = async (...a) => { order.push(fs.existsSync(dir) ? 'folder-still-there' : 'folder-gone'); order.push('removeLink'); return rm(...a); };
  work.setBoxForTests(box);
  const data = tmp(); const dir = path.join(data, 'net', 'links', 'link-abc123');
  try {
    await work.removeLinkFiles('link-nofolder1', data);   // no folder at all: the containers are still removed
    assert.deepEqual(box.removed, ['link-nofolder1']);
    order.length = 0;
    fs.mkdirSync(path.join(dir, 'knowledge-x'), { recursive: true });
    await work.removeLinkFiles('link-abc123', data);
    assert.deepEqual(order, ['folder-still-there', 'removeLink']);
    assert.equal(fs.existsSync(dir), false);
    fs.mkdirSync(path.join(dir, 'knowledge-x'), { recursive: true });
    box.removeFails = true;
    await assert.rejects(work.removeLinkFiles('link-abc123', data), /rm failed/);
    assert.equal(fs.existsSync(dir), true, 'the folder stays so the step is retried');
  } finally { work.setBoxForTests(null); }
});

test('knowledge copy: a file behind a symlinked PARENT folder is refused (real path outside the shared roots)', () => {
  const data = tmp(); const src = tmp(); const out = tmp();
  fs.writeFileSync(path.join(out, 'secret.txt'), 'S');
  fs.mkdirSync(path.join(src, 'dir')); fs.writeFileSync(path.join(src, 'dir', 'ok.md'), 'ok');
  // the shared item is the folder; a nested folder is a symlink to elsewhere, but the file inside it is a regular file
  fs.symlinkSync(out, path.join(src, 'dir', 'sub'));
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_p1', share: { knowledgeSet: [path.join(src, 'dir')] }, knowledge: 'set', dataDir: data }), /link/);
  // the walk itself (called on the file path through the symlinked parent) refuses on the real path
  const rules = require('../lib/net/rules'); const plan = [];
  const roots = [fs.realpathSync.native(path.join(src, 'dir'))];
  assert.throws(() => work.walkKnowledge(path.join(src, 'dir', 'sub', 'secret.txt'), 'x', plan, { dataDir: data, linkRoot: null }, rules, { files: 0, bytes: 0, nodes: 0, roots }), /outside the shared/);
  assert.equal(plan.length, 0);
});

test('knowledge copy: a file swapped for a symlink after the walk is refused and nothing of it is copied', () => {
  const data = tmp(); const src = tmp(); const out = tmp();
  fs.writeFileSync(path.join(out, 'secret.txt'), 'SECRET'); fs.writeFileSync(path.join(src, 'a.md'), 'A');
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_s1', share: { knowledgeSet: [path.join(src, 'a.md')] }, knowledge: 'set', dataDir: data },
    { beforeCopy: (e) => { fs.rmSync(e.src); fs.symlinkSync(path.join(out, 'secret.txt'), e.src); } }), /changed while/);
  assert.equal(fs.existsSync(path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-s1')), false);
  // a different regular file in its place (other inode) is refused too
  fs.rmSync(path.join(src, 'a.md')); fs.writeFileSync(path.join(src, 'a.md'), 'A');
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_s2', share: { knowledgeSet: [path.join(src, 'a.md')] }, knowledge: 'set', dataDir: data },
    { beforeCopy: (e) => { fs.writeFileSync(e.src + '.n', 'B'); fs.renameSync(e.src + '.n', e.src); } }), /changed while/);
  // and the copy step called directly refuses a symlink
  const st = fs.lstatSync(path.join(src, 'a.md'));
  fs.rmSync(path.join(src, 'a.md')); fs.symlinkSync(path.join(out, 'secret.txt'), path.join(src, 'a.md'));
  assert.throws(() => work.copyEntry({ src: path.join(src, 'a.md'), size: st.size, dev: st.dev, ino: st.ino }, path.join(out, 'copy')), /changed while/);
  assert.equal(fs.existsSync(path.join(out, 'copy')), false);
});

test('knowledge copy: folders count toward the 2000-node limit; a copied file is 0444', () => {
  const data = tmp(); const src = tmp();
  fs.writeFileSync(path.join(src, 'f.md'), 'F');
  const k = work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_m1', share: { knowledgeSet: [path.join(src, 'f.md')] }, knowledge: 'set', dataDir: data });
  assert.equal(fs.statSync(path.join(k.dir, '1-f.md')).mode & 0o777, 0o444);
  work.removeKnowledge(k.dir, 'link-abc123', data);
  const big = path.join(src, 'many'); fs.mkdirSync(big);
  for (let i = 0; i < 2001; i++) fs.mkdirSync(path.join(big, 'd' + i));   // no files at all: only folders
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_m2', share: { knowledgeSet: [big] }, knowledge: 'set', dataDir: data }), /too large/);
});

test('a work box that could not be removed twice is handed to keepPending', async () => {
  const kept = [];
  const box = { endTask: async () => { throw new Error('stuck'); }, keepPending: (n) => kept.push(n), available: async () => true, tagOf: () => 'abcd1234', startTask: async () => ({ name: 'mm-link-abcd0123-link-abc123-abcd1234' }), exec: async () => ({ stdout: '', stderr: '', code: 0 }) };
  work.setBoxForTests(box);
  try {
    const w = await work.startWork({ net: { linkId: 'link-abc123', taskId: 'tk_x', knowledge: 'persona' }, share: {}, access: () => ({ ok: true }), dataDir: tmp() });
    const err = console.error; console.error = () => {};
    try { await w.cleanup(); } finally { console.error = err; }
    assert.deepEqual(kept, ['mm-link-abcd0123-link-abc123-abcd1234']);
  } finally { work.setBoxForTests(null); }
});

test('knowledge copy: a hard-linked file is refused at the walk and on the opened descriptor', () => {
  const data = tmp(); const src = tmp(); const out = tmp();
  fs.writeFileSync(path.join(src, 'a.md'), 'A');
  fs.linkSync(path.join(src, 'a.md'), path.join(out, 'other-name'));
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_h1', share: { knowledgeSet: [path.join(src, 'a.md')] }, knowledge: 'set', dataDir: data }), /several names \(hard links\)/);
  // linked only after the walk: the descriptor's own nlink catches it
  fs.rmSync(path.join(out, 'other-name'));
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_h2', share: { knowledgeSet: [path.join(src, 'a.md')] }, knowledge: 'set', dataDir: data },
    { beforeCopy: (e) => { fs.linkSync(e.src, path.join(out, 'late-name')); } }), /several names \(hard links\)/);
  assert.equal(fs.existsSync(path.join(data, 'net', 'links', 'link-abc123', 'knowledge-tk-h2')), false);
});

test('knowledge copy: a same-size rewrite after the walk (mtime or ctime moved) is refused', () => {
  const data = tmp(); const src = tmp();
  fs.writeFileSync(path.join(src, 'a.md'), 'AAAA');
  assert.throws(() => work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_c1', share: { knowledgeSet: [path.join(src, 'a.md')] }, knowledge: 'set', dataDir: data },
    { beforeCopy: (e) => { const t = new Date(Date.now() + 5000); fs.writeFileSync(e.src, 'BBBB'); fs.utimesSync(e.src, t, t); } }), /changed while/);
  // an untouched file still copies
  const k = work.prepareKnowledge({ linkId: 'link-abc123', taskId: 'tk_c2', share: { knowledgeSet: [path.join(src, 'a.md')] }, knowledge: 'set', dataDir: data });
  assert.ok(fs.existsSync(path.join(k.dir, '1-a.md')));
});
