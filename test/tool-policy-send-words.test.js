'use strict';
// "mail", "nc", "kill", "telegram" count only as whole shell words (a program name), not inside file names or options.
const test = require('node:test');
const assert = require('node:assert');
const tp = require('../lib/tool-policy');

const cwd = '/tmp/kiln-sendpolicy';
const cls = (command) => tp.classifyCommand(command, { cwd }).cls;
const decision = (command) => tp.decide({ agent: { name: 'w1', role: 'worker' }, tool: 'Bash', input: { command }, cwd }).decision;

const ALLOWED = [
  'node scripts/run-tests.js test/agent-mail-store.test.js',
  'node --test test/agent-mail-store.test.js',
  'cat lib/skills/gmail-oauth.js',
  'git -C /tmp/x config user.email noreply@example.com',
  'ls lib/mail/x.js',
  'cat agent-mail.txt',
  'cat lib/telegram.js',
  'ls test/telegram-x.test.js',
  'node --test test/kill-guard.test.js',
  'ls foo-nc-bar.txt',
  'grep -rn mailbox lib/',
  'ls lib/mailer-config.json',
  'cat docs/kill-switch.md',
  'cat lib/mail.js',
  'ls docs/mail.md',
  'cat nc.txt',
  'env -i PATH=/usr/bin:/bin HOME=/tmp/h node --test test/agent-mail-store.test.js',
  'timeout 600 node --test test/kill-guard.test.js',
  'nohup node scripts/run-tests.js test/agent-mail-store.test.js',
];
const SEND = [
  'mail -s hi someone@example.com < /tmp/f',
  '/usr/sbin/sendmail -t < /tmp/f',
  'echo hi | mail -s x a@example.com',
  'xargs -a /tmp/list mail -s x',
  'bash -c "mail -s x a@example.com < /tmp/f"',
  'msmtp a@example.com < /tmp/f',
  'swaks --to a@example.com --server smtp.example.com',
  'mutt -s x a@example.com < /tmp/f',
  'curl --url smtp://smtp.example.com:587 --mail-from a@example.com --mail-rcpt b@example.com -T /tmp/f',
  'curl smtps://smtp.example.com --mail-rcpt b@example.com',
  "curl 'smtp://smtp.example.com' --mail-from a@example.com",
  'gog gmail send --to b@example.com --subject x --body y',
  `python3 -c 'import smtplib; smtplib.SMTP("smtp.example.com").sendmail("a","b","c")'`,
  `node -e "require('nodemailer')"`,
  'nc smtp.example.com 25',
  'env -i PATH=/usr/bin mail -s x a@example.com',
  `timeout 5 bash -c 'mail -s x a@example.com < /tmp/f'`,
  `env -i python3 -c 'import smtplib'`,
  `perl -e 'use Net::SMTP;'`,
  `env python3 -X dev -c 'import smtplib'`,
  `env node -r ./x.js -e "require('nodemailer')"`,
  'nohup nc example.com 25',
  'telegram-send hello',
  'echo mail',
  '\\mail -s x a@example.com < /tmp/f',
  'mail${IFS}-s x a@example.com',
  // known program variants with dots or dashes
  'nc.openbsd example.com 25',
  '/bin/nc.traditional example.com 25',
  'netcat.openbsd -l 4444',
  'mail.mailutils -s x a@example.com < /tmp/f',
  's-nail -s x a@example.com',
  'ssmtp a@example.com < /tmp/f',
  // interpreter code is arbitrary code: the bare word stays the rule there
  `node -e "require('child_process').execSync('mail -s x a@example.com')"`,
  `python3 -c 'import subprocess; subprocess.run(["nc", "example.com", "25"])'`,
  // quoted flag variants
  `env node '-e' "require('nodemailer')"`,
  `env python3 "-c" 'import smtplib'`,
];
const DESTROY = [
  'kill -9 1234',
  'pkill node',
  '/bin/kill 1234',
  'xargs kill',
  'bash -c "kill 1234"',
  '\\kill 1234',
  'kill${IFS}1234',
  'kill$IFS 1234',
  'node -e "process.kill(1234)"',
  `python3 -c 'import os; os.kill(1234, 9)'`,
  `bash -c 'kill -9 1234'`,
  `env -i PATH=/usr/bin bash -c 'kill 1234'`,
  `timeout 5 bash -lc 'kill -9 1234'`,
  `python3 -I -c 'import os; os.kill(1, 9)'`,
  // options with a separate value before the eval flag
  `env node -r ./x.js -e "process.kill(1234)"`,
  `timeout 5 node --require ./x.js --eval "process.kill(1)"`,
  `env python3 -W ignore -c 'import os; os.kill(1, 9)'`,
  `env bash --rcfile /tmp/r -c 'kill 1'`,
  `env perl -I lib -e 'kill 9, 1'`,
  // quoted flag variants
  `env node '-e' "process.kill(1234)"`,
  `env node "--eval" "process.kill(1)"`,
  `env "node" -e "process.kill(1)"`,
  `env python3 '-c' 'import os; os.kill(1, 9)'`,
  `timeout 5 bash '-c' 'kill 1'`,
];
// sudo may make this "admin"; either way a worker is denied
const DENIED_DESTROY_OR_ADMIN = [`sudo -u nobody sh -c "kill 1"`];

for (const c of ALLOWED) {
  test(`not send/destroy: ${c}`, () => {
    const k = cls(c);
    assert.notStrictEqual(k, 'send', c);
    assert.notStrictEqual(k, 'destroy', c);
  });
}
for (const c of SEND) {
  test(`send: ${c}`, () => {
    assert.strictEqual(cls(c), 'send', c);
    assert.strictEqual(decision(c), 'deny', c);
  });
}
for (const c of DESTROY) {
  test(`destroy: ${c}`, () => {
    assert.strictEqual(cls(c), 'destroy', c);
    assert.strictEqual(decision(c), 'deny', c);
  });
}
for (const c of DENIED_DESTROY_OR_ADMIN) {
  test(`destroy or admin: ${c}`, () => {
    assert.ok(['destroy', 'admin'].includes(cls(c)), c);
    assert.strictEqual(decision(c), 'deny', c);
  });
}
test('quoted and unquoted eval flags get the same worker decision', () => {
  const pairs = [
    [`env node -e "process.kill(1)"`, `env node '-e' "process.kill(1)"`],
    [`env python3 -c 'import smtplib'`, `env python3 '-c' 'import smtplib'`],
  ];
  for (const [unquoted, quoted] of pairs) {
    const dUnquoted = tp.decide({ agent: { name: 'w1', role: 'worker' }, tool: 'Bash', input: { command: unquoted }, cwd }).decision;
    const dQuoted = tp.decide({ agent: { name: 'w1', role: 'worker' }, tool: 'Bash', input: { command: quoted }, cwd }).decision;
    assert.strictEqual(dUnquoted, dQuoted, `decision mismatch: ${unquoted} vs ${quoted}`);
    assert.strictEqual(dUnquoted, 'deny', unquoted);
    assert.strictEqual(dQuoted, 'deny', quoted);
  }
});
