'use strict';
// Tests for the lockbox-run.py additions: clientEnv, cc-socks, read holes inside write roots, daily counts.
// Most of them feed strace-style lines straight to the Judge class (python3 -I + importlib), so they prove the logic
// even where strace cannot run. The real watch runs are skipped when this process is itself traced.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const HELPER = path.join(__dirname, '..', 'lib', 'lockbox', 'lockbox-run.py');
const PY = '/usr/bin/python3';
const DEV = ['/dev/null', '/dev/zero', '/dev/full', '/dev/tty', '/dev/pts', '/dev/shm'];

function probe() {
  const r = cp.spawnSync(PY, ['-I', '-S', HELPER, '--probe'], { encoding: 'utf8', timeout: 30000 });
  try { return JSON.parse(r.stdout.trim().split('\n')[0]); } catch (e) { return null; }
}
const PROBE = process.platform === 'linux' ? probe() : null;
let skip = false;
if (process.platform !== 'linux') skip = 'the box only exists on Linux';
else if (PROBE && PROBE.ok === false) skip = 'the box is not available here: ' + PROBE.reason;
function isTraced() {
  try { const m = /^TracerPid:\s*(\d+)/m.exec(fs.readFileSync('/proc/self/status', 'utf8')); return !!m && m[1] !== '0'; } catch (e) { return false; }
}
const TRACED = isTraced() ? 'this process is itself traced, so strace cannot trace the box here' : false;

const cleanup = [];
process.on('exit', () => { for (const d of cleanup) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } } });

// A fresh temp folder is the root of every test: never a hole directly under /tmp itself.
// The read rules list every entry of each folder that holds a hole, so a crowded folder is skipped for a roomy one.
function roomyBase() {
  for (const d of [os.tmpdir(), '/var/tmp']) {
    try { const r = fs.realpathSync(d); if (fs.readdirSync(r).length <= 2000) return r; } catch (e) { /* next */ }
  }
  return fs.realpathSync(os.tmpdir());
}
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(roomyBase(), 'lockbox-clients-')));
  cleanup.push(d);
  return d;
}
function localDay(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + (offsetDays || 0));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function base(root, over) {
  return Object.assign({
    v: 1, mode: 'watch', agent: 'sam', tool: 'Bash', writes: [], writeHoles: [], readHoles: [], devWrites: DEV,
    env: null, cwdFile: null, blockUnixSockets: true, blockIoUring: true,
    log: { path: path.join(root, 'logs', 'watch.jsonl'), max: 50 }, label: 'bash -c test',
  }, over || {});
}

function box(prof, script, extraEnv) {
  const b64 = Buffer.from(JSON.stringify(prof)).toString('base64');
  return cp.spawnSync(PY, ['-I', '-S', HELPER, '--profile-b64', b64, '--', 'bash', '-c', script],
    { env: Object.assign({}, process.env, extraEnv || {}), encoding: 'utf8', timeout: 30000 });
}

