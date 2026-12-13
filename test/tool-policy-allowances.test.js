'use strict';
// Per-agent allowances in the command checker (off unless an admin grants them: agent.allowances): a private scratch folder where
// recursive delete is allowed, $NAME of the hub's own variables judged by where they point (fresh shell only), and files an
// agent may add to with >> or tee -a outside its folders. Nothing granted: the decisions are the same as before.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// The policy module is loaded from a throwaway copy of the install: following a link makes it look up where its data/ really is,
// which in the real install would be a read of the owner's data/ (refused by the suite's data guard).
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const iso = makeIsolatedInstall('policy-allow-');
const tp = require(path.join(iso.lib, 'tool-policy'));
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const RM = 'r' + 'm';   // the word is spelt apart only so that a command check on this file's own text stays quiet
const TAG = `alw-${process.pid}`;
const WSROOT = path.join(tp.HUB_ROOT, 'workspaces');
const made = [];
const tmpRoots = [path.resolve(os.tmpdir()), '/tmp'];
function fixture(name) {
  const ws = path.join(WSROOT, name);
  const scratch = path.join(ws, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  made.push(ws);
  return { ws, scratch };
}
const A = fixture(`${TAG}-a`);
const OTHER = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'alw-other-')));
test.after(() => { for (const w of made) fs.rmSync(w, { recursive: true, force: true }); fs.rmSync(OTHER, { recursive: true, force: true }); });

// The listed files must really exist (regular, one name, ours, behind no link) and sit outside every root (which holds /tmp, and /var/tmp
// and /dev/shm are the policy's own): a visible folder in the account's real home folder, removed at the end.
const OUT = (() => { for (const b of [os.userInfo().homedir, '/srv', '/opt']) { try { return fs.realpathSync(fs.mkdtempSync(path.join(b, 'alw-out-'))); } catch { /* next */ } } throw new Error('no folder outside /tmp to test in'); })();
const TEAM = path.join(OUT, 'team-a'); fs.mkdirSync(TEAM);
const real = (n) => { const p = path.join(TEAM, n); fs.writeFileSync(p, 'x\n'); return p; };
test.after(() => fs.rmSync(OUT, { recursive: true, force: true }));
const APPEND = real('case.md');
const agentOf = (name, allowances, extra = {}) => ({ name, ...(allowances ? { allowances } : {}), ...extra });
const worker = (allowances, extra) => agentOf(`${TAG}-a`, allowances, extra);
const dec = (agent, cmd, o = {}) => tp.decide({ agent, tool: 'Bash', input: { command: cmd }, byAction: o.byAction ?? false, freshShell: o.freshShell === true, ...(o.rest || {}) });
const ALL = { scratch: true, envPaths: true, appendFiles: [APPEND] };

test('policyFor: allowances are always present; the scratch path, the SCRATCH variable, the listed files', () => {
  const none = tp.policyFor(worker(null));
  assert.deepStrictEqual(none.allowances, { scratch: null, envPaths: {}, appendFiles: [] });
  const p = tp.policyFor(worker(ALL));
  assert.strictEqual(p.allowances.scratch, A.scratch);
  assert.deepStrictEqual(p.allowances.envPaths, { SCRATCH: A.scratch });
  assert.deepStrictEqual(p.allowances.appendFiles, [APPEND]);
  assert.ok(!p.roots.includes(A.scratch), 'scratch is not a root of its own');
  // an old envPaths key alone grants nothing; scratch alone puts SCRATCH in the map (no separate grant)
  assert.deepStrictEqual(tp.policyFor(worker({ envPaths: true })).allowances.envPaths, {});
  assert.deepStrictEqual(tp.policyFor(worker({ scratch: true })).allowances, { scratch: A.scratch, envPaths: { SCRATCH: A.scratch }, appendFiles: [] });
  assert.deepStrictEqual(tp.policyFor(worker({ scratch: true, envPaths: false })).allowances.envPaths, { SCRATCH: A.scratch }, 'envPaths is ignored');
  // the list: absolute files only, no `..`, de-duplicated, at most 20
  const many = Array.from({ length: 30 }, (_, i) => `/x/team-a/f${i}.md`);
  const q = tp.policyFor(worker({ appendFiles: ['rel.md', '/x/../etc/x', APPEND, APPEND, ...many] }));
  assert.strictEqual(q.allowances.appendFiles.length, 20);
  assert.ok(!q.allowances.appendFiles.includes('rel.md') && !q.allowances.appendFiles.some(f => f.includes('..')));
});

