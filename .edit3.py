p='/tmp/cl-rcspeed/test/remote-computers-tools.test.js'
s=open(p).read()
def rep(a,b):
    global s
    assert s.count(a)==1,a
    s=s.replace(a,b)
# test 42
rep("{ cmds: `${win.CMD_USER_GUARD}dir C:\\\\\\r\\n`, type: 1,","{ cmds: `${win.cmdUserGuard(/MM-RUN-AS-SYSTEM-([0-9a-f]{12})&/.exec(c2.fields.cmds)[1])}dir C:\\\\\\r\\n`, type: 1,")
# test 43: replace whole body
a=s.index("test('tools: run as user on Windows is guarded")
b=s.index("// A Linux and a macOS computer next to the Windows one")
new=r'''test('tools: run as user on Windows is guarded against the system token (MeshCentral 1.3.1); as system and sh have no guard', async () => {
  const MSG = /^demo-pc's remote agent runs "as user" commands with the system account, so this command was not run\. Use as: "system" for system tasks; for something in the user's own profile or desktop, ask the owner\. \(MeshCentral 1\.3\.2 fixes this; your Maestro still uses 1\.3\.1\.\)$/;
  const last = (t) => t.calls.filter((x) => x.action === 'runcommands').slice(-1)[0];
  const nonceOf = (cmds) => /MM-RUN-AS-(?:'\s*\+\s*')?SYSTEM-(?:'\s*\+\s*')?([0-9a-f]{12})/.exec(cmds)[1];
  const t = setup();
  t.handlers.runcommands = async () => ({ result: 'hello\r\n' });
  // (a) the wire: user -> runAsUser 2, system -> 0; (b) the guard comes first, the command only inside/after it; (f) system has none.
  assert.strictEqual((await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'whoami', as: 'user' })).output, 'hello');
  const ps = last(t);
  assert.strictEqual(ps.fields.runAsUser, 2);
  const n1 = nonceOf(ps.fields.cmds);
  assert.match(n1, /^[0-9a-f]{12}$/);
  assert.ok(ps.fields.cmds.startsWith(win.psUserGuard(n1)), 'PowerShell line starts with the guard');
  assert.strictEqual(win.psUserGuard(n1), `if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) { Write-Output ('MM-RUN-AS-' + 'SYSTEM-' + '${n1}') } else { `);
  assert.ok(!ps.fields.cmds.includes(`MM-RUN-AS-SYSTEM-${n1}`), 'the sent line does not contain the whole marker');
  assert.ok(ps.fields.cmds.endsWith(' }'));
  assert.ok(ps.fields.cmds.indexOf("'whoami'") > win.psUserGuard(n1).length, 'the command is only inside the else branch');
  assert.strictEqual(ps.fields.cmds, win.runLine('whoami', { asUser: true, nonce: n1 }));
  await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'whoami', as: 'user' });
  assert.notStrictEqual(nonceOf(last(t).fields.cmds), n1, 'a new nonce for every request');
  await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'dir', shell: 'cmd', as: 'user' });
  const cm = last(t);
  assert.strictEqual(cm.fields.runAsUser, 2);
  const cn = nonceOf(cm.fields.cmds);
  const GUARD = `%windir%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -noprofile -nologo -noninteractive -command "if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) { exit 3 } else { exit 0 }" || (echo MM-RUN-AS-SYSTEM-${cn}& exit 0)\r\n`;
  assert.strictEqual(cm.fields.cmds, `${GUARD}dir\r\n`);   // fails closed: only a positively verified non-system token runs the command
  assert.strictEqual(win.cmdUserGuard(cn), GUARD);
  // bad nonces are refused by the builders
  for (const bad of [undefined, null, '', 'abc', 'ABCDEF123456', '0123456789ab1', '0123456789a', '0123456789a;', 123456789012]) {
    assert.throws(() => win.cmdUserGuard(bad), win.WindowsError);
    assert.throws(() => win.runLine('x', { asUser: true, nonce: bad }), win.WindowsError);
  }
  assert.throws(() => win.runLine('x', { asUser: true }));
  await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'whoami' });
  assert.strictEqual(last(t).fields.runAsUser, 0);
  assert.strictEqual(last(t).fields.cmds, win.runLine('whoami'));
  assert.ok(!last(t).fields.cmds.includes('MM-RUN-AS'));
  await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'dir', shell: 'cmd' });
  assert.strictEqual(last(t).fields.cmds, 'dir\r\n');
  // (c) the marker of THIS request as a line of its own: refused, the output is not returned; for both shells.
  for (const shell of ['powershell', 'cmd']) {
    t.handlers.runcommands = async (f) => ({ result: `Microsoft Windows [Version 10.0.22631]\r\n\r\nC:\\>\r\nMM-RUN-AS-SYSTEM-${nonceOf(f.cmds)}\r\nC:\\>exit\r\n` });
    const r = await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'whoami', shell, as: 'user' });
    assert.match(r.error, MSG, shell);
    assert.strictEqual(r.output, undefined);
    assert.ok(t.logs.some((l) => /refused: the remote agent runs "as user" commands with the system account/.test(l)));
    // the old fixed text and a marker with another nonce are ordinary output
    t.handlers.runcommands = async () => ({ result: 'MM-RUN-AS-SYSTEM\r\n' });
    assert.strictEqual((await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'whoami', shell, as: 'user' })).output, 'MM-RUN-AS-SYSTEM', shell);
    t.handlers.runcommands = async (f) => ({ result: `MM-RUN-AS-SYSTEM-${nonceOf(f.cmds) === '000000000000' ? '111111111111' : '000000000000'}\r\n` });
    assert.match((await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'whoami', shell, as: 'user' })).output, /^MM-RUN-AS-SYSTEM-[0-9]{12}$/, shell);
  }
  // (e) an echo of the sent line (the marker only inside a longer line) and the agent's own command text do not trigger.
  t.handlers.runcommands = async (f) => ({ result: `PS C:\\> ${f.cmds}\r\nhello\r\nPS C:\\> exit\r\n` });
  assert.strictEqual((await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'echo MM-RUN-AS-SYSTEM', as: 'user' })).output, 'hello');
  t.handlers.runcommands = async (f) => ({ result: `C:\\>${f.cmds.split('\r\n')[0]}\r\nC:\\>\r\nhello\r\nC:\\>exit\r\n` });
  assert.strictEqual((await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'dir', shell: 'cmd', as: 'user' })).output, 'hello');
  // (f) as system: the marker line is plain output, never a refusal.
  t.handlers.runcommands = async () => ({ result: 'MM-RUN-AS-SYSTEM\r\n' });
  assert.strictEqual((await t.call('run', { ...AGENT, computer: 'demo-pc', command: 'x' })).output, 'MM-RUN-AS-SYSTEM');
  // Linux: unchanged, no guard.
  const l = setup({ handlers: { nodes: async () => ({ action: 'nodes', nodes: OTHER_NODES }) } });
  l.handlers.runcommands = async () => ({ result: 'MM-RUN-AS-SYSTEM\n' });
  assert.strictEqual((await l.call('run', { ...AGENT, computer: 'penguin', command: 'id -u', as: 'user' })).output, 'MM-RUN-AS-SYSTEM');
  assert.strictEqual(last(l).fields.cmds, 'id -u\n');
  // The tool description says it.
  assert.match(TOOLS.find((x) => x.name === 'run').description, /refused, and nothing runs, when the computer would run it with the system account/);
});

'''
s=s[:a]+new+s[b:]
# fix 2 tests
rep("test('tools: monitor query: a second capture with the same screens stays clickable'",r'''const MQ_OUT_1 = 'MON|\\\\.\\DISPLAY1|0|0|0|1920|1080|0|0|1920|1080\r\nMON|\\\\.\\DISPLAY2|1|1920|0|1920|1080|1920|0|1920|1080\r\nMONOK\r\n';   // the other screen is now the main one
test('tools: main screen: a remembered id whose capture fails is dropped at once and the same call discovers the new main screen', async () => {
  const t = mqSetup(MQ_OUT);
  await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  const caps = t.captures.length;
  t.shot.hook = async (opts) => { if (opts.primaryId === 2) throw Object.assign(new Error('capture failed'), { code: 'EGONE' }); };   // screen 2 is gone
  t.handlers.runcommands = async (f) => ({ result: f.cmds === win.plainLine(win.monitorsScript()) ? MQ_OUT_1 : 'MMOK\r\n' });
  const r = await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.strictEqual(r.error, undefined);
  assert.strictEqual(r.note, undefined, 'confirmed picture');
  assert.deepStrictEqual(t.captures.slice(caps).map((c) => c.opts.primaryId), [2, undefined, 1], 'the hinted capture once (no retry with the same id), the unhinted one, the new main screen');
  assert.strictEqual(t.queries().length, 2, 'the list was asked again');
  assert.deepStrictEqual(await t.call('click', { ...AGENT, computer: 'demo-pc', shot: r.shot, x: 10, y: 10 }), { ok: true });
  const c2 = t.captures.length;
  await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.deepStrictEqual(t.captures.slice(c2).map((c) => c.opts.primaryId), [1], 'the new id is remembered');
});

test('tools: main screen: a failed remembered capture with no time left is SWITCH_FAILED and the next call does not use the old id', async () => {
  const t = mqSetup(MQ_OUT);
  await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  const caps = t.captures.length;
  let first = true;
  t.shot.hook = async (opts) => { if (opts.primaryId === 2 && first) { first = false; t.time.t += 400000; throw Object.assign(new Error('capture failed'), { code: 'EGONE' }); } };
  const r = await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.strictEqual(r.error, SWITCH_TEXT);
  assert.strictEqual(t.captures.length, caps + 1, 'no retry, no discovery');
  const r2 = await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.strictEqual(r2.error, undefined);
  assert.strictEqual(t.captures[caps + 1].opts.primaryId, undefined, 'fresh discovery: the old id is not tried first');
});

test('tools: monitor query: a second capture with the same screens stays clickable\'''')
open(p,'w').write(s)
