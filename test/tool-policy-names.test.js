'use strict';
// Command strings only: a file of code or text with a power word in its name passes, every real restart form stays
// refused, and names, substitutions and brackets are judged where they really land. Nothing here is ever run.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('policy-names-iso-');
const tp = require(path.join(ISO.lib, 'tool-policy'));
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const WS = path.join(ISO.inst, 'workspaces', 'worker');
const classify = (c, byAction) => tp.classifyCommand(c, { cwd: WS, roots: [WS], agentName: 'worker', byAction });
const both = (c, fn) => { fn(classify(c, false), c, false); fn(classify(c, true), c, true); };

test('a file of code or text with a power word in its name passes', () => {
  const cases = [
    'node research/daily/reboot-check.mjs',
    'node "research/daily/reboot-check.mjs"',
    'timeout 60 node reboot-check.mjs 2>&1 | tail -5',
    'node halt-watch.js; echo $?',
    'cat docs/reboot-plan.txt',
    'git add a/shutdown-notes.md',
    'ls pre-reboot-a.test.js',
    'node poweroff-x.cjs && node kexec-y.ts',
    './reboot-check.mjs',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'read', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('every real restart form stays refused', () => {
  const cases = [
    'reboot',
    '/sbin/reboot',
    'systemctl reboot',
    'systemctl start reboot.target',
    'systemctl start reboot-check.js',
    'systemd-run --property=SuccessAction=reboot-force /usr/bin/true',
    'busctl call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager Reboot b false',
    'shutdown -h now',
    'kexec -e',
    'init 6',
    'echo b > /proc/sysrq-trigger',
    'sh -c "reboot"',
    'echo reboot | sh',
    'node -e "require(\'child_process\').execSync(\'reboot\')"',
    'python3 -c "import os; os.system(\'reboot\')"',
    'reboot -f',
    'reboot --force',
    'reboot;x.js',
    'reboot x.js',
    '$(reboot).js',
    'reboot\n-check.mjs',
    'node reboot-check.mjs; reboot',
    'node reboot-check.mjs && shutdown now',
    'node /x/reboot/run-a.sh ; reboot',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => {
      assert.strictEqual(x.cls, 'destroy', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
      assert.strictEqual(x.rule, 'power', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
    });
  }
  for (const cmd of ['sudo reboot', 'ssh host reboot']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'destroy', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('a name that could be cut down to the bare word is not let through', () => {
  const cases = [
    'echo reboot-check.mjs | cut -d- -f1 | sh',
    'echo reboot-check.mjs | xargs -I{} {}',
    'printf reboot-check.mjs | xargs -d- -n1 env',
    'x=reboot-check.mjs; ${x%-check.mjs}',
    'set -- reboot-check.mjs; ${1%-check.mjs}',
    'printf %.6s reboot-check.mjs > f; sh f',
    'echo reboot-check.mjs | sed \'s/-.*//e\'',
    'echo reboot-check.mjs | awk -F- \'{system($1)}\'',
    'eval reboot-check.mjs',
    'lua -e "os.execute(string.sub(arg[1],1,6))" reboot-check.mjs',
    'busybox reboot-check.mjs',
    'sh < reboot-check.txt',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => {
      assert.ok(['destroy', 'admin'].includes(x.cls), `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
    });
  }
});

test('a pipe into a shell after a new line or in a group, and an option that writes a system file, keep the refusal; exec with the word rules', () => {
  for (const cmd of ['echo reboot-check.mjs |\n\n cut -d- -f1 |\n\n sh', 'echo reboot-check.mjs | cut -d- -f1 | (head -c0; sh)', 'echo reboot-check.mjs | cut -d- -f1 | { cat f; bash; }',
    'sort -o /etc/crontab reboot-check.txt', 'cat reboot-check.txt | sort -o/etc/cron.d/x']) {
    both(cmd, (x, c, b) => { assert.ok(['destroy', 'admin'].includes(x.cls), `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
  // by action this passes with any file name
  assert.strictEqual(classify('exec <reboot-check.txt; sh', false).cls, 'destroy');
});

test('a process substitution that reads passes', () => {
  const cases = [
    'grep -n -i executor <(crontab -l 2>/dev/null)',
    'git log -1 --oneline; grep -n -E "A *=|B *=" lib/x.js | cut -c1-160; echo "--- 6:30 test"; grep -n -i executor <(crontab -l 2>/dev/null)',
    'crontab -l 2>/dev/null | grep x',
    'cat <(cat <(ls 2>/dev/null))',
    'echo x $(ls 2>/dev/null)',
    'diff <(ls a 2>/dev/null) <(ls b 2>/dev/null)',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'read', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('a real write inside or behind a substitution stays refused', () => {
  const cases = [
    'cat <(echo x >/dev/sda)',
    'cat <(echo x >/etc/passwd)',
    'echo x | tee >(cat >/dev/sda)',
    'echo $(echo x >/dev/sda)',
    'echo `echo x >/dev/sda`',
    'cat <(cat <(echo x >/etc/passwd))',
    'cat <(ls 2>/dev/null) >/etc/passwd',
    'cat <(ls 2>/dev/null)>/etc/passwd',
    'cat <(ls 2>/dev/null)2>/etc/passwd',
    'cat <(echo x>/etc/passwd 2>/dev/null)',
    'cat <(echo x >/tmp/a2>/etc/passwd 2>/dev/null)',
    'echo x > "/dev/x)"',
    'cat <(echo x > /etc/a\\)b)',
    'cat <(echo x >/dev/null)/../../etc/passwd >/etc/passwd',
    // a write glued to the word before it, in another part of the same command
    'cat <(echo $(ls 2>/dev/null))>&/etc/passwd',
    'cat <(echo "$(cat a >f)")&>"/dev/x)" <(ls 2>/dev/null)',
    'cat <(ls 2>/dev/null); echo x>/etc/passwd',
    'cat <(echo x >1>/etc/passwd 2>/dev/null)',
    'cat <(echo x > 12>/etc/passwd 2>/dev/null)',
    'cat <(echo x >|1>/etc/passwd 2>/dev/null)',
    'cat <(echo x >| 12>/etc/passwd 2>/dev/null)',
    // a crontab write next to a closed /dev/null stays as strict as it was
    'crontab <(echo x 2>/dev/null)',
    'crontab -u sam <(echo x 2>/dev/null)',
    'cat <(crontab -l 2>/dev/null) | crontab -',
    'cat <(ls 2>/dev/null); crontab -e',
    'cron""tab <(echo x 2>/dev/null)',
  ];
  for (const cmd of cases) {
    both(cmd, (x, c, b) => {
      assert.ok(['admin', 'write_outside', 'destroy'].includes(x.cls), `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
    });
  }
});

test('a bracket inside an expansion does not hide the rest of the target: protected as with the bracket left out', () => {
  for (const cmd of ['echo y > ${x/)/}/etc/passwd', 'echo y > ${x:-)}/etc/passwd', 'echo y >> ${x/)/}/etc/crontab', 'echo y > ${x#)}/var/spool/cron/crontabs/root']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'admin', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});

test('the lockbox list: a closed /dev/null adds nothing, a real write inside a substitution is listed by its exact path', () => {
  const opts = { cwd: WS, roots: [WS], agentName: 'worker' };
  assert.deepStrictEqual(tp.pathsOf('grep x <(ls 2>/dev/null)', opts).writes, []);
  assert.ok(tp.pathsOf('cat <(echo x >/etc/passwd)', opts).writes.includes('/etc/passwd'));
});

test('a file name that is only a part of a quoted word does not count as one', () => {
  for (const cmd of ['node "a "reboot-check.mjs', 'node reboot-check.mjs"x y"']) {
    const x = classify(cmd, false);   // by action such a word is data, as before
    assert.strictEqual(x.cls, 'destroy', `${JSON.stringify(cmd)} -> ${JSON.stringify(x)}`);
  }
  assert.strictEqual(classify('node --run="reboot-check.mjs"', true).cls, 'destroy');
});

test('an escaped or quoted bracket belongs to the file name', () => {
  both('echo x > a\\)b', (x, c, b) => {
    assert.ok((x.paths || []).includes(path.join(WS, 'a)b')), `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
  });
  both('echo x > "a)b"', (x, c, b) => {
    assert.ok((x.paths || []).includes(path.join(WS, 'a)b')), `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`);
  });
});

test('crontab: what this change leaves as it was', () => {
  both('crontab -r', (x, c, b) => { assert.strictEqual(x.cls, 'destroy', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  // pinned as it is today, not a judgement that it is right
  for (const cmd of ['crontab -', 'crontab f', 'crontab -e', 'echo x | crontab -']) {
    both(cmd, (x, c, b) => { assert.strictEqual(x.cls, 'read', `by action ${b}: ${JSON.stringify(c)} -> ${JSON.stringify(x)}`); });
  }
});