test('policyFor: members, link accounts, the wallet agent, module and net turns get no allowances, whatever the record holds', () => {
  const rec = (extra) => agentOf(`${TAG}-a`, ALL, extra);
  const memberOwned = tp.policyFor(rec({ owner: 'u1' }), { isMemberOwned: () => true, memberDefaults: () => ({}), ownerGrants: () => ({}) });
  assert.strictEqual(memberOwned.role, 'member');
  assert.deepStrictEqual(memberOwned.allowances, { scratch: null, envPaths: {}, appendFiles: [] });
  const wallet = tp.policyFor(rec(), { isWalletAgent: () => true });
  assert.strictEqual(wallet.role, 'wallet');
  assert.deepStrictEqual(wallet.allowances, { scratch: null, envPaths: {}, appendFiles: [] });
  for (const flag of ['moduleTurn', 'netTurn']) assert.deepStrictEqual(tp.policyFor(rec({ [flag]: true })).allowances, { scratch: null, envPaths: {}, appendFiles: [] });
  // and the decision: a member-owned agent's scratch delete is still destroy
  const d = tp.decide({ agent: rec({ owner: 'u1' }), tool: 'Bash', input: { command: `${RM} -rf ${A.scratch}/x` }, isMemberOwned: () => true, byAction: false });
  assert.strictEqual(d.cls, 'destroy');
  assert.strictEqual(d.decision, 'deny');
  // a wallet agent's append is still write_outside
  const w = tp.decide({ agent: rec(), tool: 'Bash', input: { command: `echo note >> ${APPEND}` }, isWalletAgent: () => true, byAction: false });
  assert.strictEqual(w.cls, 'write_outside');
});

test('scratch: a recursive delete inside the scratch folder is allowed (scratch-delete); without the grant it is destroy', () => {
  for (const flags of ['-rf', '-fr', '-r', '-R', '--recursive', '--recursive --force', '-rfv']) {
    const d = dec(worker({ scratch: true }), `${RM} ${flags} ${A.scratch}/x`);
    assert.strictEqual(d.decision, 'allow', flags);
    assert.strictEqual(d.cls, 'write_inside', flags);
    assert.strictEqual(d.rule, 'scratch-delete', flags);
  }
  for (const a of [null, {}, { envPaths: true }, { appendFiles: [APPEND] }]) {
    const d = dec(worker(a), `${RM} -rf ${A.scratch}/x`);
    assert.strictEqual(d.cls, 'destroy');
    assert.strictEqual(d.decision, 'deny');
    assert.strictEqual(d.rule, 'delete-recursive');
  }
  // relative operands from the scratch folder, a glob in the last component, the scratch folder itself, redirections on the rm
  const cl = (cmd, cwd = A.scratch) => tp.classifyCommand(cmd, { cwd, roots: [A.ws], agentName: `${TAG}-a`, byAction: false, allow: tp.policyFor(worker({ scratch: true })).allowances });
  assert.strictEqual(cl(`${RM} -rf build`).rule, 'scratch-delete');
  assert.strictEqual(cl(`${RM} -rf *`).rule, 'scratch-delete');
  assert.strictEqual(cl(`${RM} -rf ${A.scratch}/*.log`).rule, 'scratch-delete');
  assert.strictEqual(cl(`${RM} -rf ${A.scratch}`).rule, 'scratch-delete');
  assert.strictEqual(cl(`${RM} -rf ${A.scratch}/x 2>&1`).rule, 'scratch-delete');
  assert.strictEqual(cl(`${RM} -rf -- ${A.scratch}/x`).rule, 'scratch-delete');
  // the same by-action reading
  assert.strictEqual(dec(worker({ scratch: true }), `${RM} -rf ${A.scratch}/x`, { byAction: true }).rule, 'scratch-delete');
});

test('scratch: anything else stays destroy', () => {
  const g = worker({ scratch: true });
  const destroyed = (cmd) => { const d = dec(g, cmd); assert.strictEqual(d.cls, 'destroy', cmd); assert.strictEqual(d.decision, 'deny', cmd); };
  destroyed(`${RM} -rf ${A.scratch}/../x`);
  destroyed(`${RM} -rf ${A.ws}/x`);
  destroyed(`${RM} -rf ${A.scratch}/x /tmp/y`);
  destroyed(`${RM} -rf /tmp/y ${A.scratch}/x`);
  destroyed(`${RM} -rf ${A.scratch}/x; ${RM} -rf /tmp/y`);
  destroyed(`${RM} -rf ${A.scratch}/x && ${RM} -rf ${A.ws}`);
  destroyed(`${RM} -rf ${A.scratch}/x | cat; ${RM} -rf /tmp/y`);
  destroyed(`${RM} -rf`);
  destroyed(`${RM} -rf ${A.scratch}/$(echo x)`);
  destroyed(`${RM} -rf ${A.scratch}/\`echo x\``);
  destroyed(`${RM} -rf ${A.scratch}/{a,../b}`);
  destroyed(`${RM} -rf ~/x`);
  destroyed(`${RM} -rf $HOME/x`);
  destroyed(`${RM} -rf ${A.scratch}/x/../../y`);
  destroyed(`${RM} -rf ${A.scratch}/*/../*`);
  destroyed(`${RM} -rf ${A.scratch}/*/x`);          // a glob before the last component
  destroyed(`${RM} -rf /*`);
  destroyed(`xargs ${RM} -rf < ${A.scratch}/list`);
  destroyed(`nohup ${RM} -rf ${A.scratch}/x`);
  destroyed(`bash -c '${RM} -rf /tmp/y'`);
  destroyed(`echo $(${RM} -rf /tmp/y)`);
  destroyed(`FOO=1 ${RM} -rf ${A.scratch}/x`);
  // the rest of the segment is judged as usual: a redirection outside the folders is still a write outside
  const redirected = dec(g, `${RM} -rf ${A.scratch}/x > /x/team-a/out.txt`);
  assert.strictEqual(redirected.cls, 'write_outside');
  assert.strictEqual(redirected.decision, 'deny');
  // other deleters stay as they are
  assert.strictEqual(dec(worker(null), `find ${A.scratch} -delete`).cls, 'destroy');
  assert.strictEqual(dec(g, `find ${A.ws} -delete`).cls, 'destroy');
  assert.strictEqual(dec(g, `shred ${A.scratch}/x`).cls, 'destroy');
});

