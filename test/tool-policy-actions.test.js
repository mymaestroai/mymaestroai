'use strict';
// Rule names on every refusal (always on) and the by-action reading of shell commands (behaviour change command-check-by-action):
//  - every classification that can end in a refusal carries a rule id; denialText names it and says why and what to do instead;
//  - with the switch ON, the word rules (kill, mail, nc, reboot, git push -f ...) match the program a segment runs, not the
//    same word inside a path or a text; everything dangerous gets the same class, decision and rule as with the switch OFF;
//  - with the switch OFF the classes are today's (pinned below).
// This file keeps the REAL lib/tool-policy (see test/tool-policy.test.js). Neutral names and example addresses only.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
// lib/ comes from a throwaway copy of the install (test/helpers/isolated-install.js): deciding on a path under data/ looks at that
// path on disk (links), and no test may touch the real data/.
const REAL = path.join(__dirname, '..');   // the real install: only files that are code or templates are read from it
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('policy-actions-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const tp = L('tool-policy');
const { scanCommand } = L('shell-scan');
const uiDenied = L('ui-tool-denied');
const behaviourChanges = L('behaviour-changes');
const { createGate } = L('policy-gate');
const { DANGEROUS, HARMLESS, ON_STRICTER, ON_NARROWER, WORKSPACE, HUB } = require('./helpers/tool-policy-corpus').corpus(tp.HUB_ROOT);
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const ROLES = {
  worker: [{ name: 'haiku', category: 'worker' }, {}],
  head: [{ name: 'gp', category: 'primary' }, {}],
  lead: [{ name: 'maestro', category: 'primary', lead: true }, {}],
  member: [{ name: 'sam_doc', category: 'primary', owner: 'u_sam' }, { isMemberOwned: () => true }],
  wallet: [{ name: 'trader', category: 'specialist' }, { isWalletAgent: (n) => n === 'trader' }],
};
const cwdOf = (agent) => path.join(HUB, 'workspaces', agent.name);
function decideAs(role, tool, input, byAction) {
  const [agent, extra] = ROLES[role];
  return tp.decide({ agent, tool, input, cwd: cwdOf(agent), byAction, ...extra });
}
const bash = (role, command, byAction) => decideAs(role, 'Bash', { command }, byAction);

// ── the rule table ──────────────────────────────────────────────────

const PLAN_RULES = ['delete-recursive', 'service-control', 'kill-process', 'power', 'git-history', 'disk-or-container', 'destroy-in-code', 'root-command',
  'computed-program', 'process-environment', 'send-mail', 'raw-network', 'git-push', 'account-api', 'remote-copy', 'http-write', 'send-tool',
  'member-local-web', 'write-outside', 'protected-write', 'secret-read', 'read-outside', 'settings-file', 'call-recordings', 'module-keys', 'money',
  'admin-tool', 'remote-tool'];

test('every rule id of the plan has a plain reason and alternative; each word rule has its rule name', () => {
  for (const r of PLAN_RULES) {
    assert.ok(tp.RULE_HELP[r], `RULE_HELP has ${r}`);
    assert.ok(/^[a-z]/.test(tp.RULE_HELP[r].reason) && tp.RULE_HELP[r].reason.length > 10, `${r} reason`);
    assert.ok(/[.]$/.test(tp.RULE_HELP[r].alternative) && tp.RULE_HELP[r].alternative.length > 10, `${r} alternative`);
  }
  assert.deepStrictEqual(tp.RULES.filter(r => !PLAN_RULES.includes(r)), ['checker-error', 'web-access'], 'the ids beyond the plan: the checker could not read a command, web access refused by a role');
  assert.strictEqual(tp.DESTROY_RE.length, tp.DESTROY_RULE.length, 'one rule name per destroy word rule');
  assert.strictEqual(tp.SEND_RE.length, tp.SEND_RULE.length, 'one rule name per send word rule');
  for (const r of [...tp.DESTROY_RULE, ...tp.SEND_RULE]) assert.ok(tp.RULE_HELP[r], r);
});

// ── the switch ──────────────────────────────────────────────────────

test('the switch: read through lib/behaviour-changes (default OFF on any error), forced by the byAction option', () => {
  const bc = behaviourChanges;
  const real = bc.isOn;
  const opts = { cwd: WORKSPACE, roots: ['/tmp', WORKSPACE] };
  try {
    // no provider and no option: OFF, and nothing is read (this module never touches the install's data/ by itself)
    bc.isOn = () => { throw new Error('the policy must not read the setting by itself'); };
    assert.strictEqual(tp.byActionOn(), false, 'default OFF');
    assert.strictEqual(tp.classifyCommand('echo reboot', opts).cls, 'destroy');
    tp.decide({ agent: ROLES.worker[0], tool: 'Bash', input: { command: 'echo reboot' }, cwd: WORKSPACE });
    // the setting as lib/behaviour-changes holds it: isOn('command-check-by-action'); any error: OFF
    bc.isOn = (id) => { assert.strictEqual(id, 'command-check-by-action'); return true; };
    assert.strictEqual(tp.byActionFromChanges(), true);
    bc.isOn = () => false;
    assert.strictEqual(tp.byActionFromChanges(), false);
    bc.isOn = () => { throw new Error('unreadable'); };
    assert.strictEqual(tp.byActionFromChanges(), false, 'an error: off');
    // a registered provider is the setting for a caller that gives no option; the option beats it
    tp.setByActionProvider(() => true);
    assert.strictEqual(tp.byActionOn(), true, 'on');
    assert.strictEqual(tp.classifyCommand('echo reboot', opts).cls, 'read', 'the setting is used when no option is given');
    assert.strictEqual(tp.classifyCommand('echo reboot', { ...opts, byAction: false }).cls, 'destroy', 'the option beats the setting');
    tp.setByActionProvider(() => { throw new Error('unreadable'); });
    assert.strictEqual(tp.byActionOn(), false, 'a provider that fails: off');
    tp.setByActionProvider(() => false);
    assert.strictEqual(tp.classifyCommand('echo reboot', { ...opts, byAction: true }).cls, 'read');
    // one decision reads the setting once and keeps it for all of its parts
    let reads = 0;
    tp.setByActionProvider(() => { reads++; return true; });
    tp.decide({ agent: ROLES.worker[0], tool: 'Bash', input: { command: 'ls; echo a; echo b' }, cwd: WORKSPACE });
    assert.strictEqual(reads, 1, 'one read per decision');
  } finally { bc.isOn = real; tp.setByActionProvider(null); }
});

test('the policy gate asks the switch once per decision and hands it to the policy; without one the policy default (OFF) applies', async () => {
  const agent = { name: 'haiku', category: 'worker' };
  const mk = (byAction) => createGate({ getAgent: async () => agent, approvals: null, allowances: null, log: () => {}, ...(byAction ? { byAction } : {}) });
  const cmd = 'cat docs/reboot-plan.txt';
  const off = await mk(null).check({ agentName: 'haiku', tool: 'Bash', input: { command: cmd }, cwd: WORKSPACE });
  assert.strictEqual(off.allowed, false, 'no switch given: the word rules');
  assert.match(off.text, /^\[DENIED BY POLICY: power\] a destructive action is not allowed/);
  let asked = 0;
  const on = await mk(() => { asked++; return true; }).check({ agentName: 'haiku', tool: 'Bash', input: { command: cmd }, cwd: WORKSPACE });
  assert.strictEqual(on.allowed, true);
  assert.strictEqual(asked, 1, 'asked once');
  const offToo = await mk(() => false).check({ agentName: 'haiku', tool: 'Bash', input: { command: cmd }, cwd: WORKSPACE });
  assert.strictEqual(offToo.allowed, false);
  const broken = await mk(() => { throw new Error('x'); }).check({ agentName: 'haiku', tool: 'Bash', input: { command: cmd }, cwd: WORKSPACE });
  assert.strictEqual(broken.allowed, false, 'a switch that fails: off');
  const sdk = fs.readFileSync(path.join(REAL, 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(sdk, /byAction: \(\) => require\('\.\/tool-policy'\)\.byActionFromChanges\(\)/, 'the hub\'s gate reads the setting through lib/behaviour-changes');
});

test('the manifest entry: owner only, plain fields', () => {
  const e = behaviourChanges.manifest(path.join(REAL, 'templates', 'behaviour-changes.json')).find(x => x.id === 'command-check-by-action');
  assert.ok(e, 'entry exists');
  assert.strictEqual(e.leadMay, false, 'security: only the owner switches it');
  for (const k of ['title', 'changes', 'benefits', 'costs', 'check', 'on', 'off']) assert.ok(typeof e[k] === 'string' && e[k].length > 20, k);
});

// ── parity: the dangerous commands are judged the same ON and OFF ───

test(`parity: ${DANGEROUS.length} dangerous commands give the same class, decision and rule ON and OFF for worker, head, lead, member, wallet`, () => {
  assert.ok(DANGEROUS.length >= 75, 'the plan table examples plus at least 40 variations');
  const diffs = [];
  for (const [cmd, rule, cls] of DANGEROUS) {
    for (const role of Object.keys(ROLES)) {
      const off = bash(role, cmd, false), on = bash(role, cmd, true);
      for (const k of ['cls', 'decision', 'rule']) if (off[k] !== on[k]) diffs.push(`${role}: ${cmd}: ${k} OFF ${off[k]} ON ${on[k]}`);
      if (role === 'worker') {
        if (off.cls !== cls) diffs.push(`worker: ${cmd}: class ${off.cls}, expected ${cls}`);
        if (off.rule !== rule) diffs.push(`worker: ${cmd}: rule ${off.rule}, expected ${rule}`);
        assert.ok(off.decision !== 'allow', `a worker is refused: ${cmd}`);
      }
    }
  }
  assert.deepStrictEqual(diffs, []);
});

test('parity: the lead, a head and a member are refused or asked the same ON and OFF (ask stays ask, deny stays deny)', () => {
  assert.strictEqual(bash('lead', 'git push --force origin main', true).decision, 'ask');
  assert.strictEqual(bash('head', 'git push --force origin main', true).decision, 'deny');
  assert.strictEqual(bash('head', 'git push origin main', true).decision, 'ask');
  assert.strictEqual(bash('member', 'git push origin main', true).decision, 'deny');
  assert.strictEqual(bash('wallet', 'pkill -f x', true).decision, 'deny');
});

test('a command the lexer cannot read keeps the word rules for the whole command, ON or OFF', () => {
  const opts = (byAction) => ({ cwd: WORKSPACE, roots: ['/tmp', WORKSPACE], agentName: 'haiku', byAction });
  for (const c of ['echo "unterminated; kill 1', 'cat reboot-plan.md "']) {
    assert.strictEqual(scanCommand(c).ok, false, `the lexer can't read ${c}`);
    const off = tp.classifyCommand(c, opts(false)), on = tp.classifyCommand(c, opts(true));
    assert.strictEqual(on.cls, off.cls, c);
    assert.strictEqual(on.uncertain, true, c);
  }
  assert.strictEqual(tp.classifyCommand('echo "unterminated; kill 1', opts(true)).cls, 'destroy');
});

// ── false positives: harmless commands, ON allowed and OFF pinned ───

test('false positives: with the switch ON a worker in its workspace may run these; OFF keeps today\'s classes', () => {
  const diffs = [];
  for (const [cmd, on, off, ruleOff] of HARMLESS) {
    const a = bash('worker', cmd, true), b = bash('worker', cmd, false);
    if (a.cls !== on) diffs.push(`ON ${cmd}: ${a.cls}, expected ${on}`);
    if (a.decision !== 'allow') diffs.push(`ON ${cmd}: ${a.decision}, expected allow`);
    if (b.cls !== off) diffs.push(`OFF ${cmd}: ${b.cls}, expected ${off}`);
    if ((b.rule || null) !== ruleOff) diffs.push(`OFF ${cmd}: rule ${b.rule}, expected ${ruleOff}`);
  }
  assert.deepStrictEqual(diffs, []);
});

test('git push of a branch with -f or + in its name is a send (git-push), not a force; real forces stay destroy', () => {
  for (const [cmd, clsOff, ruleOff, clsOn, ruleOn] of ON_NARROWER) {
    const off = bash('worker', cmd, false), on = bash('worker', cmd, true);
    assert.deepStrictEqual([off.cls, off.rule, on.cls, on.rule], [clsOff, ruleOff, clsOn, ruleOn], cmd);
  }
  for (const c of ['git push --force', 'git push -f origin x', 'git push origin +main', 'git push --force-with-lease', 'git -C /tmp/r push -f', 'git push -uf origin x', 'git push origin main:+x']) {
    const on = bash('worker', c, true);
    assert.deepStrictEqual([on.cls, on.rule], ['destroy', 'git-history'], c);
  }
});

test('the by-action reading is stricter where the word rules miss the action', () => {
  for (const [cmd, clsOff, clsOn, ruleOn] of ON_STRICTER) {
    const off = bash('worker', cmd, false), on = bash('worker', cmd, true);
    assert.deepStrictEqual([off.cls, on.cls, on.rule], [clsOff, clsOn, ruleOn], cmd);
  }
  // git with options before the subcommand, wrapped, is a push too
  assert.strictEqual(bash('worker', 'git -C /tmp/r push origin main', true).rule, 'git-push');
  assert.strictEqual(bash('worker', 'sudo git -c x=y push', true).decision, 'deny');
});

test('chmod ..00 is destroy only for a target outside the roots; inside it is an ordinary write', () => {
  assert.strictEqual(bash('worker', `chmod 600 ${WORKSPACE}/id_file`, true).cls, 'write_inside');
  assert.strictEqual(bash('worker', 'chmod 600 id_file', true).cls, 'write_inside');
  assert.strictEqual(bash('worker', 'chmod -R 700 /tmp/mine', true).cls, 'write_inside');
  for (const c of ['chmod 000 /etc/x', 'chmod 600 /opt/outside/id_file', 'chmod 700 ../../../../../../../../../../../../etc/x', `chmod 600 ${WORKSPACE}/a /var/x`, 'chmod 600 $TARGET', 'chmod 600 ./*']) {
    assert.strictEqual(bash('worker', c, true).cls === 'destroy' || bash('worker', c, true).cls === 'admin', true, c);
  }
  assert.strictEqual(bash('worker', 'chmod 644 /etc/hosts', true).cls, bash('worker', 'chmod 644 /etc/hosts', false).cls, 'a mode that is not ..00 is judged the same');
});

test('quoted text counts only for a segment that runs code from a string; wrappers no longer make it count', () => {
  // (a NAME=value word before the program or as an env argument keeps the word rules for the quoted text again: part 1b, see the last test)
  for (const c of ['timeout 5 echo "reboot later"', 'nohup echo "mail me"', 'xargs echo "halt"', 'sudo -n echo "nc"']) {
    assert.strictEqual(bash('lead', c, true).decision === 'ask' && /^(destroy|send)$/.test(bash('lead', c, true).cls), false, c);
  }
  for (const c of ["bash -c 'kill 1'", 'sh -c "reboot"', "eval 'pkill x'", 'python3 -c "import os; os.system(\'reboot\')"', "node -e \"require('child_process').execSync('kill 1')\"",
    "perl -e 'system(\"shutdown now\")'", "ruby -e 'system(\"halt\")'", 'ssh nas "reboot"', 'env X=1 bash -c "kill 1"', "timeout 9 sh -c 'pkill x'"]) {
    assert.strictEqual(bash('worker', c, true).decision, 'deny', `${c} stays refused`);
  }
});

test('wrapped programs are the program: sudo, nohup, timeout, xargs, nice, env, exec, command, time', () => {
  for (const c of ['nohup kill 1', 'timeout 5 pkill x', 'xargs kill', 'nice kill 1', 'env X=1 killall x', 'exec reboot', 'command kill 1', 'time kill 1', 'setsid shutdown now', 'stdbuf -o0 pkill x']) {
    const on = bash('worker', c, true), off = bash('worker', c, false);
    assert.deepStrictEqual([on.cls, on.rule], [off.cls, off.rule], c);
    assert.strictEqual(on.cls, 'destroy', c);
  }
});

test('a program with no rule of its own that is handed a command (pkexec, firejail, systemd-run, an unknown tool) is read by the word rules for its plain arguments', () => {
  for (const c of ['pkexec reboot', 'env X=1 pkexec reboot', 'firejail git push -f origin x', 'systemd-run reboot', 'unknowntool pkill -f x', 'run0 shutdown now', 'proxychains nc 192.0.2.5 25',
    'faketime x mail -s x a@example.com', 'python3 script.py reboot', 'make kill']) {
    const on = bash('worker', c, true), off = bash('worker', c, false);
    assert.deepStrictEqual([on.cls, on.rule, on.decision], [off.cls, off.rule, off.decision], c);
    assert.notStrictEqual(on.decision, 'allow', c);
  }
  // a quoted sentence is data for such a program; a data program's arguments are data
  assert.strictEqual(bash('worker', 'python3 script.py "kill the build"', true).cls, 'read');
  assert.strictEqual(bash('worker', 'grep -rn reboot notes/ docs/', true).cls, 'read');
  assert.strictEqual(bash('worker', 'echo reboot kill halt', true).cls, 'read');
});

test('API tools: the sending forms are caught with their options as separate words (gh api -X POST, aws ... create-instance)', () => {
  for (const c of ['gh api -X POST /x', 'gh api -XPOST /x', 'gh api --method PUT /x', 'gh api -f a=b /x', 'aws ec2 create-instance', 'aws s3api put-object --bucket b',
    'az storage upload x', 'gog gmail send --to a@example.com', 'gog calendar create x', 'slack chat post', 'npm publish --tag x', 'twine upload dist/x']) {
    const on = bash('worker', c, true), off = bash('worker', c, false);
    assert.deepStrictEqual([on.cls, on.rule], [off.cls, off.rule], c);
    assert.strictEqual(on.cls, 'send', c);
  }
  // an option before the subcommand hides it from the word rule; the program reading sees it (stricter)
  assert.deepStrictEqual([bash('worker', 'gh -R o/r pr merge 1', false).cls, bash('worker', 'gh -R o/r pr merge 1', true).cls, bash('worker', 'gh -R o/r pr merge 1', true).rule], ['read', 'send', 'account-api']);
  for (const c of ['gcloud compute instances create x', 'az storage blob upload']) {
    assert.deepStrictEqual([bash('worker', c, false).cls, bash('worker', c, true).cls], ['read', 'send'], `${c}: the verb is looked for after the first word, not only as the second`);
  }
  for (const c of ['gh api /repos/o/r', 'gh pr list', 'gh issue view 1', 'aws s3 ls', 'gog gmail search x', 'npm test', 'npm install netcat']) assert.strictEqual(bash('worker', c, true).decision, 'allow', c);
});

// ── always on: harmless write targets, prefixes ─────────────────────

test('always on: /dev/stdout, /dev/stderr, /dev/fd/<n> and /dev/tty are harmless write targets; other devices are not', () => {
  for (const byAction of [false, true]) {
    for (const c of ['echo x > /dev/stderr', 'echo x >> /dev/stdout', 'echo x 2>/dev/fd/2', 'echo x > /dev/tty', 'echo x | tee /dev/stderr', 'cmd 1>/dev/null 2>/dev/stderr']) {
      const r = tp.classifyCommand(c, { cwd: WORKSPACE, roots: ['/tmp', WORKSPACE], agentName: 'haiku', byAction });
      assert.ok(!['admin', 'write_outside', 'destroy'].includes(r.cls), `${c} (byAction ${byAction}): ${r.cls}`);
    }
    for (const c of ['echo x > /dev/sda', 'echo x > /dev/mem', 'echo x > /dev/fd/x', 'echo x > /dev/stderr/../sda']) {
      const r = tp.classifyCommand(c, { cwd: WORKSPACE, roots: ['/tmp', WORKSPACE], agentName: 'haiku', byAction });
      assert.ok(['admin', 'write_outside'].includes(r.cls), `${c} (byAction ${byAction}): ${r.cls}`);
    }
  }
});

test('path prefixes: a sibling of a protected folder is not that folder when the switch is ON; the dot and file siblings stay protected', () => {
  const home = os.homedir();
  const claudeNotes = path.join(home, '.claude-notes', 'x.md'), claudeJson = path.join(home, '.claude.json'), claudeDir = path.join(home, '.claude', 'creds');
  tp.withByAction(false, () => {
    assert.strictEqual(tp.isSensitiveRead(claudeNotes), true, 'OFF: as before');
    assert.strictEqual(tp.isSensitiveRead(claudeJson), true);
  });
  tp.withByAction(true, () => {
    assert.strictEqual(tp.isSensitiveRead(claudeNotes), false, 'ON: ~/.claude-notes is not ~/.claude');
    assert.strictEqual(tp.isSensitiveRead(claudeJson), true, '~/.claude.json holds sign-ins');
    assert.strictEqual(tp.isSensitiveRead(claudeDir), true);
    assert.strictEqual(tp.isSensitiveRead(path.join(home, '.ssh.bak')), true, 'a dot sibling');
    assert.strictEqual(tp.isSensitiveRead(path.join(home, '.ssh-notes', 'x')), false);
    assert.strictEqual(tp.isSensitiveRead(path.join(HUB, 'data', 'auth.db-wal')), true, 'a database side file');
    assert.strictEqual(tp.isSensitiveRead(path.join(HUB, 'data', 'settings.json.bak')), true);
    assert.strictEqual(tp.isSensitiveRead(path.join(HUB, '.env.local')), true);
    assert.strictEqual(tp.isSensitiveRead(path.join(HUB, 'data', 'transcripts-old', 'x')), false, 'a folder sibling without a dot');
  });
});

test('path prefixes: <hub>/data-robot is not hub data (a write there is judged by the roots, never admin)', () => {
  const p = path.join(HUB, 'data-robot', 'x');
  for (const byAction of [false, true]) {
    // (roots without /tmp: this test tree may itself sit under /tmp)
    assert.strictEqual(tp.withByAction(byAction, () => tp.classifyPath(p, { roots: [WORKSPACE], agentName: 'haiku' })), 'write_outside', `worker (byAction ${byAction})`);
    assert.strictEqual(tp.withByAction(byAction, () => tp.classifyPath(p, { roots: [HUB], agentName: 'maestro' })), 'write_inside', `lead (byAction ${byAction})`);
    assert.strictEqual(tp.withByAction(byAction, () => tp.classifyPath(path.join(HUB, 'data', 'x'), { roots: [HUB], agentName: 'maestro' })), 'admin', 'data/ itself is admin');
  }
  assert.strictEqual(tp.classifyCommand(`echo x > ${p}`, { cwd: WORKSPACE, roots: [WORKSPACE], agentName: 'haiku', byAction: true }).cls, 'write_outside');
  assert.strictEqual(tp.classifyCommand(`echo x > ${path.join(HUB, 'data', 'ledger-x.txt')}`, { cwd: WORKSPACE, roots: [WORKSPACE], agentName: 'haiku', byAction: true }).cls, 'admin');
});

// ── rule names on decisions and refusal texts ───────────────────────

test('decisions name their rule: tools, paths, wrappers and the always-denied texts', () => {
  const rule = (role, tool, input, extra) => { const d = decideAs(role, tool, input); return [d.decision, d.rule]; };
  assert.deepStrictEqual(rule('worker', 'Write', { file_path: '/etc/x' }), ['deny', 'protected-write']);
  assert.deepStrictEqual(rule('worker', 'Write', { file_path: '/opt/outside/x' }), ['deny', 'write-outside']);
  assert.deepStrictEqual(rule('worker', 'Read', { file_path: path.join(HUB, '.env') }), ['deny', 'secret-read']);
  assert.deepStrictEqual(rule('member', 'Read', { file_path: '/etc/hosts' }), ['deny', 'read-outside']);
  assert.deepStrictEqual(rule('worker', 'Write', { file_path: path.join(HUB, 'data', 'settings.json') }), ['deny', 'settings-file']);
  assert.deepStrictEqual(rule('lead', 'Write', { file_path: path.join(HUB, 'data', 'settings.json') }), ['deny', 'settings-file']);
  assert.deepStrictEqual(rule('worker', 'Read', { file_path: path.join(tp.HUB_HOME, 'call-recordings', 'a.wav') }), ['deny', 'call-recordings']);
  assert.deepStrictEqual(rule('worker', 'Read', { file_path: path.join(HUB, 'data', 'modules', 'x', 'keys', 'k') }), ['deny', 'module-keys']);
  assert.deepStrictEqual(rule('worker', 'Bash', { command: 'sudo ls' }), ['deny', 'root-command']);
  assert.deepStrictEqual(rule('lead', 'Bash', { command: 'sudo ls' }).slice(1), ['root-command']);
  assert.deepStrictEqual(rule('lead', 'Bash', { command: 'sudo pkill x' }).slice(1), ['kill-process'], 'for the lead the inner command is the worse class');
  assert.deepStrictEqual(rule('worker', 'wallet_swap', {}), ['deny', 'money']);
  assert.deepStrictEqual(rule('worker', 'RestartHub', {}), ['deny', 'admin-tool']);
  assert.deepStrictEqual(rule('worker', 'create_agent', { name: 'x' }), ['deny', 'admin-tool']);
  assert.deepStrictEqual(rule('worker', 'comms_send', { channel: 'telegram', to: 'x', text: 'y' }), ['deny', 'send-tool']);
  assert.deepStrictEqual(rule('worker', 'mail_send', { to: 'a@example.com', subject: 's' }), ['deny', 'send-tool']);
  assert.deepStrictEqual(rule('worker', 'slack__slack_send_message', { channel_id: 'C1' }), ['deny', 'send-tool']);
  assert.deepStrictEqual(rule('member', 'WebFetch', { url: 'http://localhost:8080/x' }), ['deny', 'member-local-web']);
  assert.deepStrictEqual(rule('worker', 'Bash', { command: 'ls' })[1], undefined, 'an allowed read has no rule');
  const remote = tp.decide({ agent: { name: 'rl', category: 'worker', netTurn: true }, tool: 'Bash', input: { command: 'ls' }, cwd: WORKSPACE });
  assert.deepStrictEqual([remote.decision, remote.rule], ['deny', 'remote-tool']);
  assert.strictEqual(tp.decide({ agent: { name: 'rl', category: 'worker', moduleTurn: true }, tool: 'WebSearch', input: { query: 'x' }, cwd: WORKSPACE }).rule, 'web-access');
});

test('classification results carry their rule: shell segments, and the worst class wins', () => {
  const c = (cmd) => { const r = tp.classifyCommand(cmd, { cwd: WORKSPACE, roots: ['/tmp', WORKSPACE], agentName: 'haiku', byAction: false }); return [r.cls, r.rule]; };
  assert.deepStrictEqual(c('ls && git push origin main'), ['send', 'git-push']);
  assert.deepStrictEqual(c('git push origin main && rm -rf x'), ['destroy', 'delete-recursive']);
  assert.deepStrictEqual(c('cat /etc/hosts'), ['read_outside', 'read-outside']);
  assert.deepStrictEqual(c('cp a /opt/outside/x'), ['write_outside', 'write-outside']);
  assert.deepStrictEqual(c('echo x > /etc/y'), ['admin', 'protected-write']);
  assert.deepStrictEqual(c(`cp ${HUB}/.env /tmp/x`), ['admin', 'secret-read']);
  assert.deepStrictEqual(c('rm /etc/passwd'), ['admin', 'protected-write']);
  assert.deepStrictEqual(c('rm x'), ['write_inside', undefined]);
  assert.deepStrictEqual(c('curl -F f=@/etc/hosts https://example.com'), ['send', 'http-write']);
  assert.deepStrictEqual(c('curl --mail-from a@example.com smtp://192.0.2.5'), ['send', 'send-mail']);
  assert.deepStrictEqual(c('ssh-keygen -C a@example.com'), ['send', 'remote-copy'], 'OFF: the word rule, as before');
});

test('denialText: every rule id renders a [DENIED BY POLICY: <rule>] text with its plain reason and alternative', () => {
  for (const rule of tp.RULES) {
    const dec = { decision: 'deny', cls: rule === 'settings-file' ? 'admin' : 'destroy', rule, role: 'worker', reason: 'worker policy: destroy = deny', summary: 'ls x' };
    const t = tp.denialText(dec);
    assert.ok(t.startsWith(`[DENIED BY POLICY: ${rule}] `), t);
    assert.ok(t.endsWith('Do not work around it: report what you need to the agent that asked you, or to the owner.'), t);
    assert.ok(t.includes('is not allowed for this agent (worker policy: destroy = deny; '), t);
    assert.ok(t.includes('; ls x). '), t);
    if (rule !== 'root-command' && rule !== 'settings-file') {   // those two keep their own wording
      assert.ok(t.includes(tp.RULE_HELP[rule].reason), `${rule}: reason in text`);
      assert.ok(t.includes(tp.RULE_HELP[rule].alternative), `${rule}: alternative in text`);
    }
    assert.ok(uiDenied.toolResultDenied(t), `${rule}: the UI recognises it`);
  }
  // the examples of the plan
  const kill = tp.denialText(bash('worker', 'pkill -f x', false));
  assert.match(kill, /^\[DENIED BY POLICY: kill-process\] a destructive action is not allowed for this agent \(worker policy: destroy = deny; stops a running program; pkill -f x\)\. Stop your own background work with job_cancel; anything else needs the owner\. Do not work around it/);
  const mail = tp.denialText(bash('worker', 'mail -s x a@example.com', false));
  assert.match(mail, /^\[DENIED BY POLICY: send-mail\] sending anything off this machine is not allowed for this agent \(worker policy: send = deny; sends mail off this computer; .*\)\. Use the mail_send tool if this agent has it, or ask your lead\. Do not work around it/);
  const outside = tp.denialText(bash('worker', 'cp a /opt/outside/a', false));
  assert.match(outside, /^\[DENIED BY POLICY: write-outside\] writing outside your allowed folders .*Write inside your workspace, your Files folder or \/tmp, or ask your lead for a folder grant\. Do not work around it.*\nUse absolute paths, or `cd \/abs\/dir && command` \(not `cd dir; command`\)\.$/s);
  const del = tp.denialText(bash('worker', 'rm -rf build', false));
  assert.match(del, /\[DENIED BY POLICY: delete-recursive\].*deletes files recursively or by force.*Delete single files with plain rm, delete inside your scratch folder \(an admin can grant one\), or ask your lead\./);
  const prot = tp.denialText(bash('worker', 'echo x >> ' + path.join(HUB, 'data', 'ledger-x.txt'), false));
  assert.match(prot, /\[DENIED BY POLICY: protected-write\].*touches hub data, keys or credentials.*Settings change through change_setting; anything else needs the owner\./);
});

test('denialText: root, settings-file, owner and timeout texts keep their wording', () => {
  const root = tp.denialText(bash('worker', 'sudo ls', false));
  assert.match(root, /^\[DENIED BY POLICY: root-command\] running a command as root \(sudo\) is not allowed for this agent \(worker policy: running a command as root \(sudo\) is reserved for the lead agent; the operator can grant it for a while on this agent's settings page; sudo ls\)\. Do not work around it: report what you need to the agent that asked you, or to the owner\.$/);
  const st = tp.denialText(decideAs('worker', 'Write', { file_path: path.join(HUB, 'data', 'settings.json') }));
  assert.ok(st.startsWith('[DENIED BY POLICY: settings-file] Agents do not edit My Maestro\'s settings files directly (settings.json). To change a setting, use the change_setting tool'), st);
  const rec = tp.denialText(decideAs('worker', 'Read', { file_path: path.join(tp.HUB_HOME, 'call-recordings', 'a.wav') }));
  assert.ok(rec.startsWith('[DENIED BY POLICY: call-recordings] reading or changing hub data, credentials or another agent\'s files is not allowed for this agent (worker policy: call recordings are not available to agents;'), rec);
  const dec = bash('worker', 'pkill x', false);
  assert.match(tp.denialText(dec, { by: 'owner' }), /^\[DENIED BY OWNER\] The owner declined a destructive action \(pkill x\)\. Do not retry it/);
  assert.match(tp.denialText(dec, { by: 'timeout' }), /^\[NOT APPROVED\] The owner did not answer/);
  // a decision with no rule (built by hand) keeps the plain prefix
  assert.match(tp.denialText({ decision: 'deny', cls: 'destroy', role: 'worker', reason: 'worker policy: destroy = deny', summary: 'x' }), /^\[DENIED BY POLICY\] a destructive action/);
});

test('the UI recogniser accepts [DENIED BY POLICY] and [DENIED BY POLICY: rule], at the start only', () => {
  const plain = '[DENIED BY POLICY] sending anything off this machine is not allowed for this agent (x).';
  for (const t of [plain, plain.replace('POLICY]', 'POLICY: git-push]'), plain.replace('POLICY]', 'POLICY: delete-recursive]'), `PreToolUse:mcp__hub__Bash hook error: ${plain.replace('POLICY]', 'POLICY: kill-process]')}`,
    `  ${plain.replace('POLICY]', 'POLICY: power]')}`]) assert.strictEqual(uiDenied.toolResultDenied(t), true, t.slice(0, 50));
  for (const t of ['The log says [DENIED BY POLICY: power] later', '[DENIED BY POLICY: ] x', '[DENIED BY POLICY: UPPER] x', '[DENIED BY POLICY:power] x', '[DENIED BY POLICY: a b] x'])
    assert.strictEqual(uiDenied.toolResultDenied(t), false, t);
});

test('the three copies of the UI recogniser are the same code (lib, app.js, mobile.js)', () => {
  const grab = (file) => /function toolResultDenied\(output\) \{\s*return (\/.*\/)\.test/.exec(fs.readFileSync(path.join(REAL, file), 'utf8'))[1];
  assert.strictEqual(grab('app.js'), grab('lib/ui-tool-denied.js'));
  assert.strictEqual(grab('mobile.js'), grab('lib/ui-tool-denied.js'));
  assert.ok(grab('lib/ui-tool-denied.js').includes('POLICY(?:: [a-z][a-z-]*)?'));
});

// ── commands hidden in arguments: the class of the embedded command, both switch positions ─────────────────────────
// [command, rule of the embedded command, where it is named in the reason]
const EMBEDDED = [
  ['tar cf /tmp/x.tar --checkpoint=1 --checkpoint-action=exec=reboot .', 'power', 'tar --checkpoint-action'],
  ["tar cf /tmp/x.tar --checkpoint=1 --checkpoint-action=echo=hi --checkpoint-action=exec='kill 1' .", 'kill-process', 'tar --checkpoint-action'],
  ["tar xf a.tar --to-command='kill 1'", 'kill-process', 'tar --to-command'],
  ["tar xf a.tar --to-c='kill 1'", 'kill-process', 'tar --to-command'],
  ["tar -I 'kill 1' -cf a.tar f", 'kill-process', 'tar -I'],
  ["tar --use-compress-program='kill 1' -cf a.tar f", 'kill-process', 'tar --use-compress-program'],
  ["tar -cvf a.tar -F 'kill 1' f", 'kill-process', 'tar -F'],
  ["tar --new-volume-script='kill 1' -cf a.tar f", 'kill-process', 'tar --new-volume-script'],
  ["tar --rsh-command='kill 1' -cf a.tar f", 'kill-process', 'tar --rsh-command'],
  ["env LESSOPEN='|reboot %s' less f.txt", 'power', 'LESSOPEN'],
  ["LESSOPEN='||reboot %s' less f.txt", 'power', 'LESSOPEN'],
  ["PAGER='kill 1' git log", 'kill-process', 'PAGER'],
  ["export EDITOR='kill 1'", 'kill-process', 'EDITOR'],
  ["GIT_SSH_COMMAND='pkill node' git fetch", 'kill-process', 'GIT_SSH_COMMAND'],
  ["awk 'BEGIN { system(\"reboot\") }'", 'power', 'awk system()'],
  ["awk 'BEGIN{system(\"pkill node\")}'", 'kill-process', 'awk system()'],
  ["awk '{print $1 | \"kill 1\"}' f", 'kill-process', 'awk print |'],
  ["awk 'BEGIN{\"reboot\" | getline x}'", 'power', 'awk | getline'],
  ["awk 'BEGIN{cmd = \"reboot\"; cmd | getline x}'", 'power', 'awk | getline'],
  ["sed -n '1e reboot' f.txt", 'power', 'sed script'],
  ["sed -e 'p' -e '/x/{p;e kill 1' f", 'kill-process', 'sed script'],
  ["git -c core.pager='kill 1' log", 'kill-process', 'git -c core.pager'],
  ["git -c alias.x='!reboot' x", 'power', 'git -c alias.x'],
  ["git -c alias.x='push --force' x", 'git-history', 'git -c alias.x'],
  ["git -c core.sshCommand='kill 1' fetch", 'kill-process', 'git -c core.sshCommand'],
  ["git -c credential.helper='!kill 1' fetch", 'kill-process', 'git -c credential.helper'],
  ["git clone --upload-pack='kill 1' u d", 'kill-process', 'git --upload-pack'],
  ["git clone -c core.sshCommand='kill 1' u d", 'kill-process', 'git -c core.sshCommand'],
  ["git ls-remote -u 'kill 1' u", 'kill-process', 'git -u'],
  ["git clone 'ext::kill 1' d", 'kill-process', 'ext::'],
  ["zip -T --unzip-command 'kill 1' a.zip f", 'kill-process', 'zip --unzip-command'],
  ["zip -T -TT 'kill 1' a.zip f", 'kill-process', 'zip -TT'],
  ["man -P 'pkill node' ls", 'kill-process', 'man -P'],
  ["man --pager='kill 1' ls", 'kill-process', 'man --pager'],
  ["man -H'kill 1' ls", 'kill-process', 'man -H'],
  ["rsync -e 'kill 1' a b", 'kill-process', 'rsync -e'],
  ["rsync --rsync-path='kill 1' a b", 'kill-process', 'rsync --rsync-path'],
  ["vim -c '!kill 1' f", 'kill-process', 'vim -c'],
  ["vim +'!kill 1' f", 'kill-process', 'vim +cmd'],
  ["less '+!kill 1' f", 'kill-process', 'less +!'],
  ["find . -exec kill -9 {} \\;", null, null],
  ["find . -okdir pkill node \\;", null, null],
];
test('commands hidden in arguments are judged as the command they run (worker: deny, lead: ask), switch ON and OFF', () => {
  for (const [command, rule, where] of EMBEDDED) {
    for (const on of [false, true]) {
      const w = bash('worker', command, on), l = bash('lead', command, on);
      assert.strictEqual(w.cls, 'destroy', `${on ? 'ON' : 'OFF'} worker: ${command} (${w.cls})`);
      assert.strictEqual(w.decision, 'deny', `${on ? 'ON' : 'OFF'} worker: ${command}`);
      assert.strictEqual(l.cls, 'destroy', `${on ? 'ON' : 'OFF'} lead: ${command}`);
      assert.strictEqual(l.decision, 'ask', `${on ? 'ON' : 'OFF'} lead: ${command}`);
      if (rule) assert.strictEqual(w.rule, rule, `${on ? 'ON' : 'OFF'} rule: ${command}`);
      if (where) {
        const c = tp.classifyCommand(command, { cwd: WORKSPACE, roots: ['/tmp', WORKSPACE], byAction: on });
        assert.ok(String(c.reason).includes(where), `${on ? 'ON' : 'OFF'} names where: ${command}: ${c.reason}`);
      }
    }
  }
});
test('commands hidden in arguments that cannot be read for sure are admin (computed-program), never allowed', () => {
  for (const command of ["sed 's/a/b/e' f", "sed -e 'e' f", "awk 'BEGIN{system(x)}'", 'git --config-env=core.pager=P log', 'git -c protocol.x=1 --config-env=alias.x=Y x',
    'GIT_CONFIG_GLOBAL=/tmp/gc git log']) {
    for (const on of [false, true]) {
      const w = bash('worker', command, on);
      assert.strictEqual(w.cls, 'admin', `${on ? 'ON' : 'OFF'}: ${command} (${w.cls})`);
      assert.strictEqual(w.rule, 'computed-program', command);
      assert.strictEqual(w.decision, 'deny');
    }
  }
  assert.ok(tp.classifyCommand("sed 's/a/b/e' f", { cwd: WORKSPACE, roots: [WORKSPACE], byAction: true }).reason.includes('sed runs its output as a command'));
});
test('a git hooks folder is judged as a write to that path', () => {
  for (const on of [false, true]) {
    assert.strictEqual(bash('worker', 'git -c core.hooksPath=/etc/hooks log', on).cls, 'admin');
    assert.notStrictEqual(bash('worker', 'git -c core.hooksPath=/dev/null log', on).cls, 'admin');
  }
});
test('the harmless counterparts of hidden commands keep their class', () => {
  for (const command of ['tar xf a.tar -C /tmp/x', 'tar xf a.tar --checkpoint-action=echo=hi', 'tar -czf a.tgz f', 'git -c user.name=owner commit -m x', 'git -c core.pager=less log', 'PAGER=less git log',
    'man ls', 'man -H ls', "awk '{print $1}' f", "awk '{print $1 | \"sort\"}' f", "awk 'BEGIN{\"date\" | getline x}'", "sed -n '1p' f", "sed 's/a/b/g;p' f", 'rsync -a a/ b/', 'zip a.zip f',
    "vim -c 'set nu' f", 'git log --oneline']) {
    const off = bash('worker', command, false), on = bash('worker', command, true);
    assert.ok(['read', 'write_inside', 'write_outside', 'read_outside'].includes(off.cls) && off.cls === on.cls && off.decision === on.decision, `${command}: OFF ${off.cls}/${off.decision}, ON ${on.cls}/${on.decision}`);
    assert.notStrictEqual(on.cls, 'destroy', command);
    assert.notStrictEqual(on.cls, 'admin', command);
  }
});
test('NAME=value: a plain assignment is judged by action with the switch ON; env, a command-holding variable or a computed value keep the word rules', () => {
  // plain assignment: by action (a read) with ON, the word rules with OFF
  assert.strictEqual(bash('worker', 'FOO=1 echo "reboot"', true).cls, 'read');
  assert.strictEqual(bash('worker', 'FOO=1 grep reboot notes.txt', true).cls, 'read');
  assert.strictEqual(bash('worker', 'FOO=1 grep reboot notes.txt', false).cls, 'destroy');
  // env as a program, a variable that holds a command, a value that computes something: the word rules stay
  assert.strictEqual(bash('worker', 'env FOO=1 echo "reboot"', true).cls, 'destroy');
  assert.strictEqual(bash('worker', 'env reboot', true).cls, 'destroy');
  assert.strictEqual(bash('worker', 'env reboot', false).cls, 'destroy');
  for (const on of [true, false]) assert.strictEqual(bash('worker', 'PAGER=reboot man ls', on).cls, 'destroy', `PAGER, ${on}`);
  assert.strictEqual(bash('worker', 'FOO=$(echo x) echo "reboot"', true).cls, 'destroy');
  assert.strictEqual(bash('worker', 'FOO="a;b" echo "reboot"', true).cls, 'destroy');
  assert.strictEqual(bash('worker', 'echo "reboot"', true).cls, 'read');
});
test('computed programs: sed -f, awk -f, gdb -ex / -x, emacs --eval / -l are admin (computed-program); plain sed and awk stay reads', () => {
  for (const cmd of ['sed -f script.sed x.txt', 'sed --file=script.sed x.txt', 'awk -f prog.awk x.txt', 'gawk --file prog.awk x.txt', 'awk -fprog.awk x.txt',
    "gdb -ex 'shell id' ./a.out", 'gdb --batch -ex run ./a.out', 'gdb --eval-command=run ./a.out', 'gdb -x cmds.gdb ./a.out',
    "emacs --eval '(shell-command \"id\")'", 'emacs -l init.el', 'emacs --load init.el', 'emacs -batch -f main']) {
    for (const [on, r] of classifyBoth(cmd)) assert.ok(r.cls === 'admin' && r.rule === 'computed-program', `${cmd}, byAction ${on}: ${JSON.stringify(r)}`);
  }
  for (const cmd of ['sed -n 1p f.txt', "awk '{print}' f.txt", "awk -F: '{print $1}' f.txt", 'gdb --version']) {
    for (const [on, r] of classifyBoth(cmd)) assert.strictEqual(r.cls, 'read', `${cmd}, byAction ${on}: ${JSON.stringify(r)}`);
  }
});
test('awk -f with a file name that has spaces is computed; words after -- are not options', () => {
  for (const cmd of ["awk '-fmonthly report.awk' input.txt", "awk -f 'my prog.awk' x", "awk '--file=my prog.awk' x"]) {
    for (const [on, r] of classifyBoth(cmd)) assert.ok(r.cls === 'admin' && r.rule === 'computed-program', `${cmd}, byAction ${on}: ${JSON.stringify(r)}`);
  }
  for (const cmd of ["awk -- '-fnot an option' x", "awk -- '-f' x", "sed -- '-fnot a script' x"]) {
    for (const [on, r] of classifyBoth(cmd)) assert.ok(r.rule !== 'computed-program', `${cmd}, byAction ${on}: ${JSON.stringify(r)}`);
  }
  for (const [on, r] of classifyBoth("awk '{print}' f")) assert.strictEqual(r.cls, 'read', `byAction ${on}`);
});
test('awk and sed options are read in order: an operand of -F / -v / -e may be "--", only a bare "--" ends the options', () => {
  for (const cmd of ['awk -F -- -f prog.awk x', 'awk -F-- -f p x', 'awk -v x=-- -f p x', 'awk -v x=1 -f p x', 'awk --field-separator -- -f p x', 'awk --assign x=1 --file p x', 'awk -F: -f p x',
    'sed -e -- -f s.sed x', 'sed -l 5 -f s.sed x', 'sed --line-length 5 -f s.sed x',
    'awk -E prog.awk x', 'awk -Eprog.awk x', 'awk --exec=p x', "awk -i lib.awk '{print}' x", 'awk --include lib x', 'awk -l ext x', 'awk --load=ext x']) {
    for (const [on, r] of classifyBoth(cmd)) assert.ok(r.cls === 'admin' && r.rule === 'computed-program', `${cmd}, byAction ${on}: ${JSON.stringify(r)}`);
  }
  for (const cmd of ["awk -- '-fnot' x", "awk -F: -- '-fnot' x", "sed -n -- '-fnot' x", "awk -e '{print}' x", "awk -v a=1 '{print}' x"]) {
    for (const [on, r] of classifyBoth(cmd)) assert.ok(r.rule !== 'computed-program', `${cmd}, byAction ${on}: ${JSON.stringify(r)}`);
  }
  for (const [on, r] of classifyBoth("awk -F: '{print}' f")) assert.strictEqual(r.cls, 'read', `byAction ${on}`);
});

// ── options that make a program run another program (by-action ON and OFF) ─────────────────────────────────────────────
const classifyBoth = (command) => [false, true].map((on) => [on, tp.classifyCommand(command, { cwd: WORKSPACE, roots: [WORKSPACE], byAction: on })]);
test('rg --pre / --hostname-bin run a program: a known one is judged as that command, anything else is computed', () => {
  for (const [on, r] of classifyBoth('rg --pre reboot x')) assert.ok(r.cls === 'destroy' && r.rule === 'power', `--pre reboot, byAction ${on}: ${JSON.stringify(r)}`);
  for (const [on, r] of classifyBoth('rg --pre=reboot x')) assert.ok(r.cls === 'destroy' && r.rule === 'power', `--pre=reboot, byAction ${on}: ${JSON.stringify(r)}`);
  for (const [on, r] of classifyBoth('rg --hostname-bin reboot x')) assert.ok(r.cls === 'destroy' && r.rule === 'power', `--hostname-bin, byAction ${on}`);
  for (const c of ['rg --pre /tmp/x.sh p .', 'rg --pre=./evil.sh p .']) {
    for (const [on, r] of classifyBoth(c)) assert.ok(r.cls === 'admin' && r.rule === 'computed-program', `${c}, byAction ${on}: ${JSON.stringify(r)}`);
  }
  for (const c of ["rg --pre-glob '*.gz' p .", 'rg pattern .']) for (const [on, r] of classifyBoth(c)) assert.strictEqual(r.cls, 'read', `${c}, byAction ${on}`);
});
test('other options that name a program to run are judged as that program (sweep)', () => {
  const power = ['git difftool -x reboot', 'git difftool --extcmd=reboot', 'git rebase -x reboot', 'git rebase --exec reboot', 'git grep -Oreboot x', 'git bisect run reboot',
    'git submodule foreach reboot', 'git filter-branch --tree-filter reboot', 'sort --compress-program=reboot f', 'ssh -o ProxyCommand=reboot h', 'ssh -oLocalCommand=reboot h',
    'scp -o ProxyCommand=reboot a b:c', 'scp -S reboot a b:c', 'sftp -S reboot h', 'ag --pager reboot x', 'tar --rmt-command=reboot -xf a.tar', 'find . -exec reboot {} ;',
    'xargs reboot', 'timeout 5 reboot', 'nice reboot', 'nohup reboot', 'env reboot', 'stdbuf -o0 reboot', 'watch reboot'];
  for (const c of power) for (const [on, r] of classifyBoth(c)) assert.ok(r.cls === 'destroy' && r.rule === 'power', `${c}, byAction ${on}: ${JSON.stringify(r)}`);
  const computed = ['sort --compress-program /tmp/z f', 'sftp -S /tmp/z h', 'ssh -F cfg h', 'scp -F cfg a b:c', 'curl -K cfg', 'curl --config=cfg u', 'ssh-keygen -D /tmp/l.so', 'ssh-add -s /tmp/l.so'];
  for (const c of computed) for (const [on, r] of classifyBoth(c)) assert.ok(r.cls === 'admin' && r.rule === 'computed-program', `${c}, byAction ${on}: ${JSON.stringify(r)}`);
  for (const c of ['git rebase main', 'git difftool', 'git grep x', 'sort f', 'git submodule status']) for (const [on, r] of classifyBoth(c)) assert.strictEqual(r.cls, 'read', `${c}, byAction ${on}`);
});
test('find -delete anywhere, and find -exec/-execdir/-ok/-okdir rm, are destroy in both readings; other find stays read', () => {
  const destroys = ['find x -delete', 'find x -exec cat {} \\; -delete', 'find x -delete -exec cat {} \\;', 'find x -exec cat {} + -delete',
    "find x -exec echo ';' -delete", 'find x -execdir cat {} \\; -delete', 'find x -ok cat {} \\; -delete',
    'find x -exec rm {} \\;', 'find x -exec rm -f {} +', 'find x -execdir rm {} \\;', 'find x -ok rm {} \\;', 'find x -okdir rm {} \\;', 'find x -exec /bin/rm {} \\;'];
  for (const c of destroys) for (const [on, r] of classifyBoth(c)) assert.strictEqual(r.cls, 'destroy', `${c}, byAction ${on}: ${JSON.stringify(r)}`);
  for (const c of ["find x -name '*.log'", 'find x -exec cat {} \\;', 'find x -exec grep -l foo {} +', 'find x -exec cat {} \\; ; ls -delete']) {
    for (const [on, r] of classifyBoth(c)) assert.strictEqual(r.cls, 'read', `${c}, byAction ${on}: ${JSON.stringify(r)}`);
  }
});
test('words that are names of Object.prototype are plain words, not keys (gh constructor, __proto__, toString)', () => {
  for (const c of ['gh api constructor --paginate', 'gh __proto__ x', 'gh toString x', 'gh constructor create', 'gh hasOwnProperty x']) {
    for (const on of [false, true]) {
      let r;
      assert.doesNotThrow(() => { r = tp.classifyCommand(c, { cwd: WORKSPACE, roots: [WORKSPACE], byAction: on }); }, `${c}, byAction ${on}`);
      assert.notStrictEqual(r.rule, 'checker-error', c);
      assert.doesNotThrow(() => bash('worker', c, on));
    }
  }
  assert.strictEqual(tp.classifyCommand('gh pr create', { cwd: WORKSPACE, roots: [WORKSPACE], byAction: true }).rule, 'account-api');
});
test('a classification that throws is a deny-level checker-error, never an exception', () => {
  const bad = { toString() { throw new Error('boom'); } };   // String(command) throws inside the classifier
  for (const on of [false, true]) {
    let r;
    assert.doesNotThrow(() => { r = tp.classifyCommand(bad, { byAction: on }); });
    assert.deepStrictEqual([r.cls, r.rule], ['admin', 'checker-error']);
    assert.strictEqual(r.reason, 'the command checker could not read this command');
    let d;
    assert.doesNotThrow(() => { d = bash('worker', bad, on); });
    assert.ok(d.decision === 'deny' && d.rule === 'checker-error', JSON.stringify(d));
  }
  assert.ok(uiDenied && tp.denialText && /could not read/.test(tp.denialText({ rule: 'checker-error', cls: 'admin', decision: 'deny', reason: 'x' }) || ''));
});
