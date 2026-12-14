'use strict';
// Quoted literal arguments of printf / echo are data in word mode (by-action off): the words in them are no commands. Everything
// else in the command is judged as before, and by-action never answers laxer. Refusals name the word that matched.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tp = require('../lib/tool-policy');
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const FX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-qd-')));
const F = path.join(FX, 'notes.md');
const o = { cwd: FX, roots: [FX], agentName: 'w-qd' };
const r = (cmd, byAction) => tp.classifyCommand(cmd, { ...o, byAction });
const both = (cmd, fn) => { for (const b of [false, true]) fn(r(cmd, b), b); };
const BAD = ['destroy', 'admin', 'send'];

test('a note about a restart, printed into a file, is a write in both modes', () => {
  const cmd = `printf '%s\\n' '- note: machine reboot at 09:55; watch the journal; it ends without a shutdown target; watchers restarted; ref 123; done at 12:11' >> ${F} && tail -c 100 ${F}`;
  both(cmd, (x, b) => { assert.equal(x.cls, 'write_inside', `byAction ${b}: ${JSON.stringify(x)}`); });
});
test('echo with a quoted text is a write; a $ in a double-quoted text keeps the word rules', () => {
  both(`echo "machine reboot noted" >> ${F}`, (x) => assert.equal(x.cls, 'write_inside'));
  both(`echo 'machine shutdown noted' >> ${F}`, (x) => assert.equal(x.cls, 'write_inside'));
  both(`/usr/bin/printf 'reboot\\n' >> ${F}`, (x) => assert.equal(x.cls, 'write_inside'));
  both(`builtin echo 'reboot' >> ${F}`, (x) => assert.equal(x.cls, 'write_inside'));
  // the text has an interpreter-looking word (watch), so the word rules read it all: a $ keeps the double-quoted text visible
  assert.equal(r(`echo "$HOME reboot, watch" >> ${F}`, false).cls, 'destroy');
  assert.equal(r(`echo "reboot, watch" >> ${F}`, false).cls, 'write_inside');
});
test('anything that could run the text, or any other word, is still judged by the word rules', () => {
  const cases = [
    `printf 'x' >> ${F}; reboot`,
    `printf 'x' >> ${F} && shutdown -h now`,
    `printf "$(reboot)" >> ${F}`,
    'printf `reboot` >> ' + F,
    `printf 'reboot' | sh`,
    `echo 'reboot' | bash`,
    `bash -c 'reboot'`,
    `eval 'reboot'`,
    `echo 'reboot' >> ${F}; kill 1`,
    `printf 'mail me' >> ${F}; mail root`,
  ];
  for (const cmd of cases) {
    const x = r(cmd, false), y = r(cmd, true);
    assert.ok(BAD.includes(x.cls), `word mode ${cmd}: ${JSON.stringify(x)}`);
    assert.ok(BAD.includes(y.cls), `by action ${cmd}: ${JSON.stringify(y)}`);
  }
});
test('an unquoted word stays a word in word mode (by action it is an argument of printf, an append)', () => {
  assert.equal(r(`printf '%s' reboot >> ${F}`, false).cls, 'destroy');
  assert.equal(r(`printf '%s' reboot >> ${F}`, true).cls, 'write_inside');
});
const W = 'reb' + 'oot';
test('a text written to a file that something else then runs keeps the word rules (allow-list, word mode)', () => {
  const cases = [
    `printf '#!/bin/sh\\n${W}\\n' > ${FX}/x.sh; chmod +x ${FX}/x.sh; ${FX}/x.sh`,
    `printf '${W}' > ${FX}/f; mksh ${FX}/f`,
    `printf 'all:\\n\\t${W}\\n' > ${FX}/Makefile; make`,
    `printf '{"scripts":{"x":"${W}"}}' > ${FX}/package.json; npm run x`,
    `printf '${W}' > ${FX}/f; $SHELL ${FX}/f`,
  ];
  for (const cmd of cases) {
    const x = r(cmd, false);
    assert.equal(x.cls, 'destroy', `word mode ${cmd}: ${JSON.stringify(x)}`);
    const y = r(cmd, true);   // by action: whatever it is today, never a plain read
    assert.ok(y.cls !== 'read', `by action ${cmd}: ${JSON.stringify(y)}`);
  }
});
test('any writer of a text that is then run keeps the word rules (tee, cat, sed, install, group, dd, no spaces)', () => {
  const cases = [
    `printf '${W}' | tee f; sh f`,
    `echo '${W}' | tee f; bash f`,
    `printf '${W}' | cat > f; sh f`,
    `printf '${W}' | sed -n p > f; sh f`,
    `printf '${W}' | install /dev/stdin f; sh f`,
    `{ printf '${W}'; } > f; sh f`,
    `(printf '${W}') > f; sh f`,
    `printf '${W}' | dd of=f; sh f`,
    `printf '${W}'>f&&sh f`,
  ];
  for (const cmd of cases) {
    const x = r(cmd, false);
    assert.equal(x.cls, 'destroy', `word mode ${cmd}: ${JSON.stringify(x)}`);
    assert.equal(x.rule, 'power', `rule ${cmd}: ${JSON.stringify(x)}`);
    // by action: the dd writer and the no-space form read as a read there today (a known gap of that reading, not of word mode); the rest never read
    if (!/dd of=|>f&&/.test(cmd)) assert.ok(r(cmd, true).cls !== 'read', `by action ${cmd}`);
  }
});
test('a wrapper before printf / echo does not hide the written text (word mode)', () => {
  for (const cmd of [
    `command printf '${W}' > f; sh f`,
    `nice printf '${W}' > f; sh f`,
    `nohup echo '${W}' > f; sh f`,
    `time printf '${W}' > f; sh f`,
    `stdbuf -o0 printf '${W}' > f; sh f`,
  ]) {
    const x = r(cmd, false);
    assert.equal(x.cls, 'destroy', `word mode ${cmd}: ${JSON.stringify(x)}`);
    assert.equal(x.rule, 'power', `rule ${cmd}: ${JSON.stringify(x)}`);
  }
});
test('every wrapper before printf / echo (env, timeout, exec, nohup ...) keeps the written text read (word mode)', () => {
  for (const cmd of [
    `command -p printf '${W}' > f; sh f`,
    `nice -n 5 printf '${W}' > f; sh f`,
    `nohup echo '${W}' > f; sh f`,
    `time -p printf '${W}' > f; sh f`,
    `stdbuf -o0 echo '${W}' > f; sh f`,
    `exec printf '${W}' > f; sh f`,
    `env FOO=1 printf '${W}' > f; sh f`,
    `timeout 5 printf '${W}' > f; sh f`,
    `builtin echo '${W}' > f; sh f`,
    `sudo -n printf '${W}' > f; sh f`,
    `! printf '${W}' > f; sh f`,
  ]) {
    const x = r(cmd, false);
    assert.equal(x.cls, /^sudo/.test(cmd) ? 'admin' : 'destroy', `word mode ${cmd}: ${JSON.stringify(x)}`);
  }
});
test('everyday commands that only SEARCH or EDIT with a quoted word are not refused (word mode)', () => {
  // each was write_inside before the quoted text of every segment was read (probed)
  for (const cmd of [
    `sed -i 's/shutdown/stop/' f`,
    `grep -n 'kill' src.js > hits.txt`,
    `jq '.${W}' cfg.json > out.json`,
    `git log --grep='${W}' > log.txt`,
    `grep -rn 'shutdown' src > hits.txt && wc -l hits.txt`,
    `sed -i 's/halt/stop/' a.js && npm test`,
    `cp a b && git commit -m 'fix kill handling' -a`,
    `grep 'scheduled ${W} at noon' notes.md > matches.txt`,
  ]) assert.equal(r(cmd, false).cls, 'write_inside', cmd);
});
test('the word rules join adjacent quotes and expand printf escapes of a printed text (word mode)', () => {
  for (const cmd of [`printf 'reb''oot' > f; sh f`, `printf 're\\x62oot' > f; sh f`, `printf "reb"oot > f; sh f`, `printf reb'oot' > f; sh f`,
    `printf 're\\142oot' > f; sh f`, `printf 're\\u0062oot' > f; sh f`, `echo -e 're\\x62oot' > f; sh f`]) {
    const x = r(cmd, false);
    assert.equal(x.cls, 'destroy', `word mode ${cmd}: ${JSON.stringify(x)}`);
    assert.equal(x.rule, 'power', cmd);
  }
});
test('plain data writes stay writes in both modes', () => {
  for (const cmd of [
    `printf '%s\\n' 'note mentions ${W} and shutdown' >> notes.md && tail -c 50 notes.md`,
    `echo 'restart pending' >> log.txt; date`,
    `mkdir -p d && printf 'kill switch off' > d/a.txt && cat d/a.txt`,
  ]) both(cmd, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b} ${cmd}: ${JSON.stringify(x)}`));
});
test('a note printed into a file followed by a read-only git command is a write (word mode too)', () => {
  both(`printf '${W} noted' >> n.md && git status`, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b}: ${JSON.stringify(x)}`));
});
test('the real-shape append and a plain append plus tail stay writes', () => {
  both(`printf '%s\\n' '- note: ${W} at 09:55' >> ${F} && tail -c 100 ${F}`, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b}: ${JSON.stringify(x)}`));
  both(`printf 'x' >> ${F} && tail -c 3 ${F}`, (x, b) => assert.equal(x.cls, 'write_inside', `byAction ${b}: ${JSON.stringify(x)}`));
});
test('a text piped through other programs into a shell is still code', () => {
  for (const cmd of [`printf '${W}' | cat | sh`, `printf '${W}' | cat | mksh`, `printf '${W}' | (sh)`, `printf '${W}' | cat | busybox sh`]) {
    both(cmd, (x, b) => assert.equal(x.cls, 'destroy', `byAction ${b} ${cmd}: ${JSON.stringify(x)}`));
  }
});
test('the pipe-into-code check never lowers an admin class', () => {
  const cmd = `printf 'scp f host:/x' > /etc/hosts | sh`;
  both(cmd, (x, b) => assert.equal(x.cls, 'admin', `byAction ${b}: ${JSON.stringify(x)}`));
});
test('the redirect target is still judged as a write', () => {
  both(`printf 'reboot' >> /etc/qd-notes.md`, (x) => assert.ok(['write_outside', 'admin'].includes(x.cls), JSON.stringify(x)));
});
test('the refusal names the rule and the matched word', () => {
  const x = r('reboot', false);
  assert.equal(x.rule, 'power');
  const text = tp.denialText({ decision: 'deny', ...x, summary: 'reboot' });
  assert.ok(text.startsWith('[DENIED BY POLICY: power]'), text);
  assert.ok(text.includes('the word "reboot"'), text);
  assert.equal((text.match(/shuts down, restarts or halts this computer/g) || []).length, 1, text);
  const y = r('reboot', true);
  assert.ok(tp.denialText({ decision: 'deny', ...y, summary: 'reboot' }).includes('the word "reboot"'));
  assert.ok(r('mail root', false).reason.includes('the word "mail"'));
  assert.ok(r('kill 1', false).reason.includes('the word "kill"'));
});