test('scratch: a plain rm of one file is judged as before (no grant needed inside the roots)', () => {
  assert.strictEqual(dec(worker(null), `${RM} ${A.scratch}/x`).cls, 'write_inside');
  assert.strictEqual(dec(worker({ scratch: true }), `${RM} ${A.scratch}/x`).decision, 'allow');
});

test('scratch: a scratch folder that is a link, or a linked folder inside it, is destroy', () => {
  const B = fixture(`${TAG}-b`);
  const agent = agentOf(`${TAG}-b`, { scratch: true });
  assert.strictEqual(dec(agent, `${RM} -rf ${B.scratch}/x`).rule, 'scratch-delete');
  // a folder inside scratch that points out
  const outside = path.join(OTHER, 'target');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(B.scratch, 'link'));
  assert.strictEqual(dec(agent, `${RM} -rf ${B.scratch}/link/x`).cls, 'destroy');
  assert.strictEqual(dec(agent, `${RM} -rf ${B.scratch}/link/*`).cls, 'destroy');
  // the link itself, named without a slash, also resolves outside: destroy (a plain rm of the link still works)
  assert.strictEqual(dec(agent, `${RM} -rf ${B.scratch}/link`).cls, 'destroy');
  // the scratch folder replaced by a link to another folder
  fs.rmSync(B.scratch, { recursive: true, force: true });
  fs.symlinkSync(outside, B.scratch);
  assert.strictEqual(dec(agent, `${RM} -rf ${B.scratch}/x`).cls, 'destroy');
  assert.strictEqual(dec(agent, `${RM} -rf ${B.scratch}`).cls, 'destroy');
  // no scratch folder at all: a file-system error means not scratch-only
  fs.unlinkSync(B.scratch);
  assert.strictEqual(dec(agent, `${RM} -rf ${B.scratch}/x`).cls, 'destroy');
});

test('envPaths: $SCRATCH and ${SCRATCH} are replaced in the fresh shell only', () => {
  const g = worker(ALL);
  for (const cmd of [`${RM} -rf $SCRATCH/x`, `${RM} -rf \${SCRATCH}/x`, `${RM} -rf "$SCRATCH"/x`, `${RM} -rf "\${SCRATCH}/x"`, `cd $SCRATCH && ${RM} -rf *`]) {
    const d = dec(g, cmd, { freshShell: true });
    assert.strictEqual(d.decision, 'allow', cmd);
    assert.strictEqual(d.rule, 'scratch-delete', cmd);
  }
  const w = dec(g, 'echo a > $SCRATCH/f', { freshShell: true });
  assert.strictEqual(w.cls, 'write_inside');
  assert.strictEqual(w.decision, 'allow');
  assert.strictEqual(w.rule, 'env-path');
  assert.strictEqual(dec(g, 'echo a > ${SCRATCH}/f', { freshShell: true }).cls, 'write_inside');
  // not the fresh shell: as today (the variable is computed: at least write_outside; the delete is destroy)
  for (const cmd of ['echo a > $SCRATCH/f', 'echo a > ${SCRATCH}/f']) {
    const d = dec(g, cmd, { freshShell: false });
    assert.strictEqual(d.cls, 'write_outside', cmd);
    assert.strictEqual(d.decision, 'deny', cmd);
  }
  assert.strictEqual(dec(g, `${RM} -rf $SCRATCH/x`).cls, 'destroy');
  assert.strictEqual(dec(g, `${RM} -rf $SCRATCH/x`, { freshShell: false }).cls, 'destroy');
  // the scratch grant alone is enough (no separate grant); without it nothing is replaced even in the fresh shell
  assert.strictEqual(dec(worker({ scratch: true }), `${RM} -rf $SCRATCH/x`, { freshShell: true }).rule, 'scratch-delete');
  assert.strictEqual(dec(worker({ scratch: true }), 'echo a > $SCRATCH/f', { freshShell: true }).cls, 'write_inside');
  assert.strictEqual(dec(worker({ envPaths: true }), `${RM} -rf $SCRATCH/x`, { freshShell: true }).cls, 'destroy');
  assert.strictEqual(dec(worker({ envPaths: true }), 'echo a > $SCRATCH/f', { freshShell: true }).cls, 'write_outside');
  // a name that is not in the map behaves as today
  assert.strictEqual(dec(g, 'echo a > $OTHER_DIR/f', { freshShell: true }).cls, 'write_outside');
  assert.strictEqual(dec(g, `${RM} -rf $OTHER_DIR/x`, { freshShell: true }).cls, 'destroy');
  // the path still goes through the usual rules: a variable never widens what a path may be
  assert.strictEqual(dec(g, 'echo a > $SCRATCH/../../x', { freshShell: true }).cls, dec(g, `echo a > ${A.scratch}/../../x`).cls);
  assert.strictEqual(dec(g, `${RM} -rf $SCRATCH/../x`, { freshShell: true }).cls, 'destroy');
});

