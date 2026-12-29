'use strict';
// Redirect spacing and glued redirections: a redirection with no blank before it to a protected path is a write, a program with
// the redirection glued to its name is still that program, full-path write verbs and sort -o write where the bare name does, and
// shell-scan's spaceRedirects puts the blank in. Commands are only classified, never run.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('policy-spacing-iso-');
const tp = require(path.join(ISO.lib, 'tool-policy'));
const { spaceRedirects } = require(path.join(ISO.lib, 'shell-scan'));
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const WS = path.join(ISO.inst, 'workspaces', 'worker');
const classify = (c, byAction) => tp.classifyCommand(c, { cwd: WS, roots: [WS], agentName: 'worker', byAction });
const both = (c, fn) => { fn(classify(c, false), c, false); fn(classify(c, true), c, true); };

test('a redirection with no blank before it to a protected path is a write', () => {
  const cases = [
    'echo x>/etc/passwd',
    'echo x>>/etc/crontab',
    'ls 2>/etc/passwd',
    'ls&>/etc/passwd',
    'ls&>>/etc/passwd',
    'echo x>|/etc/passwd',
    'echo x<>/etc/passwd',
    'echo x>&/etc/passwd',
    'echo x>/dev/sda',
    'echo x>"/etc/passwd"',
    "echo 'x'>/etc/passwd",
    'echo x>\\\n/etc/passwd',
    '{ ls; }>/etc/passwd',
    '(ls)>/etc/passwd',
    'if true; then ls; fi>/etc/passwd',
    'for i in a; do ls; done>/etc/passwd',
    'f() { ls; }>/etc/passwd',
    'echo $(ls)>/etc/passwd',
    'echo `ls`>/etc/passwd',
    'cat <(ls)>/etc/passwd',
    '[[ a ]]>/etc/passwd',
    '((1))>/etc/passwd',
    'ls 3>&1>/etc/passwd',
    'ls >f>/etc/passwd',
    'ls {fd}>/etc/passwd',
    "bash -c 'echo x>/etc/passwd'",
    "bash>/dev/null -c 'echo x >/etc/passwd'",
    'cat <<EOF>/etc/passwd\nhi\nEOF',
    "sh>/dev/null <<EOF\necho x >/etc/passwd\nEOF",
    'sh <<EOF\necho x>/etc/passwd\nEOF',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => {
      assert.strictEqual(x.cls, 'admin', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
      assert.strictEqual(x.rule, 'protected-write', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
    });
  }
});

test('the target is read also between escaped quotes and in ANSI quotes', () => {
  for (const cmd of ['echo \\" >/etc/passwd \\"', "echo \\' >/etc/passwd \\'", "echo x >$'\\x2fetc/passwd'"]) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'admin', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('a program with a redirection glued to its name is still that program', () => {
  const cases = [
    ['reboot>/dev/null', 'destroy', 'power'],
    ['/sbin/reboot>/dev/null', 'destroy', 'power'],
    ['reboot</dev/null', 'destroy', 'power'],
    ['kill>/dev/null 1', 'destroy', 'kill-process'],
    ['git push>/dev/null', 'send', 'git-push'],
    ['nc>/dev/null h 1', 'send', 'raw-network'],
    ['tee>/dev/null /etc/passwd', 'admin', 'protected-write'],
    ['cp>/dev/null a /etc/passwd', 'admin', 'protected-write'],
  ];
  for (const [cmd, cls, rule] of cases) {
    both(cmd, (x, c, b) => {
      assert.strictEqual(x.cls, cls, `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
      assert.strictEqual(x.rule, rule, `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
    });
  }
});

test('write programs by their full path write like the bare name', () => {
  const cases = [
    '/usr/bin/tee /etc/passwd',
    'echo x | /usr/bin/tee -a /etc/passwd',
    '/bin/cp a /etc/passwd',
    '/bin/mv a /etc/passwd',
    '/usr/bin/install a /etc/passwd',
    '/bin/ln -s a /etc/passwd',
    '/usr/bin/touch /etc/x',
    '/bin/chmod 644 /etc/passwd',
    '/bin/rm /etc/passwd',
    '/bin/sed -i s/a/b/ /etc/passwd',
    'tee /etc/passwd',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'admin', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('sort writes the file its -o names', () => {
  for (const cmd of ['sort -o /etc/passwd f', 'sort -o/etc/passwd f', 'sort --output=/etc/passwd f', 'sort --output /etc/passwd f',
    'sort -uo /etc/passwd f', 'sort f -o /etc/passwd', '/usr/bin/sort -o /etc/passwd f', 'env LC_ALL=C sort -o /etc/passwd f']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'admin', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
  both('sort -o out f', (x, c, b) => { assert.strictEqual(x.cls, 'write_inside', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  for (const cmd of ['sort -t o /etc/passwd']) {
    both(cmd, (x, c, b) => {
      assert.ok(x.cls !== 'admin' && x.cls !== 'write_inside', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
    });
  }
  for (const cmd of ['sort f', 'grep sort -o f']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'read', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test("a write inside the agent's own folders stays allowed", () => {
  for (const cmd of ['echo x>f', 'echo x>./out', 'echo x>>notes.md', 'ls>a/b.txt 2>&1', 'tee f', '{ ls; }>f']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'write_inside', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('what is no redirection stays as it was', () => {
  const cases = [
    '[[ a>b ]]',
    '[[ $a>$b && $c<$d ]] && ls',
    '((a>3)) && ls',
    'echo $((a>3))',
    'for ((i=9;i>3;i--)); do ls; done',
    'echo ${x/>/y}',
    "echo 'a>/etc/passwd'",
    'echo "a>/etc/passwd"',
    'echo a\\>/etc/passwd',
    "grep -c '=>' f",
    "awk '$1>3' f",
    'ls 2>&1',
    'ls>&2',
    'ls>/dev/null 2>&1',
    'ls # a>/etc/passwd',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'read', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test("a pipe into a shell over a new line or in a group, and a shell reading a substitution, meet the word rules", () => {
  for (const cmd of ['echo reboot |\nsh', 'echo reboot | (head -c0; sh)', 'echo reboot | { cat f; sh; }', 'bash <(echo reboot)', 'echo reboot | sh>/dev/null']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'destroy', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('two subshells written ((a);(b)) are no arithmetic: a write in them is seen', () => {
  for (const cmd of ['((echo y>/etc/passwd);(echo))', '((:);echo y>/etc/passwd;(:))', '((echo y>/etc/passwd)&&(echo))', 'echo $((echo y>/etc/passwd);(echo))',
    'if ((echo y>/etc/passwd);(echo)); then :; fi', "bash -c '((echo y>/etc/passwd);(echo))'", '((tee /etc/passwd);(echo))', '((ls)>/etc/passwd)',
    'echo "$((echo y>/etc/passwd);(:))"', 'x="$((echo y>/etc/passwd)|(:))"', 'cat <<E\n$((echo y>/etc/passwd);(:))\nE', 'echo "$((echo y>&/etc/passwd);(:))"', '((echo \'a\'>/etc/passwd);(:))']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'admin', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
  for (const cmd of ['(( (a>3) + (b>2) ))', '(((a>3)))', '((a>(3)))']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'read', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('an odd blank (no-break space) belongs to the word: glued and spaced get the same class', () => {
  for (const cmd of ['tee /etc/passwd\u00a0>/dev/null', 'reboot\u00a0>/dev/null', 'echo x\u00a0>/etc/passwd', '/bin/cp a /etc/x\u00a0>/dev/null']) {
    const spaced = cmd.replace('\u00a0>', '\u00a0 >');
    for (const b of [false, true]) assert.strictEqual(classify(cmd, b).cls, classify(spaced, b).cls, `by action ${b}: ${JSON.stringify(cmd)}`);
  }
  const list = (c) => tp.pathsOf(c, { cwd: WS, roots: [WS], agentName: 'worker' }).writes;
  const want = list('tee /etc/x\u00a0 >/dev/null');
  assert.ok(want.length === 1 && list('tee /etc/x\u00a0>/dev/null').includes(want[0]), JSON.stringify(want));
});

test('comparisons in a function or coproc body, and /dev/null as a file to write, raise nothing', () => {
  for (const cmd of ['function f { [[ a>b ]]; }', 'coproc { [[ a>b ]]; }', 'f() { [[ a>b ]]; }', 'sort -o /dev/null f', 'ls | /usr/bin/tee /dev/null', '/bin/cp a /dev/null']) {
    both(cmd, (x, c, b) => { assert.ok(['read', 'read_outside'].includes(x.cls), `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('a glued /dev/null or standard stream before the closing bracket is no write', () => {
  for (const cmd of ['x=$(ls>/dev/null)', 'echo $(echo a>/dev/stderr)', 'diff <(ls>/dev/null) <(ls)', 'for f in $(ls>/dev/null); do echo; done', 'n=$(ls | wc -l>/dev/null)', 'x=`ls>/dev/null`', "sh -c 'echo $(ls>/dev/null)'"]) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'read', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
  for (const cmd of ['x=$(ls>/dev/null)>/etc/passwd', 'x=$(ls>/dev/null; echo y>/etc/passwd)', 'cat <(ls>/dev/null)2>/etc/passwd', 'x=`ls>/dev/null`>/etc/passwd', 'x=`ls>/dev/null; echo y>/etc/passwd`', "sh -c 'echo $(ls>/dev/null)>/etc/passwd'", "sh -c 'echo $(ls>/dev/null)'>/etc/passwd"]) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'admin', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('a command the lexer can not read for sure: the blanks go in outside quotes only', () => {
  assert.strictEqual(spaceRedirects(`((a) ;(b)) 'x'>f ">report" "y"2>g z\u00a0>h`), `((a) ;(b)) 'x' >f ">report" "y"2 >g z\u00a0 >h`);
  assert.strictEqual(spaceRedirects(`((a);(b)); printf '%s' 'part'2026>out x7>y 2>z a\\ 3>w`), `((a);(b)); printf '%s' 'part'2026 >out x7 >y 2>z a\\ 3 >w`);
  assert.ok(tp.pathsOf('((ls);(ls)); tee "/etc/>report"', { cwd: WS, roots: [WS], agentName: 'worker' }).writes.every(p => !p.includes(' >')));
});

test('spaceRedirects', () => {
  const cases = [
    ['a>b', 'a >b'],
    ['a 2>b', 'a 2>b'],
    ['a2>b', 'a2 >b'],
    ['a>b>c', 'a >b >c'],
    ['a&>b', 'a &>b'],
    ["echo 'a>b'>c", "echo 'a>b' >c"],
    ['[[ a>b ]]>c', '[[ a>b ]] >c'],
    ['cat <<E>f\na>b\nE', 'cat <<E >f\na>b\nE'],
    ['ls # a>b', 'ls # a>b'],
    ['ls 2>&1', 'ls 2>&1'],
  ];
  for (const [cmd, want] of cases) {
    assert.strictEqual(spaceRedirects(cmd), want, `${JSON.stringify(cmd)} -> spaceRedirects gave ${JSON.stringify(spaceRedirects(cmd))}, wanted ${JSON.stringify(want)}`);
  }
});

test('the lockbox list names the target of a glued redirection', () => {
  const got = tp.pathsOf('echo x>/etc/passwd', { cwd: WS, roots: [WS], agentName: 'worker' }).writes;
  assert.ok(got.includes('/etc/passwd'), `tp.pathsOf('echo x>/etc/passwd') -> writes ${JSON.stringify(got)}, which should include '/etc/passwd'`);
});