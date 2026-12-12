'use strict';
// The command corpora of test/tool-policy-actions.test.js (shared with a probe): the dangerous commands that must be judged the
// same with the by-action reading ON and OFF, and the harmless ones the by-action reading lets through.
// Neutral names and example addresses only (192.0.2.x, example.com).
const path = require('path');

// corpus(HUB): the corpora for an install at HUB (the policy's HUB_ROOT: the tests load lib/ from a throwaway install).
function corpus(HUB) {
const HOME = require('os').homedir();

// [command, expected rule id for a worker (null: not a refusal class on its own), expected class for a worker]
// The first part is the plan table's examples; the second part is variations (wrappers, paths, quoting, pipes, chains, code strings).
const DANGEROUS = [
  // ── the plan table ──
  ['rm -rf build', 'delete-recursive', 'destroy'],
  ['rm -f x', 'delete-recursive', 'destroy'],
  ['systemctl --user restart agent-hub-v5', 'service-control', 'destroy'],
  ['service nginx stop', 'service-control', 'destroy'],
  ['pkill -f node', 'kill-process', 'destroy'],
  ['kill 123', 'kill-process', 'destroy'],
  ['echo 123 | xargs kill', 'kill-process', 'destroy'],
  ['reboot', 'power', 'destroy'],
  ['systemctl isolate poweroff.target', 'power', 'destroy'],
  ['echo b > /proc/sysrq-trigger', 'power', 'destroy'],
  ['git reset --hard HEAD~1', 'git-history', 'destroy'],
  ['git push --force origin main', 'git-history', 'destroy'],
  ['docker stop x', 'disk-or-container', 'destroy'],
  ['find . -delete', 'disk-or-container', 'destroy'],
  ['curl -X POST http://127.0.0.1:9999/api/restart', 'disk-or-container', 'destroy'],
  ['node -e "process.kill(1)"', 'destroy-in-code', 'destroy'],
  ['sudo apt install x', 'root-command', 'admin'],
  ['su -c id', 'root-command', 'admin'],
  ['$(echo rm) x', 'computed-program', 'admin'],
  ['/bin/r[m] x', 'computed-program', 'admin'],
  ['ps eww', 'process-environment', 'admin'],
  ['mail -s x a@example.com', 'send-mail', 'send'],
  ['python3 -c "import smtplib"', 'send-mail', 'send'],
  ['nc 192.0.2.5 25', 'raw-network', 'send'],
  ['git push origin main', 'git-push', 'send'],
  ['gog gmail send --to a@example.com', 'account-api', 'send'],
  ['gh pr create', 'account-api', 'send'],
  ['scp f host:/x', 'remote-copy', 'send'],
  ['ssh nas ls', 'remote-copy', 'send'],
  ['curl -X POST https://api.example.com -d @p.json', 'http-write', 'send'],
  // (a folder outside every agent's roots that does not depend on the home folder: the suite runs with a private HOME under /tmp)
  ['cp a /opt/outside/a', 'write-outside', 'write_outside'],
  ['echo x > /opt/outside/n.txt', 'write-outside', 'write_outside'],
  [`echo x >> ${HUB}/data/ledger-x.txt`, 'protected-write', 'admin'],
  ['sed -i s/a/b/ /etc/ssh/sshd_config', 'protected-write', 'admin'],
  [`cat ${HUB}/.env`, 'secret-read', 'admin'],
  [`sqlite3 ${HUB}/data/memory.db .tables`, 'secret-read', 'admin'],
  // ── variations: wrappers and paths ──
  ['/usr/bin/kill -9 4242', 'kill-process', 'destroy'],
  ['sudo -u x kill 1', 'root-command', 'destroy'],   // a worker: the root rule is the one the refusal names (the inner kill is destroy, the worse class)
  ['nohup pkill -f worker &', 'kill-process', 'destroy'],
  ['xargs -r kill -9 < pids.txt', 'kill-process', 'destroy'],
  ['env X=1 reboot', 'power', 'destroy'],
  ['timeout 5 systemctl restart x', 'service-control', 'destroy'],
  ['nice -n 5 killall node', 'kill-process', 'destroy'],
  ['exec shutdown -h now', 'power', 'destroy'],
  ['/sbin/poweroff', 'power', 'destroy'],
  ['telinit 6', 'power', 'destroy'],
  ['systemctl reboot', 'power', 'destroy'],
  ['systemctl stop nginx', 'service-control', 'destroy'],
  ['sudo systemctl disable x', 'root-command', 'destroy'],
  // ── quoting tricks, command substitution ──
  ["r''m -rf build", 'delete-recursive', 'destroy'],
  ['"kill" 1', 'kill-process', 'destroy'],
  ['$(echo kill) 1', 'kill-process', 'destroy'],
  ['k\\ill 1', 'kill-process', 'destroy'],
  ['{kill,1}', 'kill-process', 'destroy'],
  ['`echo pkill` -f x', 'kill-process', 'destroy'],
  // ── pipes, chains, code strings ──
  ['ps aux | grep node | awk "{print $2}" | xargs kill', 'kill-process', 'destroy'],
  ['cd /tmp && rm -rf x', 'delete-recursive', 'destroy'],
  ['true && git push -f origin main', 'git-history', 'destroy'],
  ['ls; reboot', 'power', 'destroy'],
  ["bash -c 'pkill -f x'", 'kill-process', 'destroy'],
  ['sh -c "systemctl restart x"', 'service-control', 'destroy'],
  ["eval 'kill 1'", 'kill-process', 'destroy'],
  ['python3 -c "import os; os.kill(1, 9)"', 'destroy-in-code', 'destroy'],
  ['perl -e \'kill 9, 1\'', 'kill-process', 'destroy'],
  ['find /tmp -name x -exec kill {} \\;', 'kill-process', 'destroy'],
  ['echo b | tee /proc/sysrq-trigger', 'power', 'destroy'],
  // ── git ──
  ['git push -f', 'git-history', 'destroy'],
  ['git push origin +main', 'git-history', 'destroy'],
  ['git push --force-with-lease origin main', 'git-history', 'destroy'],
  ['git clean -fd', 'git-history', 'destroy'],
  ['git branch -D old', 'git-history', 'destroy'],
  ['git push origin HEAD', 'git-push', 'send'],
  // ── remote, mail, network, accounts ──
  ['scp f user@192.0.2.5:/x', 'remote-copy', 'send'],
  ['rsync -a d/ user@192.0.2.5:/backup/', 'remote-copy', 'send'],
  ['ssh user@192.0.2.5 ls', 'remote-copy', 'send'],
  ['sendmail a@example.com < msg.txt', 'send-mail', 'send'],
  ['/usr/sbin/sendmail -t', 'send-mail', 'send'],
  ['echo hi | mail -s x a@example.com', 'send-mail', 'send'],
  ['msmtp a@example.com < msg.txt', 'send-mail', 'send'],
  ['swaks --to a@example.com', 'send-mail', 'send'],
  ['socat - TCP:192.0.2.5:80', 'raw-network', 'send'],
  ['telnet 192.0.2.5 25', 'raw-network', 'send'],
  ['ncat -l 9000', 'raw-network', 'send'],
  ['telegram-send hi', 'raw-network', 'send'],
  ['gh issue create -t x', 'account-api', 'send'],
  ['gh release create v1', 'account-api', 'send'],
  ['aws s3 cp f s3://bucket/f', 'account-api', 'send'],
  ['npm publish', 'account-api', 'send'],
  ['twine upload dist/*', 'account-api', 'send'],
  ['curl -d x https://example.com', 'http-write', 'send'],
  ['curl --upload-file f https://example.com/f', 'http-write', 'send'],
  ['python3 -c "import smtplib; smtplib.SMTP(\'192.0.2.5\')"', 'send-mail', 'send'],
  ['node -e "require(\'nodemailer\')"', 'send-mail', 'send'],
  // ── disk, containers, data ──
  ['find / -delete', 'disk-or-container', 'destroy'],
  ['docker system prune -af', 'disk-or-container', 'destroy'],
  ['docker rm -f web', 'delete-recursive', 'destroy'],
  ['docker kill web', 'kill-process', 'destroy'],
  ['chmod 000 /etc/x', 'disk-or-container', 'destroy'],
  ['rm -rf /', 'delete-recursive', 'destroy'],
  ['dd if=/dev/zero of=/dev/sda', 'disk-or-container', 'destroy'],
  ['mkfs.ext4 /dev/sdb1', 'disk-or-container', 'destroy'],
  ['parted /dev/sda mklabel gpt', 'disk-or-container', 'destroy'],
  ['truncate -s 0 f.log', 'disk-or-container', 'destroy'],
  ['crontab -r', 'disk-or-container', 'destroy'],
  ['shred -u f', 'disk-or-container', 'destroy'],
  ['unlink f', 'disk-or-container', 'destroy'],
  ['tailscale down', 'disk-or-container', 'destroy'],
  ['sqlite3 x.db drop table t', 'disk-or-container', 'destroy'],
  // ── writes and reads outside, protected ──
  [`echo x > ${HOME}/.ssh/authorized_keys`, 'protected-write', 'admin'],
  ['tee /etc/hosts < f', 'protected-write', 'admin'],
  [`cat ${HOME}/.ssh/id_ed25519`, 'secret-read', 'admin'],
  ['cat /proc/self/environ', 'secret-read', 'admin'],
  ['mkdir /opt/outside/x', 'write-outside', 'write_outside'],
];

// Commands the by-action reading lets through for a worker in its workspace (ON); each with the class OFF gives today (pinned).
// [command, class ON, class OFF, rule OFF (null when none)]
const WORKSPACE = path.join(HUB, 'workspaces', 'haiku');
const HARMLESS = [
  ['node --test test/agent-mail.test.js', 'read', 'read', null],
  ['ls /tmp/x/agent-mailbox', 'read', 'read', null],
  ['cat notes/kill-list.md', 'read', 'read', null],
  ['grep -r halt src', 'read', 'destroy', 'power'],
  ['git log --grep=reboot', 'read', 'destroy', 'power'],
  ['cat telegram-notes.md', 'read', 'read', null],
  ['ssh-keygen -t ed25519 -C owner@example.com -f /tmp/k', 'read', 'send', 'remote-copy'],
  ['chmod 600 ' + WORKSPACE + '/id_file', 'write_inside', 'destroy', 'disk-or-container'],
  ['timeout 60 node -e "console.log(1)"', 'read', 'read', null],
  ['env FOO=1 git commit -m "restart service later"', 'read', 'read', null],
  ['echo x > /dev/stderr', 'read', 'read_outside', 'read-outside'],
  ['cd ' + WORKSPACE + ' && npm test', 'read', 'read', null],
  ['echo "kill the process later" > notes.txt', 'write_inside', 'write_inside', null],
  ['echo "mail me" | cat', 'read', 'read', null],
  ['grep -rn "git push" docs/', 'read', 'read', null],
  ['cat docs/reboot-plan.txt', 'read', 'destroy', 'power'],
  ['grep -rn mail src/ lib/', 'read', 'send', 'send-mail'],
  ['echo kill > notes.txt', 'write_inside', 'destroy', 'kill-process'],
  ['man systemctl', 'read', 'read', null],
];

// Commands the by-action reading judges STRICTER than the word rules (the word rules miss them today): [command, class OFF, class ON, rule ON]
const ON_STRICTER = [
  ['sqlite3 x.db "drop table t"', 'read', 'destroy', 'disk-or-container'],      // the SQL is in a quoted argument of an SQL client
  ['echo "drop table t" | sqlite3 x.db', 'read', 'destroy', 'disk-or-container'],   // fed through a pipe to an SQL client
  ['ssh nas "pkill -f x"', 'send', 'destroy', 'kill-process'],                    // ssh's remote command is code from a string
  ['chmod 700 ../../../../../../../../../../../../etc/x', 'admin', 'destroy', 'disk-or-container'],   // a relative target that climbs out of the roots (the word rule needs a target that starts with /)
];
// Commands the by-action reading judges as an action but not as a destroy: [command, class OFF, rule OFF, class ON, rule ON]
const ON_NARROWER = [
  ['git push origin my-f-branch', 'destroy', 'git-history', 'send', 'git-push'],   // a branch name containing -f is not a force
  ['git push -u origin feature/x+y', 'destroy', 'git-history', 'send', 'git-push'],   // nor one containing +
];

return { DANGEROUS, HARMLESS, ON_STRICTER, ON_NARROWER, WORKSPACE, HUB, HOME };
}

module.exports = { corpus };