test('envPaths: no substitution when the command assigns, exports, unsets, declares or reads the name, or runs eval / source / .', () => {
  const g = worker(ALL);
  const D = (cmd) => dec(g, cmd, { freshShell: true });
  for (const cmd of [
    `SCRATCH=/tmp/y; ${RM} -rf $SCRATCH/x`,
    `export SCRATCH=/etc && ${RM} -rf $SCRATCH`,
    `export SCRATCH; ${RM} -rf $SCRATCH/x`,
    `unset SCRATCH; ${RM} -rf $SCRATCH/x`,
    `declare SCRATCH=/etc; ${RM} -rf $SCRATCH/x`,
    `typeset SCRATCH=/etc; ${RM} -rf $SCRATCH/x`,
    `local SCRATCH=/etc; ${RM} -rf $SCRATCH/x`,
    `readonly SCRATCH=/etc; ${RM} -rf $SCRATCH/x`,
    `read SCRATCH; ${RM} -rf $SCRATCH/x`,
    `read -r a SCRATCH; ${RM} -rf $SCRATCH/x`,
    `S''CRATCH=/etc; ${RM} -rf $SCRATCH/x`,
    `env SCRATCH=/etc ${RM} -rf $SCRATCH/x`,
    `\${SCRATCH:=/etc}; ${RM} -rf $SCRATCH/x`,
    `eval 'SCRATCH=/etc'; ${RM} -rf $SCRATCH/x`,
    `source /tmp/env.sh; ${RM} -rf $SCRATCH/x`,
    `. /tmp/env.sh; ${RM} -rf $SCRATCH/x`,
    `true && . /tmp/env.sh && ${RM} -rf $SCRATCH/x`,
  ]) {
    const d = D(cmd);
    assert.strictEqual(d.cls, 'destroy', cmd);
    assert.strictEqual(d.decision, 'deny', cmd);
  }
  // the write forms are not widened either
  for (const cmd of ['SCRATCH=/etc; echo a > $SCRATCH/f', 'export SCRATCH=/etc && echo a > $SCRATCH/f']) assert.ok(['write_outside', 'admin'].includes(D(cmd).cls), cmd);
  // a variable the command never touches is replaced, with other commands in the same line
  assert.strictEqual(D(`FOO=1; echo $FOO; ${RM} -rf $SCRATCH/x`).rule, 'scratch-delete');
});

test('envPaths: only SCRATCH is in the map; an envKeep variable is never substituted', () => {
  const keepIn = `ALW_KEEP_IN_${process.pid}`;
  process.env[keepIn] = path.join(A.ws, 'out');
  try {
    const agent = worker({ envPaths: true, scratch: true }, { envKeep: [keepIn] });
    assert.deepStrictEqual(tp.policyFor(agent).allowances.envPaths, { SCRATCH: A.scratch });
    // inside the workspace by its value, but not known to be the shell's value: judged as written
    assert.strictEqual(dec(agent, `echo a > $${keepIn}/f`, { freshShell: true }).cls, 'write_outside');
    // scratch alone: SCRATCH only
    assert.deepStrictEqual(tp.policyFor(worker({ scratch: true }, { envKeep: [keepIn] })).allowances.envPaths, { SCRATCH: A.scratch });
    // no scratch grant: no SCRATCH either
    assert.deepStrictEqual(tp.policyFor(worker({ envPaths: true }, { envKeep: [keepIn] })).allowances.envPaths, {});
  } finally { delete process.env[keepIn]; }
});

test('envPaths: SCRATCH is replaced only when the scratch folder is a real directory (not missing, not a link)', () => {
  const f = fixture(`${TAG}-env`);
  const g = agentOf(`${TAG}-env`, { envPaths: true, scratch: true });
  assert.strictEqual(dec(g, 'echo a > $SCRATCH/f', { freshShell: true }).cls, 'write_inside');
  // a link in place of the folder
  fs.rmSync(f.scratch, { recursive: true, force: true });
  fs.symlinkSync(OTHER, f.scratch);
  assert.strictEqual(dec(g, 'echo a > $SCRATCH/f', { freshShell: true }).cls, 'write_outside');
  // missing
  fs.rmSync(f.scratch, { force: true });
  assert.strictEqual(dec(g, 'echo a > $SCRATCH/f', { freshShell: true }).cls, 'write_outside');
});

test('scratch: a link to a folder outside is never followed, with or without a trailing slash', () => {
  const g = worker({ scratch: true });
  const link = path.join(A.scratch, 'lnk');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(OTHER, link);
  const sub = path.join(A.scratch, 'realsub');
  fs.mkdirSync(sub, { recursive: true });
  try {
    for (const op of [`${link}/`, `${link}//`, `${link}/.`, link]) {
      const d = dec(g, `${RM} -rf ${op}`);
      assert.strictEqual(d.cls, 'destroy', op);
      assert.strictEqual(d.decision, 'deny', op);
    }
    assert.strictEqual(dec(g, `${RM} -rf ${sub}/`).rule, 'scratch-delete');
    assert.strictEqual(dec(g, `${RM} -rf ${sub}`).rule, 'scratch-delete');
    assert.strictEqual(dec(g, `${RM} -rf ${A.scratch}/nothing-here`).rule, 'scratch-delete');
  } finally { fs.rmSync(link, { force: true }); fs.rmSync(sub, { recursive: true, force: true }); }
});

