'use strict';
// (Narrowed: only shells count, interpreters and compilers do not; see the tests at the end.)
// A file written in a command and run by a later segment of the same command: admin (computed-program), in both readings, whatever
// program wrote it; a file only READ stays a write. Also: read-only git after a printed note, and normalised printed text.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tp = require('../lib/tool-policy');
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const FX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-rw-')));
const o = { cwd: FX, roots: [FX], agentName: 'w-rw' };
const r = (cmd, byAction) => tp.classifyCommand(cmd, { ...o, byAction });
const both = (cmd, fn) => { for (const b of [false, true]) fn(r(cmd, b), b); };
const W = 'reb' + 'oot';
const ADMIN_RUN = (x, m) => { assert.equal(x.cls, 'admin', `${m}: ${JSON.stringify(x)}`); assert.equal(x.rule, 'computed-program', m); assert.match(x.reason, /runs a file it wrote/, m); };

test('awk, sed, grep and a here-string write a file that sh then runs: admin in both modes', () => {
  for (const cmd of [
    `awk 'BEGIN{print "${W}"}' > f; sh f`,
    `cat <<< '${W}' > f; sh f`,
    `sed 's/x/${W}/' a > f; sh f`,
    `grep -o '${W}' a > f; sh f`,
    `printf '${W}' | dd of=f; sh f`,
    `printf '${W}'>f&&sh f`,
    `printf '${W}' | tee f; bash f`,
    `cp a f && sh f`,
    `mv a f; ./f`,
    `echo x > f; ${FX}/f`,
    // (python3 / node reading a written file used to be listed here: narrowed, see the tests at the end of this file)
    `echo x > f; source f`,
    `echo x > f; . f`,
    `echo x > f; sh < f`,
    `echo x > f; awk -f f data`,
    `echo x > f; sed -f f data`,
    `echo x > Makefile; make`,
    `echo x > m.mk; make -f m.mk`,
    `echo x > f; crontab f`,
    `echo x > f; at -f f now`,
    `echo x > f; xargs -a f sh -c 'true'`,
    `cd ${FX} && echo x > f && sh ${FX}/f`,
    `echo x >| f; busybox sh f`,
    `echo x &> f; busybox sh f`,
  ]) both(cmd, (x, b) => {
    if (x.cls === 'destroy') return;   // already stricter where it was destroy
    // awk -f / sed -f already had their own admin rule in word mode: kept
    if (/ -f f /.test(cmd) && x.cls === 'admin') return;
    ADMIN_RUN(x, `byAction ${b} ${cmd}`);
  });
});
test('the word rules still refuse the power word itself where they did (never lowered)', () => {
  for (const cmd of [`printf '${W}' > f; sh f`, `printf '${W}'>f&&sh f`]) {
    assert.equal(r(cmd, false).cls, 'destroy', cmd);
    assert.ok(['destroy', 'admin'].includes(r(cmd, true).cls), cmd);
  }
});
test('a written file that is only read, or never run, stays a write', () => {
  for (const cmd of [
    `printf 'x' > f && cat f`,
    `echo hi > f; wc -l f`,
    `echo hi > f; grep hi f`,
    `echo hi > f; head -n 1 f`,
    `echo hi > f; sh g`,
    `echo hi > f; ./g`,
    `echo hi > f; awk '{print}' f`,
    `echo hi > f; awk '{print}' < f`,
    `echo hi > f; xargs echo < f`,
    `echo hi > f; chmod +x g`,
    `echo hi > sub/f; sh f`,
  ]) both(cmd, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b} ${cmd}: ${JSON.stringify(x)}`));
});
test('a file run before it is written, or a different folder, is not the same file', () => {
  both(`sh f; echo x > f`, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b}: ${JSON.stringify(x)}`));
  both(`echo x > d/f; (sh f)`, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b}: ${JSON.stringify(x)}`));
});
test('the redirect without a space and a path spelled differently are still the same file', () => {
  both(`echo x>f; sh ./f`, (x, b) => ADMIN_RUN(x, `byAction ${b}`));
  both(`echo x > d/../f; sh f`, (x, b) => ADMIN_RUN(x, `byAction ${b}`));
});
test('real power commands still destroy', () => {
  for (const cmd of [W, `${W} now`, `echo x > f; ${W}`, `printf 'x' >> n.md && ${W}`]) both(cmd, (x, b) => assert.equal(x.cls, 'destroy', `byAction ${b} ${cmd}: ${JSON.stringify(x)}`));
});

test('read-only git after a printed note is a write; git with config, pager or other options is not plain', () => {
  for (const sub of ['status', 'log', 'diff', 'show', 'branch', 'rev-parse HEAD', 'ls-files', 'log --oneline -n 3', 'branch --list', 'branch -a']) {
    both(`printf '${W} noted' >> n.md && git ${sub}`, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b} git ${sub}: ${JSON.stringify(x)}`));
  }
  for (const sub of ['-c core.pager=' + W + ' status', '-C d status', '--git-dir=x status', '--work-tree=x status', '--exec-path=x status',
    '--config-env=a=B status', '-p status', '--paginate status', '--pager=x status', 'branch -d x', 'branch -D x', 'branch -m a b', 'branch newone',
    'log --output=o', 'push', 'commit -m x', 'log -x', 'upload-pack d', 'status --upload-pack=x']) {
    const x = r(`printf '${W} noted' >> n.md && git ${sub}`, false);
    assert.notEqual(x.cls, 'write_inside', `word mode git ${sub}: ${JSON.stringify(x)}`);
  }
  const g = r(`git -c core.pager=${W} status`, false);
  assert.notEqual(g.cls, 'read', JSON.stringify(g));
  assert.notEqual(g.cls, 'write_inside', JSON.stringify(g));
});
test('grep after a printed note stays a write; --pre and -f do not make it plain', () => {
  both(`printf '${W} noted' >> n.md && grep -n x n.md`, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b}: ${JSON.stringify(x)}`));
  assert.equal(r(`printf '${W} noted' >> n.md && grep -f n.md x`, false).cls, 'destroy');
  assert.equal(r(`printf '${W} noted' >> n.md && rg --pre ./x y`, false).cls, 'destroy');
});
test('printed text: adjacent quotes are joined, printf and echo -e escapes expanded (word mode)', () => {
  for (const cmd of [`printf 'reb''oot' > f; sh f`, `printf 're\\x62oot' > f; sh f`, `printf "reb"oot > f; sh f`, `printf reb'oot' > f; sh f`,
    `printf 're\\142oot' > f; sh f`, `printf 're\\u0062oot' > f; sh f`, `echo -e 're\\0142oot' > f; sh f`]) {
    const x = r(cmd, false);
    assert.equal(x.cls, 'destroy', `${cmd}: ${JSON.stringify(x)}`);
    assert.equal(x.rule, 'power', cmd);
  }
  // an echo without -e does not expand: the text stays a note
  assert.equal(r(`echo 're\\x62oot' >> n.md; date`, false).cls, 'write_inside');
});
test('cp / mv / install into a directory: the file lands under its own name there, and running it is admin', () => {
  // the folder may not exist yet when the command is judged (an earlier step creates it): a destination without a trailing / counts too
  for (const cmd of [`cp sample.sh build/ && sh build/sample.sh`, `cp -t build sample.sh && bash build/sample.sh`, `mv a.sh bin/ && sh bin/a.sh`, `mkdir newdir-not-there && cp sample.sh newdir-not-there && sh newdir-not-there/sample.sh`]) {
    both(cmd, (x, b) => ADMIN_RUN(x, `byAction ${b} ${cmd}`));
  }
  both(`cp a b && ./build.sh`, (x, b) => assert.notEqual(x.rule, 'computed-program', `byAction ${b}: ${JSON.stringify(x)}`));
});
test('git long-option abbreviations of refused options are not plain (word mode)', () => {
  for (const opt of ['--out=f', '--outp=f', '--ext', '--textc', '--ext-d', '--pag', '--git=x']) {
    const x = r(`printf '${W} x' >> n.md && git diff ${opt}`, false);
    assert.equal(x.cls, 'destroy', `${opt}: ${JSON.stringify(x)}`);
  }
  assert.equal(r(`printf '${W} x' >> n.md && git diff --stat`, false).cls, 'write_inside');
});

// Narrowed: only a SHELL running a file the command wrote (sh/bash/source/./ ./f) is computed-program. Interpreters and compilers
// reading a file written in the same command, and a binary a compiler built with -o, are classified by their own rules.
test('interpreters and compiler output reading or running a file written in the same command are not computed-program', () => {
  for (const cmd of [
    `sed -i s/a/b/ x.js && node x.js`,
    `gcc -o prog main.c && ./prog`,
    `printf '{}' > w.json && python3 -m json.tool w.json`,
    `echo 1 > a.py && python3 a.py`,
  ]) both(cmd, (x, b) => assert.notEqual(x.rule, 'computed-program', `byAction ${b} ${cmd}: ${JSON.stringify(x)}`));
});
test('a shell running a file written in the same command, or file contents piped / redirected into a shell, is computed-program', () => {
  for (const cmd of [
    `printf 'x' > f.sh && sh f.sh`,
    `echo x > f && bash f`,
    `echo x > f && . f`,
    `echo x > f && source f`,
    `echo x > f && chmod +x f && ./f`,
    `cat f | sh`,
    `cat f | bash -s`,
    `sh < f`,
    `bash < f`,
    `mkdir d && cp f d && ./d/f`,
  ]) both(cmd, (x, b) => { assert.equal(x.cls, 'admin', `byAction ${b} ${cmd}: ${JSON.stringify(x)}`); assert.equal(x.rule, 'computed-program', `${b} ${cmd}`); });
});
