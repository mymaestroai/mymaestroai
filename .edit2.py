p='/tmp/cl-rcspeed/modules/remote-computers/server.js'
s=open(p).read()
def rep(a,b):
    global s
    assert s.count(a)==1,a
    s=s.replace(a,b)
rep("""    let shot = null, firstErr = null, fromCache = false;
    try {
      shot = hintId !== null ? await shootMain(hintId, 'capture1') : await shootDesktop(pc, maxWidth, waitMs, outOfTime, {}, T.sub('capture1'));
    } catch""","""    let shot = null, firstErr = null, fromCache = false, hint = hintId;
    try {
      if (hint !== null) {
        // The remembered id is tried once, never again with the same id. A failure that is not out of time and not a screen list means the screen is probably
        // gone: forget it at once and go on the normal discovery path (the whole call is out of time: SWITCH_FAILED, the id stays forgotten).
        try { shot = await shootDesktop(pc, maxWidth, waitMs, () => outOfTimeErr, { primaryId: hint }, T.sub('capture1')); } catch (e0) {
          if (e0 === outOfTimeErr || (e0 && Array.isArray(e0.primaryDisplays))) throw e0;
          monitorCache.delete(pc.id);
          T.mark('stale');
          if (waitMs() < MIN_WAIT_MS) throw new ToolError(SWITCH_FAILED);
          hint = null;
          shot = await shootDesktop(pc, maxWidth, waitMs, outOfTime, {}, T.sub('capture1'));
        }
      } else shot = await shootDesktop(pc, maxWidth, waitMs, outOfTime, {}, T.sub('capture1'));
    } catch""")
rep("    if (hintId !== null) {\n      const got","    if (hint !== null) {\n      const got")
rep("shot.display === hintId && shot.onPrimary","shot.display === hint && shot.onPrimary")
rep("shot.onPrimary !== true || hintId !== null) && shown.length","shot.onPrimary !== true || hint !== null) && shown.length")
# fix 3
rep("""    let cmds;
    const guarded = as === 'user' && windows;
    try { cmds = shell === 'sh' ? `${command}\\n` : shell === 'cmd' ? `${guarded ? win.CMD_USER_GUARD : ''}${command}\\r\\n` : win.runLine(command, { asUser: guarded })""","""    let cmds;
    const guarded = as === 'user' && windows;
    const nonce = require('crypto').randomBytes(6).toString('hex');   // this request's refusal marker: only a line equal to it refuses
    const marker = win.runAsSystemMarker(nonce), cmdGuard = win.cmdUserGuard(nonce);
    try { cmds = shell === 'sh' ? `${command}\\n` : shell === 'cmd' ? `${guarded ? cmdGuard : ''}${command}\\r\\n` : win.runLine(command, { asUser: guarded, nonce })""")
rep("out.split(win.CMD_USER_GUARD.trim()).join('')","out.split(cmdGuard.trim()).join('')")
rep("new RegExp(`^${win.RUN_AS_SYSTEM_MARKER}[ \\\\t]*$`, 'm').test(tidy.replace(/\\r/g, ''))","tidy.replace(/\\r/g, '').split('\\n').some((l) => l.replace(/[ \\t]+$/, '') === marker)")
open(p,'w').write(s)