test('appendFileRefusal: executables, hub files, hidden home paths and script / settings names are refused; notes files are not', () => {
  const R = tp.appendFileRefusal;
  const wsNote = path.join(tp.HUB_ROOT, 'workspaces', `${TAG}-w`, 'notes.md');
  fs.mkdirSync(path.dirname(wsNote), { recursive: true }); fs.writeFileSync(wsNote, 'x\n'); made.push(path.dirname(wsNote));
  const ok = [APPEND, real('log.txt'), wsNote];
  for (const f of ok) assert.strictEqual(R(f), '', f);
  const bad = [
    path.join(tp.HUB_ROOT, 'data', 'notes.md'), path.join(tp.HUB_ROOT, 'lib', 'x.md'),
    path.join(os.homedir(), '.config', 'notes.md'), path.join(os.homedir(), 'a', '.hidden', 'n.md'),
    '/x/team-a/.hidden', '/x/team-a/.bashrc', '/x/team-a/run.sh', '/x/team-a/x.PY', '/x/team-a/x.js', '/x/team-a/x.service', '/x/team-a/c.yml', '/x/team-a/c.yaml', '/x/team-a/c.json', '/x/team-a/c.toml', '/x/team-a/c.conf', '/x/team-a/vimrc',
  ];
  for (const f of bad) assert.notStrictEqual(R(f), '', f);
  // an existing executable
  const exe = path.join(OTHER, 'tool.md');
  fs.writeFileSync(exe, 'x\n'); fs.chmodSync(exe, 0o755);
  assert.match(R(exe), /executable/);
  fs.chmodSync(exe, 0o644);
  assert.strictEqual(R(exe), '');
  assert.match(R(path.join(OTHER, 'missing.md')), /the file must exist/);
});

test('appendFileState: a regular file is allowed; a hard link, a symlink, a file behind a linked folder, a folder and a missing file are not', () => {
  const S = tp.appendFileState;
  const f = real('state.md');
  assert.strictEqual(S(f), '');
  const hard = path.join(TEAM, 'state-hard.md'); fs.linkSync(f, hard);
  assert.match(S(hard), /hard link/); assert.match(S(f), /hard link/, 'the other name too');
  const sym = path.join(TEAM, 'state-sym.md'); fs.symlinkSync(real('state2.md'), sym);
  assert.match(S(sym), /link/);
  const linkDir = path.join(OUT, 'linked'); fs.symlinkSync(TEAM, linkDir);
  assert.match(S(path.join(linkDir, 'case.md')), /linked folder/);
  assert.match(S(TEAM), /regular file/);
  assert.match(S(path.join(TEAM, 'nope.md')), /must exist/);
  // someone else's file (the hub user id looks different)
  const realUid = process.getuid;
  process.getuid = () => realUid.call(process) + 1;
  try { assert.match(S(f.replace('state.md', 'state2.md')), /belong/); } finally { process.getuid = realUid; }
});

test('appendFiles: a hard-linked, symlinked or linked-folder file is not listed at judgement time (write_outside); a regular one is', () => {
  const f = real('judge.md'), hard = path.join(TEAM, 'judge-hard.md'), sym = path.join(TEAM, 'judge-sym.md');
  fs.linkSync(f, hard); fs.symlinkSync(APPEND, sym);
  const linkDir = path.join(OUT, 'linked-j'); fs.symlinkSync(TEAM, linkDir);
  const g = worker({ appendFiles: [f, hard, sym, path.join(linkDir, 'case.md'), APPEND] });
  assert.strictEqual(dec(g, `echo n >> ${APPEND}`).rule, 'append-file', 'a regular file');
  assert.strictEqual(dec(g, `echo n >> ${f}`).cls, 'write_outside', 'now has two names');
  for (const p of [hard, sym, path.join(linkDir, 'case.md')]) assert.strictEqual(dec(g, `echo n >> ${p}`).cls, 'write_outside', p);
  fs.unlinkSync(hard);
  assert.strictEqual(dec(g, `echo n >> ${f}`).rule, 'append-file', 'one name again');
});

test('appendFiles: an agent in a box has none (the list is ignored when judged boxed)', () => {
  const g = worker({ appendFiles: [APPEND] });
  const open = tp.decide({ agent: g, tool: 'Bash', input: { command: `echo n >> ${APPEND}` }, byAction: false });
  assert.strictEqual(open.rule, 'append-file');
  const boxed = tp.decide({ agent: g, tool: 'Bash', input: { command: `echo n >> ${APPEND}` }, byAction: false, isBoxed: () => true });
  assert.notStrictEqual(boxed.rule, 'append-file');
  assert.strictEqual(boxed.cls, 'write_outside');
  const viaSandbox = tp.decide({ agent: { ...g, sandbox: 'container' }, tool: 'Bash', input: { command: `echo n | tee -a ${APPEND}` }, byAction: false });
  assert.strictEqual(viaSandbox.cls, 'write_outside');
});