// Runs a python snippet with the helper loaded as module `m`; the input object is `inp`; the snippet prints JSON.
function py(inp, code) {
  const src = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("lbrun", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'inp = json.loads(sys.stdin.read())',
    code,
  ].join('\n');
  const r = cp.spawnSync(PY, ['-I', '-c', src, HELPER], { input: JSON.stringify(inp), encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const JUDGE = `
prof = m.validate(inp["prof"])
j = m.Judge(prof, inp.get("cwd", "/"))
for l in inp["lines"]:
    j.feed(l)
print(json.dumps({"entries": j.entries, "more": j.more, "tally": [[k[0], k[1], n] for k, n in sorted(j.tally.items())]}))
`;
const open = (p, flags) => `1 openat(AT_FDCWD, "${p}", ${flags || 'O_RDONLY'}) = 3`;

describe('lockbox-run clients', { skip }, () => {
  it('1. clientEnv: only the two names, absolute paths; anything else is a bad profile', () => {
    const root = tmp();
    for (const bad of [{ HOME: '/x' }, { CODEX_HOME: 'rel' }, { CODEX_HOME: 5 }, ['/x'], 'x', { CLAUDE_CONFIG_DIR: '/x\0y' }]) {
      const r = box(base(root, { mode: 'enforce', clientEnv: bad }), 'echo ran');
      assert.strictEqual(r.status, 126, JSON.stringify(bad));
      assert.match(r.stderr, /bad profile: clientEnv/);
      assert.ok(!r.stdout.includes('ran'));
    }
    const ok = box(base(root, { mode: 'enforce', clientEnv: null }), 'echo ran');
    assert.strictEqual(ok.status, 0, ok.stderr);
    const ok2 = box(base(root, { mode: 'enforce', clientEnv: {} }), 'echo ran');
    assert.strictEqual(ok2.status, 0, ok2.stderr);
  });

  it('2. clientEnv is applied last in enforce, after env.set', () => {
    const root = tmp();
    const prof = base(root, {
      mode: 'enforce', writes: [root],
      env: { keep: ['PATH', 'CODEX_HOME'], set: { CLAUDE_CONFIG_DIR: '/set/by/env', CODEX_HOME: '/set/too' } },
      clientEnv: { CLAUDE_CONFIG_DIR: path.join(root, 'c'), CODEX_HOME: path.join(root, 'x') },
    });
    const r = box(prof, 'echo "$CLAUDE_CONFIG_DIR|$CODEX_HOME"', { CODEX_HOME: '/outer' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout.trim(), path.join(root, 'c') + '|' + path.join(root, 'x'));
    // only one name given: the other keeps what env.set says
    const r2 = box(base(root, { mode: 'enforce', env: { keep: ['PATH'], set: { CODEX_HOME: '/set/too' } },
      clientEnv: { CLAUDE_CONFIG_DIR: path.join(root, 'c') } }), 'echo "$CLAUDE_CONFIG_DIR|$CODEX_HOME"');
    assert.strictEqual(r2.stdout.trim(), path.join(root, 'c') + '|/set/too');
  });

  it('3. clientEnv is applied on top of the environment in watch', { skip: TRACED }, () => {
    const root = tmp();
    const prof = base(root, { clientEnv: { CODEX_HOME: path.join(root, 'x') } });
    const r = box(prof, 'echo "$CLAUDE_CONFIG_DIR|$CODEX_HOME"', { CLAUDE_CONFIG_DIR: '/outer/c', CODEX_HOME: '/outer/x' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout.trim(), '/outer/c|' + path.join(root, 'x'));
  });

  it('4. log.daily and log.areas are checked; old profiles without them still work', () => {
    const root = tmp();
    for (const log of [{ daily: 'rel' }, { daily: 5 }, { areas: 'x' }, { areas: [['a']] }, { areas: [['a', 'rel']] }, { areas: [[1, '/x']] }]) {
      const r = box(base(root, { mode: 'enforce', log: Object.assign({ path: path.join(root, 'w.jsonl'), max: 5 }, log) }), 'echo ran');
      assert.strictEqual(r.status, 126, JSON.stringify(log));
    }
    const r = box(base(root, { mode: 'enforce', log: { path: path.join(root, 'w.jsonl'), max: 5, daily: path.join(root, 'd'), areas: [['a', '/x']] } }), 'echo ran');
    assert.strictEqual(r.status, 0, r.stderr);
  });

  it('5. cc-socks: a write under /run/user/<n>/cc-socks is not logged when the profile has an env; all else is', () => {
    const root = tmp();
    const lines = [
      open('/run/user/1000/cc-socks', 'O_WRONLY|O_CREAT'),
      open('/run/user/1000/cc-socks/abc.sock', 'O_WRONLY|O_CREAT'),
      '1 mkdir("/run/user/1000/cc-socks/dir", 0700) = 0',
      open('/run/user/1000/cc-socks/deep/er.sock', 'O_WRONLY|O_CREAT'),
      open('/run/user/1000/other', 'O_WRONLY|O_CREAT'),
      open('/run/user/x/cc-socks/a', 'O_WRONLY|O_CREAT'),
      open('/run/user/1000/cc-socksy', 'O_WRONLY|O_CREAT'),
      '1 connect(3<socket:[1]>, {sa_family=AF_UNIX, sun_path="/run/user/1000/cc-socks/s"}, 30) = 0',
    ];
    const withEnv = py({ prof: base(root, { env: { keep: ['PATH'], set: {} } }), lines }, JUDGE);
    const got = withEnv.entries.map(e => e.rule + ' ' + e.path).sort();
    assert.deepStrictEqual(got, [
      'unix-socket /run/user/1000/cc-socks/s',
      'write-outside /run/user/1000/cc-socksy',
      'write-outside /run/user/1000/cc-socks/deep/er.sock',
      'write-outside /run/user/1000/other',
      'write-outside /run/user/x/cc-socks/a',
    ].sort());
    const noEnv = py({ prof: base(root, { env: null }), lines }, JUDGE);
    assert.strictEqual(noEnv.entries.filter(e => e.path.startsWith('/run/user/1000/cc-socks') && e.rule === 'write-outside').length, 5,
      'without an env profile the folder is judged as before');
  });

  it('6. a read hole inside a write root is refused; the root itself stays readable (Judge)', () => {
    const root = tmp();
    const H = path.join(root, 'H'), R = path.join(H, 'R'), H2 = path.join(R, 'H2');
    fs.mkdirSync(H2, { recursive: true });
    const prof = base(root, { writes: [R], readHoles: [H, H2] });
    const r = py({ prof, lines: [open(R + '/x'), open(H2 + '/y'), open(H2 + '/y', 'O_WRONLY|O_CREAT'), open(H + '/other')] }, JUDGE);
    const got = r.entries.map(e => e.rule + ' ' + e.path);
    assert.deepStrictEqual(got.sort(), [
      'secret-read ' + H + '/other', 'secret-read ' + H2 + '/y', 'write-outside ' + H2 + '/y'].sort());
    // today's behaviour is kept for a root with no hole of its own covering p
    const r2 = py({ prof: base(root, { writes: [R], readHoles: [H] }), lines: [open(R + '/x'), open(R + '/deeper/z')] }, JUDGE);
    assert.deepStrictEqual(r2.entries, []);
  });

  it('7. the same layout in enforce agrees with the Judge', () => {
    const root = tmp();
    const H = path.join(root, 'H'), R = path.join(H, 'R'), H2 = path.join(R, 'H2');
    fs.mkdirSync(H2, { recursive: true });
    fs.writeFileSync(path.join(R, 'x'), 'plain\n');
    fs.writeFileSync(path.join(H2, 'y'), 'hidden\n');
    const prof = base(root, { mode: 'enforce', writes: [R], readHoles: [H, H2] });
    let r = box(prof, `cat "${R}/x"`);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, 'plain\n');
    r = box(prof, `cat "${H2}/y"`);
    assert.notStrictEqual(r.status, 0);
    assert.ok(!r.stdout.includes('hidden'));
    r = box(prof, `echo z > "${H2}/y"`);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /Permission denied/);
    assert.strictEqual(fs.readFileSync(path.join(H2, 'y'), 'utf8'), 'hidden\n');
  });

  it('8. watch agrees (real strace run)', { skip: TRACED }, () => {
    const root = tmp();
    const H = path.join(root, 'H'), R = path.join(H, 'R'), H2 = path.join(R, 'H2');
    fs.mkdirSync(H2, { recursive: true });
    fs.writeFileSync(path.join(R, 'x'), 'plain\n');
    fs.writeFileSync(path.join(H2, 'y'), 'hidden\n');
    const prof = base(root, { writes: [R], readHoles: [H, H2] });
    const r = box(prof, `cat "${R}/x" >/dev/null; cat "${H2}/y" >/dev/null; echo z >> "${H2}/y"`);
    assert.strictEqual(r.status, 0, r.stderr);
    const log = fs.readFileSync(prof.log.path, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(log.some(e => e.rule === 'secret-read' && e.path === H2 + '/y'));
    assert.ok(log.some(e => e.rule === 'write-outside' && e.path === H2 + '/y'));
    assert.ok(!log.some(e => e.path === R + '/x'));
  });

  it('9. area: log.areas first, then @abstract, "", two parts, one part (same as daily.js areaOf)', () => {
    const root = tmp();
    const real = path.join(root, 'real'), link = path.join(root, 'link');
    fs.mkdirSync(path.join(real, 'sub'), { recursive: true });
    fs.symlinkSync(real, link);
    const areas = [['mine', link], ['ssh', path.join(root, 'dot') + '/']];
    const prof = base(root, { log: { path: path.join(root, 'w.jsonl'), max: 50, areas } });
    const paths = [real + '/sub/f', link + '/g', real, path.join(root, 'dot', 'k'), path.join(root, 'dotty', 'k'),
      '/etc/passwd', '/a/b/c/d', '/top', '@/tmp/sock', '/'];
    const code = `
prof = m.validate(inp["prof"]); j = m.Judge(prof, "/")
print(json.dumps([j.area_of(p) for p in inp["paths"]]))`;
    const got = py({ prof, paths: paths.concat(['rel/x']) }, code);
    const daily = require('../lib/lockbox/daily.js');
    assert.deepStrictEqual(got.slice(0, 3), ['mine', 'mine', 'mine']);
    assert.strictEqual(got[3], 'ssh');
    assert.notStrictEqual(got[4], 'ssh');
    for (let i = 0; i < paths.length; i++) {
      const jsAreas = [['mine', real], ['ssh', path.join(root, 'dot')]]; // real paths on both sides
      if (paths[i].startsWith(link)) continue;   // a link path only matches by its real path in the helper
      assert.strictEqual(got[i], daily.areaOf(paths[i], jsAreas), paths[i]);
    }
    assert.strictEqual(got[got.length - 1], '');
    assert.strictEqual(got[5], '/etc');
    assert.strictEqual(got[6], '/a/b');
    assert.strictEqual(got[8], '@abstract');
  });

  it('10. tally counts distinct refused places, also past log.max; the "more" line and repeats are not counted', () => {
    const root = tmp();
    const prof = base(root, { log: { path: path.join(root, 'w.jsonl'), max: 2 } });
    const lines = [];
    for (let i = 0; i < 5; i++) lines.push(open('/zz/one/f' + i, 'O_WRONLY|O_CREAT'));
    lines.push(open('/zz/one/f0', 'O_WRONLY|O_CREAT'));        // same place again
    lines.push(open('/yy/g', 'O_WRONLY|O_CREAT'));
    const r = py({ prof, lines }, JUDGE);
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.more, 4);
    assert.deepStrictEqual(r.tally, [['write-outside', '/yy', 1], ['write-outside', '/zz/one', 5]]);
  });

  it('11. write_log appends daily lines once, later writes only the new ones, status lines count with area ""', () => {
    const root = tmp();
    const daily = path.join(root, 'data', 'daily');
    const prof = base(root, { agent: 'a'.repeat(80), log: { path: path.join(root, 'logs', 'w.jsonl'), max: 1, daily, areas: [['hub', '/hub']] } });
    const code = `
prof = m.validate(inp["prof"]); j = m.Judge(prof, "/")
for l in inp["first"]: j.feed(l)
m.write_log(prof, list(j.entries), j.more, j)
m.write_log(prof, list(j.entries), j.more, j)   # nothing new: no new lines
for l in inp["second"]: j.feed(l)
m.write_log(prof, [{"op": "watch", "path": "", "rule": "watch-leftovers", "count": 2}], 0, j)
print(json.dumps(1))`;
    py({ prof, first: [open('/hub/a', 'O_WRONLY|O_CREAT'), open('/hub/b', 'O_WRONLY|O_CREAT'), open('/qq/w/e/f', 'O_WRONLY|O_CREAT')],
      second: [open('/hub/c', 'O_WRONLY|O_CREAT')] }, code);
    const file = path.join(daily, localDay(0) + '.jsonl');
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.ok(rows.every(l => !l.includes(' ')), 'compact JSON');
    const parsed = rows.map(JSON.parse);
    assert.ok(parsed.every(r => r.a === 'a'.repeat(64) && Object.keys(r).join() === 'a,r,p,n'));
    const sum = {};
    for (const r of parsed) sum[r.r + '|' + r.p] = (sum[r.r + '|' + r.p] || 0) + r.n;
    assert.deepStrictEqual(sum, { 'write-outside|hub': 3, 'write-outside|/qq/w': 1, 'watch-leftovers|': 1 });
    assert.ok(parsed.some(r => r.r === 'write-outside' && r.p === 'hub' && r.n === 2), 'first write had 2');
    assert.ok(parsed.some(r => r.r === 'write-outside' && r.p === 'hub' && r.n === 1), 'second write only the new one');
    assert.ok(!parsed.some(r => r.r === 'more'));
    const st = fs.statSync(file);
    assert.strictEqual(st.mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(daily).mode & 0o777, 0o700);
  });

  it('12. a detached continuation writes only what came after the first write', () => {
    const root = tmp();
    const daily = path.join(root, 'daily');
    const prof = base(root, { log: { path: path.join(root, 'w.jsonl'), max: 5, daily } });
    const code = `
prof = m.validate(inp["prof"]); j = m.Judge(prof, "/")
for l in inp["first"]: j.feed(l)
m.write_log(prof, list(j.entries), j.more, j)     # the helper's own write
logged, more0 = len(j.entries), j.more
j.done = dict(j.tally)                            # what continue_watching does first in the child
for l in inp["second"]: j.feed(l)
m.write_log(prof, list(j.entries[logged:]), max(0, j.more - more0), j)
print(json.dumps(1))`;
    py({ prof, first: [open('/qq/a', 'O_WRONLY|O_CREAT')], second: [open('/qq/b', 'O_WRONLY|O_CREAT'), open('/qq/a', 'O_WRONLY|O_CREAT')] }, code);
    const rows = fs.readFileSync(path.join(daily, localDay(0) + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepStrictEqual(rows.map(r => r.n), [1, 1]);
  });

  it('13. a new day file removes day files beyond the 30 most recent days; others stay', () => {
    const root = tmp();
    const daily = path.join(root, 'daily');
    fs.mkdirSync(daily, { mode: 0o700 });
    const keep = [localDay(0), localDay(-29)], drop = [localDay(-30), localDay(-90)];
    for (const n of keep.concat(drop)) fs.writeFileSync(path.join(daily, n + '.jsonl'), '{}\n');
    fs.writeFileSync(path.join(daily, 'notes.txt'), 'x');
    fs.writeFileSync(path.join(daily, '2001-01-01.jsonl.bak'), 'x');
    fs.mkdirSync(path.join(daily, '2002-02-02.jsonl'));            // not a regular file
    fs.symlinkSync('/nonexistent', path.join(daily, '2003-03-03.jsonl'));
    fs.unlinkSync(path.join(daily, localDay(0) + '.jsonl'));       // today's file is new
    const prof = base(root, { log: { path: path.join(root, 'w.jsonl'), max: 5, daily } });
    const code = `
prof = m.validate(inp["prof"]); j = m.Judge(prof, "/")
j.feed(inp["line"]); m.write_log(prof, list(j.entries), j.more, j); print(1)`;
    py({ prof, line: open('/qq/a', 'O_WRONLY|O_CREAT') }, code);
    const left = fs.readdirSync(daily).sort();
    assert.ok(left.includes(localDay(0) + '.jsonl') && left.includes(localDay(-29) + '.jsonl'));
    for (const n of drop) assert.ok(!left.includes(n + '.jsonl'), n);
    assert.ok(left.includes('notes.txt') && left.includes('2001-01-01.jsonl.bak') && left.includes('2002-02-02.jsonl'));
    assert.ok(fs.lstatSync(path.join(daily, '2003-03-03.jsonl')).isSymbolicLink());
    // an existing day file is not a reason to sweep
    fs.writeFileSync(path.join(daily, localDay(-200) + '.jsonl'), '{}\n');
    py({ prof, line: open('/qq/b', 'O_WRONLY|O_CREAT') }, code);
    assert.ok(fs.existsSync(path.join(daily, localDay(-200) + '.jsonl')));
  });

  it('14. a daily count that cannot be written changes nothing else', () => {
    const root = tmp();
    const blocker = path.join(root, 'file');
    fs.writeFileSync(blocker, 'x');
    const logPath = path.join(root, 'logs', 'w.jsonl');
    // the daily folder lies below a plain file; and today's file is a symlink (O_NOFOLLOW)
    const link = path.join(root, 'dl');
    fs.mkdirSync(link);
    fs.symlinkSync(path.join(root, 'target'), path.join(link, localDay(0) + '.jsonl'));
    for (const daily of [path.join(blocker, 'sub'), link]) {
      const prof = base(root, { log: { path: logPath, max: 5, daily } });
      const code = `
prof = m.validate(inp["prof"]); j = m.Judge(prof, "/")
j.feed(inp["line"]); m.write_log(prof, list(j.entries), j.more, j); print(1)`;
      py({ prof, line: open('/qq/a', 'O_WRONLY|O_CREAT') }, code);
    }
    const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.strictEqual(rows.length, 2, 'the watch log got both lines');
    assert.ok(!fs.existsSync(path.join(root, 'target')), 'a link was not followed');
  });

  it('15. no daily folder in the profile: nothing is written there', () => {
    const root = tmp();
    const prof = base(root, {});
    py({ prof, line: open('/qq/a', 'O_WRONLY|O_CREAT') }, `
prof = m.validate(inp["prof"]); j = m.Judge(prof, "/")
j.feed(inp["line"]); m.write_log(prof, list(j.entries), j.more, j); print(1)`);
    assert.deepStrictEqual(fs.readdirSync(root).sort(), ['logs']);
  });

  it('16. a real watch run writes the daily file next to the log', { skip: TRACED }, () => {
    const root = tmp();
    const daily = path.join(root, 'daily');
    const prof = base(root, { log: { path: path.join(root, 'logs', 'w.jsonl'), max: 50, daily } });
    const r = box(prof, 'echo hi > /var/tmp/lockbox-clients-never-' + process.pid + '.txt; rm -f /var/tmp/lockbox-clients-never-' + process.pid + '.txt');
    assert.strictEqual(r.status, 0, r.stderr);
    const rows = fs.readFileSync(path.join(daily, localDay(0) + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(rows.some(x => x.r === 'write-outside' && x.p === '/var/tmp' && x.a === 'sam' && x.n >= 1));
  });
});