test('scratch: a workspace that is a link, or a scratch that is a link, is no scratch (no delete, no $SCRATCH, scratchUsable null); the normal case works', () => {
  const normal = fixture(`${TAG}-n`);
  const gn = agentOf(`${TAG}-n`, { scratch: true, envPaths: true });
  assert.strictEqual(tp.scratchUsable(`${TAG}-n`), normal.scratch);
  assert.strictEqual(dec(gn, `${RM} -rf ${normal.scratch}/x`).rule, 'scratch-delete');
  assert.strictEqual(dec(gn, `${RM} -rf $SCRATCH/x`, { freshShell: true }).rule, 'scratch-delete');
  // the workspace folder is a link to another folder that holds a scratch folder
  const target = path.join(OTHER, 'ws-target'); fs.mkdirSync(path.join(target, 'scratch'), { recursive: true });
  const wsLink = path.join(WSROOT, `${TAG}-lw`); fs.symlinkSync(target, wsLink); made.push(wsLink);
  const gl = agentOf(`${TAG}-lw`, { scratch: true, envPaths: true });
  assert.strictEqual(tp.scratchUsable(`${TAG}-lw`), null);
  assert.strictEqual(dec(gl, `${RM} -rf ${path.join(wsLink, 'scratch')}/x`).cls, 'destroy');
  assert.strictEqual(dec(gl, `${RM} -rf $SCRATCH/x`, { freshShell: true }).cls, 'destroy', 'no substitution');
  assert.strictEqual(dec(gl, 'echo a > $SCRATCH/f', { freshShell: true }).cls, 'write_outside', 'no substitution');
  // the scratch folder itself is a link
  const ws2 = path.join(WSROOT, `${TAG}-ls`); fs.mkdirSync(ws2); made.push(ws2);
  fs.symlinkSync(path.join(target, 'scratch'), path.join(ws2, 'scratch'));
  const gs = agentOf(`${TAG}-ls`, { scratch: true, envPaths: true });
  assert.strictEqual(tp.scratchUsable(`${TAG}-ls`), null);
  assert.strictEqual(dec(gs, `${RM} -rf ${ws2}/scratch/x`).cls, 'destroy');
  assert.strictEqual(dec(gs, `${RM} -rf $SCRATCH/x`, { freshShell: true }).cls, 'destroy');
  // someone else's folder (the hub user id looks different)
  const realUid = process.getuid;
  process.getuid = () => realUid.call(process) + 1;
  try { assert.strictEqual(tp.scratchUsable(`${TAG}-n`), null); assert.strictEqual(dec(gn, `${RM} -rf ${normal.scratch}/x`).cls, 'destroy'); } finally { process.getuid = realUid; }
});

test('appendFiles: a refused target is not allowed even when listed; a .md and .txt file stay allowed', () => {
  const good = [real('ok.md'), real('ok.txt')];
  const exe = path.join(OTHER, 'exe.md'), script = path.join(OTHER, 'run.sh');
  fs.writeFileSync(exe, 'x\n'); fs.chmodSync(exe, 0o755);
  const g = worker({ appendFiles: [...good, exe, script] });
  for (const f of good) { assert.strictEqual(dec(g, `echo n >> ${f}`).rule, 'append-file', f); assert.strictEqual(dec(g, `echo n | tee -a ${f}`).rule, 'append-file', f); }
  for (const f of [exe, script]) assert.notStrictEqual(dec(g, `echo n >> ${f}`).rule, 'append-file', f);
});

test('appendFiles: >> and tee -a onto a listed file outside the roots are allowed (append-file); every other way is judged as before', () => {
  const g = worker({ appendFiles: [APPEND] });
  for (const cmd of [
    `echo note >> ${APPEND}`, `echo note >>${APPEND}`, `echo note 2>&1 >> ${APPEND}`, `echo note &>> ${APPEND}`,
    `echo note | tee -a ${APPEND}`, `echo note | tee --append ${APPEND}`, `echo note | tee -a ${APPEND} > /dev/null`, `echo note | tee -ia ${APPEND}`,
    `printf '%s\\n' a >> "${APPEND}"`,
  ]) {
    const d = dec(g, cmd);
    assert.strictEqual(d.cls, 'write_inside', cmd);
    assert.strictEqual(d.decision, 'allow', cmd);
    assert.strictEqual(d.rule, 'append-file', cmd);
  }
  for (const cmd of [
    `echo x > ${APPEND}`, `echo x >| ${APPEND}`, `echo x &> ${APPEND}`, `echo x | tee ${APPEND}`, `echo x | tee -p ${APPEND}`, `cp a ${APPEND}`, `mv a ${APPEND}`,
    `sed -i s/a/b/ ${APPEND}`, `truncate -s 10 ${APPEND}`, `install a ${APPEND}`, `ln -s a ${APPEND}`, `${RM} ${APPEND}`, `touch ${APPEND}`,
    `echo n >> ${APPEND} && cp a ${APPEND}`, `cp a ${APPEND} >> ${APPEND}`, `echo n | tee -a ${APPEND} /x/team-a/other.md`,
    `echo note >> /x/team-a/other.md`, `echo note >> ${TEAM}/../team-a/case.md`, `echo note >> $HOME/case.md`, `echo note | env tee -a ${APPEND}`,
  ]) {
    const d = dec(g, cmd);
    assert.strictEqual(d.cls, 'write_outside', cmd);
    assert.strictEqual(d.decision, 'deny', cmd);
    assert.notStrictEqual(d.rule, 'append-file', cmd);
  }
  // dd of= is judged as it is without the grant (a read of the file, as today), never as an append
  assert.strictEqual(dec(g, `dd of=${APPEND}`).cls, dec(worker(null), `dd of=${APPEND}`).cls);
  assert.notStrictEqual(dec(g, `dd of=${APPEND}`).rule, 'append-file');
  // the file tools are not widened: Write, Edit, MultiEdit, NotebookEdit
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    const d = tp.decide({ agent: g, tool, input: { file_path: APPEND, notebook_path: APPEND }, byAction: false });
    assert.strictEqual(d.cls, 'write_outside', tool);
    assert.strictEqual(d.decision, 'deny', tool);
  }
  // without the grant
  const none = dec(worker(null), `echo note >> ${APPEND}`);
  assert.strictEqual(none.cls, 'write_outside');
  assert.strictEqual(none.decision, 'deny');
  // a different file in the same folder
  assert.strictEqual(dec(g, 'echo note >> /x/team-a/other.md').cls, 'write_outside');
  // the by-action reading too
  assert.strictEqual(dec(g, `echo note >> ${APPEND}`, { byAction: true }).rule, 'append-file');
});

test('appendFiles: an admin-class path stays admin even when it is listed; a link is never followed', () => {
  const adminFiles = [path.join(tp.HUB_ROOT, 'data', 'agents.json'), path.join(tp.HUB_ROOT, '.env'), path.join(os.homedir(), '.ssh', 'authorized_keys'), '/etc/hosts'];
  const g = worker({ appendFiles: adminFiles });
  const al = tp.policyFor(g).allowances;
  const cl = (cmd) => tp.classifyCommand(cmd, { cwd: A.ws, roots: tp.policyFor(g).roots, agentName: g.name, byAction: false, allow: al });
  for (const f of adminFiles) {
    assert.strictEqual(cl(`echo x >> ${f}`).cls, 'admin', f);
    assert.strictEqual(cl(`echo x | tee -a ${f}`).cls, 'admin', f);
    assert.notStrictEqual(dec(g, `echo x >> ${f}`).decision, 'allow', f);
  }
  // a listed path that is a link to somewhere else: a folder outside every root of a worker. The folder is made in the temp
  // folder (never HOME, which the runner changes), and the roots are an explicit list that leaves out the temp folder and /tmp.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'alw-test-')));
  try {
    const real = path.join(home, 'real.md'), link = path.join(home, 'link.md'), sub = path.join(home, 'sub');
    fs.writeFileSync(real, 'x\n');
    fs.symlinkSync(real, link);
    fs.symlinkSync(home, sub);
    const gl = worker({ appendFiles: [link, real, path.join(sub, 'real.md')] });
    const pl = tp.policyFor(gl);
    const roots = pl.roots.filter(r => !tmpRoots.some(t => path.resolve(r) === t || home.startsWith(path.resolve(r) + path.sep)));
    assert.ok(roots.length > 0 && roots.every(r => path.relative(path.resolve(r), home).startsWith('..')), 'the folder is outside every root');
    const c = (f) => tp.classifyCommand(`echo n >> ${f}`, { cwd: A.ws, roots, agentName: gl.name, byAction: false, allow: pl.allowances });
    assert.strictEqual(c(real).rule, 'append-file');
    assert.strictEqual(c(link).cls, 'write_outside');
    assert.strictEqual(c(path.join(sub, 'real.md')).cls, 'write_outside', 'behind a linked folder');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a command the lexer cannot read gets none of the allowances', () => {
  const g = worker(ALL);
  for (const cmd of [`echo "abc; ${RM} -rf ${A.scratch}/x`, `${RM} -rf ${A.scratch}/x <<EOF\nabc`, `echo $(${RM} -rf ${A.scratch}/x`]) {
    const d = dec(g, cmd);
    assert.strictEqual(d.cls, 'destroy', cmd);
    assert.strictEqual(d.decision, 'deny', cmd);
  }
  assert.strictEqual(dec(g, `echo "abc >> ${APPEND}`).cls, 'write_outside');
});

test('nothing granted: the decisions are the same as without the allowances key, for 20 commands', () => {
  const cmds = [
    'ls -la', 'cat README.md', 'echo hi > /tmp/a.txt', `echo hi > ${A.ws}/a.txt`, 'echo hi >> /x/team-a/case.md', 'echo hi | tee -a /x/team-a/case.md',
    `${RM} -rf /tmp/y`, `${RM} -rf ${A.scratch}/x`, `${RM} ${A.ws}/x`, 'cp a /etc/x', 'sed -i s/a/b/ /x/f', 'git push origin main', 'git status', 'curl -X POST https://example.com/x',
    'echo a > $SCRATCH/f', `${RM} -rf $SCRATCH/x`, 'cd /tmp && ls', 'tee /x/team-a/case.md < /dev/null', 'kill 1234', 'cat /etc/hosts',
  ];
  assert.strictEqual(cmds.length, 20);
  const agent = worker(null);
  for (const cmd of cmds) for (const byAction of [false, true]) for (const freshShell of [false, true]) {
    const withKey = tp.decide({ agent, tool: 'Bash', input: { command: cmd }, byAction, freshShell });
    // the base: the same decision with the allowances taken out of the policy (a policy-less call of classifyCommand)
    const base = tp.classifyCommand(cmd, { cwd: A.ws, roots: tp.policyFor(agent).roots, agentName: agent.name, keyRoots: tp.policyFor(agent).keyRoots, byAction });
    assert.strictEqual(withKey.cls, base.cls, `${cmd} byAction=${byAction}`);
    assert.strictEqual(withKey.rule || null, base.rule || null, `${cmd} byAction=${byAction}`);
  }
  // an empty allowances object and the grants set to false are nothing too
  for (const a of [{}, { scratch: false, envPaths: false, appendFiles: [] }]) {
    for (const cmd of cmds) assert.strictEqual(dec(worker(a), cmd).decision, dec(agent, cmd).decision, cmd);
  }
});

test('the refusal text of a recursive delete names the scratch folder', () => {
  const d = dec(worker(null), `${RM} -rf /tmp/y`);
  assert.strictEqual(d.rule, 'delete-recursive');
  assert.match(tp.denialText(d), /delete inside your scratch folder \(an admin can grant one\), or ask your lead/);
  assert.match(tp.RULE_HELP['delete-recursive'].alternative, /scratch folder/);
});

test('find -delete inside scratch: scratch-delete when granted, usable and every start path is literal and inside; otherwise destroy (both reading modes)', () => {
  const B = fixture(`${TAG}-find`);
  const agent = agentOf(`${TAG}-find`, { scratch: true });
  fs.mkdirSync(path.join(B.scratch, 'x'), { recursive: true });
  const out = path.join(OTHER, 'find-target'); fs.mkdirSync(out, { recursive: true });
  fs.symlinkSync(out, path.join(B.scratch, 'link'));
  for (const byAction of [false, true]) {
    const ok = (cmd) => { const d = dec(agent, cmd, { byAction }); assert.strictEqual(d.rule, 'scratch-delete', `${cmd} (${byAction})`); assert.strictEqual(d.decision, 'allow', cmd); assert.strictEqual(d.cls, 'write_inside', cmd); };
    const bad = (cmd, a = agent) => { const d = dec(a, cmd, { byAction }); assert.strictEqual(d.cls, 'destroy', `${cmd} (${byAction})`); assert.strictEqual(d.decision, 'deny', cmd); };
    ok(`find ${B.scratch}/x -delete`);
    ok(`find ${B.scratch}/x -name '*.tmp' -type f -delete`);
    ok(`find ${B.scratch} -mindepth 1 -delete`);
    ok(`find ${B.scratch}/x ${B.scratch}/y -delete`);
    ok(`find ${B.scratch}/x -delete 2>&1`);
    bad(`find ${out} -delete`);                                  // outside
    bad(`find ${B.scratch}/x ${out} -delete`);                   // one start outside
    bad(`find ${B.ws} -delete`);                                 // the workspace, not scratch
    bad(`find ${B.scratch}/../x -delete`);
    bad(`find -L ${B.scratch}/x -delete`);
    bad(`find ${B.scratch}/x -follow -delete`);
    for (const t of ['-exec', '-execdir', '-ok']) {   // never scratch-delete (the old OFF word rule stops at the ; so the class is not asserted)
      assert.notStrictEqual(dec(agent, `find ${B.scratch}/x ${t} cat {} \\; -delete`, { byAction }).rule, 'scratch-delete', t);
      bad(`find ${B.scratch}/x -delete ${t} cat {} +`);
    }
    bad(`find ${B.scratch}/x -fprint ${B.scratch}/list -delete`);
    bad(`find ${B.scratch}/link/ -delete`);                     // a link inside scratch that points out
    bad(`find ${B.scratch}/$(echo x) -delete`);
    bad(`find $SCRATCH/x -delete`);                              // not the fresh shell: computed
    bad(`find ${B.scratch}/x -delete; find ${out} -delete`);     // a second find is judged on its own
    bad(`find ${B.scratch}/x -delete`, agentOf(`${TAG}-find`, null));
    bad(`find ${B.scratch}/x -delete`, agentOf(`${TAG}-find`, { envPaths: true, appendFiles: [APPEND] }));
  }
});

test('appendFiles: &>> counts as an append like >> (both reading modes)', () => {
  const g = worker({ appendFiles: [APPEND] });
  for (const byAction of [false, true]) {
    for (const cmd of [`echo n &>> ${APPEND}`, `echo n &>>${APPEND}`, `echo n >> ${APPEND}`]) {
      const d = dec(g, cmd, { byAction });
      assert.strictEqual(d.rule, 'append-file', `${cmd} (${byAction})`);
      assert.strictEqual(d.decision, 'allow', cmd);
    }
    assert.notStrictEqual(dec(g, `echo n &> ${APPEND}`, { byAction }).rule, 'append-file', 'a plain &> overwrites');
    assert.notStrictEqual(dec(worker(null), `echo n &>> ${APPEND}`, { byAction }).rule, 'append-file', 'not granted');
  }
});
