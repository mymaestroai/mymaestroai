'use strict';
// The elements tool: the controls of the window in front on a Windows computer, read through Microsoft UI Automation, as text.
// The script is ONE line of plain PowerShell (like every script in lib/windows.js: no iex, no Base64 decoding, no line break) and read-only: it only
// reads. Its text is a constant. The only things a call changes are three whole numbers (depth, limit and the taskbar flag as $true/$false) and the
// window filter, which is DATA: the filter's UTF-16 code units as a list of numbers ([char[]]@(72,105,...)) that PowerShell turns into a string held in a
// variable. It is never put into the script as text, so quotes, $(...), backticks, semicolons and line breaks in it cannot become code. (Base64 would do
// the same, but windows.js keeps FromBase64String out of every line because Microsoft Defender's AMSI blocks that pattern.)
// What it prints, one line each: MMUIAS <w> <h> (the main screen's size, physical pixels), MMUIAW <json> (a window), MMUIA <json> (an element:
// t type, n name, v value, e enabled, f focused, x y w h in screen pixels), MMUIAMORE (the walk stopped before the end), MMUIAOK (the last line).
// Rectangles are screen pixels of the per-monitor DPI aware process (windows.js AWARE), the pixels SetCursorPos uses and the main screen's top left is 0,0;
// toShot() turns them into the pixels of a screenshot of the main screen, the inverse of the click mapping (server.js toScreen).
const win = require('./windows');

const MAX_DEPTH = 8, MAX_LIMIT = 400, MAX_FILTER = 80, MAX_TEXT = 120, MAX_BYTES = 24 * 1024;
const OK = 'MMUIAOK';
const BEHIND = 'This window is behind another one: bring it to the front (click its taskbar button or use alt+tab), then read it again before clicking.';
const WALK_MS = 9000;   // the walk stops by itself after this long: a window that answers slowly cannot hold the computer

// Two Windows calls the control tree needs: the window in front and the taskbar's window.
const UIA_CS = 'using System; using System.Runtime.InteropServices; public class MMUia { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title); }';

const int = (v, name, min, max) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new win.WindowsError(`${name} must be a whole number from ${min} to ${max}.`);
  return v;
};

// The window filter as PowerShell data: '' or a list of the filter's UTF-16 code units. Nothing of the text itself is in the result.
function filterData(text) {
  if (text === undefined || text === null || text === '') return "''";
  if (typeof text !== 'string' || text.length > MAX_FILTER) throw new win.WindowsError(`window must be text of at most ${MAX_FILTER} characters.`);
  const codes = [];
  for (let i = 0; i < text.length; i++) codes.push(text.charCodeAt(i));
  return `-join [char[]]@(${codes.join(',')})`;
}

// The fixed part. $mmcut cuts a text to MAX_TEXT characters; the walk is breadth first over the control view.
const BODY = [
  `$mmcut = { param($s) if ($s -eq $null) { '' } elseif ($s.Length -gt ${MAX_TEXT}) { $s.Substring(0, ${MAX_TEXT}) } else { [string]$s } }`,
  '$mmsb = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
  "Write-Output ('MMUIAS ' + $mmsb.Width + ' ' + $mmsb.Height)",
  '$mmroots = New-Object System.Collections.ArrayList',
  "if ($mmfilter.Length -gt 0) { $mmall = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition); foreach ($mmw in $mmall) { if ($mmw.Current.Name.IndexOf($mmfilter, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { [void]$mmroots.Add($mmw); break } } } else { $mmh = [MMUia]::GetForegroundWindow(); if ($mmh -ne [IntPtr]::Zero) { [void]$mmroots.Add([System.Windows.Automation.AutomationElement]::FromHandle($mmh)) } }",
  "if ($mmtray) { $mmt = [MMUia]::FindWindow('Shell_TrayWnd', $null); if ($mmt -ne [IntPtr]::Zero) { [void]$mmroots.Add([System.Windows.Automation.AutomationElement]::FromHandle($mmt)) } }",
  '$mmwalker = [System.Windows.Automation.TreeWalker]::ControlViewWalker',
  '$mmclock = [System.Diagnostics.Stopwatch]::StartNew()',
  '$mmmore = $false',
  '$mmfg = [MMUia]::GetForegroundWindow().ToInt64()',
  "foreach ($mmroot in $mmroots) { $mmfront = ($mmroot.Current.NativeWindowHandle -eq $mmfg) -or ($mmroot.Current.ClassName -eq 'Shell_TrayWnd'); Write-Output ('MMUIAW ' + ([ordered]@{ t = (& $mmcut ($mmroot.Current.Name)); a = [bool]$mmfront } | ConvertTo-Json -Compress)); $mmq = New-Object System.Collections.Queue; $mmq.Enqueue(@($mmroot, 0)); $mmn = 0; "
    + 'while ($mmq.Count -gt 0 -and $mmn -lt $mmlimit -and $mmclock.ElapsedMilliseconds -lt ' + WALK_MS + ') { $mmi = $mmq.Dequeue(); $mme = $mmi[0]; $mmd = $mmi[1]; '
    + 'try { $mmc = $mme.Current; $mmr = $mmc.BoundingRectangle; if (-not $mmc.IsOffscreen -and -not $mmr.IsEmpty -and $mmr.Width -gt 0 -and $mmr.Height -gt 0) { '
    + "$mmv = ''; if (-not $mmc.IsPassword) { $mmp = $null; if ($mme.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$mmp)) { $mmv = [string]$mmp.Current.Value } }; "
    + "$mmo = [ordered]@{ t = ($mmc.ControlType.ProgrammaticName -replace '^ControlType\\.', ''); n = (& $mmcut ($mmc.Name)); v = (& $mmcut $mmv); e = [bool]$mmc.IsEnabled; f = [bool]$mmc.HasKeyboardFocus; x = [int]$mmr.X; y = [int]$mmr.Y; w = [int]$mmr.Width; h = [int]$mmr.Height }; "
    + "Write-Output ('MMUIA ' + ($mmo | ConvertTo-Json -Compress)); $mmn++ } } catch { }; "
    + 'if ($mmd -lt $mmdepth) { try { $mmk = $mmwalker.GetFirstChild($mme); while ($mmk -ne $null) { $mmq.Enqueue(@($mmk, ($mmd + 1))); $mmk = $mmwalker.GetNextSibling($mmk) } } catch { } } }; '
    + "if ($mmq.Count -gt 0) { $mmmore = $true } }",
  "if ($mmmore) { Write-Output 'MMUIAMORE' }",
  `Write-Output '${OK}'`,
];

// depth 1-8 and limit 10-400 are whole numbers (checked here), window is data (see filterData), taskbar a boolean, expectedPrimary the main screen's name
// when the screenshot said one (the same check the click makes: the live main screen must still be that one).
function uiaScript({ depth = 4, limit = 150, window: filter, taskbar = false, expectedPrimary } = {}) {
  int(depth, 'depth', 1, MAX_DEPTH); int(limit, 'limit', 10, MAX_LIMIT);
  if (typeof taskbar !== 'boolean') throw new win.WindowsError('taskbar must be true or false.');
  const data = filterData(filter);
  const pcheck = win.primaryCheck(expectedPrimary);
  return win.plainLine([
    ...win.head, "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    win.here(win.INPUT_CS), win.here(UIA_CS), win.AWARE, win.LOAD_FORMS, ...(pcheck ? [pcheck] : []),
    'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
    `$mmdepth = ${depth}`, `$mmlimit = ${limit}`, `$mmtray = ${taskbar ? '$true' : '$false'}`, `$mmfilter = ${data === "''" ? "''" : `(${data})`}`,
    ...BODY,
  ].join('; '));
}

// The computer's answer -> { screen: {w,h}|null, windows: [{ title, elements: [{type,name,value,enabled,focused,x,y,w,h}] }], more, ok }.
// A line counts only in the exact shape this script prints; the shell's prompt in front of a line is removed.
function parseUia(stdout) {
  const s = String(stdout == null ? '' : stdout).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '');
  const out = { screen: null, windows: [], more: false, ok: false };
  const str = (v) => (typeof v === 'string' ? v : '');
  for (const raw of s.split(/\r?\n/)) {
    const l = raw.replace(/^PS [^>]*> ?/, '');
    if (l === OK) { out.ok = true; continue; }
    if (l === 'MMUIAMORE') { out.more = true; continue; }
    let m = /^MMUIAS (\d{1,6}) (\d{1,6})$/.exec(l);
    if (m) { out.screen = { w: Number(m[1]), h: Number(m[2]) }; continue; }
    if (l.startsWith('MMUIAW ')) {
      try { const j = JSON.parse(l.slice(7)); out.windows.push({ title: str(j && j.t), front: !(j && j.a === false), elements: [] }); } catch { /* not one of ours */ }
      continue;
    }
    if (l.startsWith('MMUIA ') && out.windows.length) {
      let j; try { j = JSON.parse(l.slice(6)); } catch { continue; }
      if (!j || typeof j !== 'object' || ![j.x, j.y, j.w, j.h].every(Number.isInteger)) continue;
      out.windows[out.windows.length - 1].elements.push({ type: str(j.t), name: str(j.n), value: str(j.v), enabled: j.e !== false, focused: j.f === true, x: j.x, y: j.y, w: j.w, h: j.h });
    }
  }
  return out;
}

// A rectangle in screen pixels -> the box and the centre in the pixels of a screenshot of the main screen ({ width, height, screenWidth, screenHeight }).
// This is the inverse of the click: a click at shot pixel (px,py) lands on screen pixel round(px * screenWidth / width) (server.js toScreen). The part of
// the rectangle that is on the main screen is kept; null when none of it is.
function toShot(rect, shot) {
  const sw = shot.screenWidth, sh = shot.screenHeight;
  const x0 = Math.max(0, rect.x), y0 = Math.max(0, rect.y), x1 = Math.min(sw, rect.x + rect.w), y1 = Math.min(sh, rect.y + rect.h);
  if (x1 <= x0 || y1 <= y0) return null;
  const kx = shot.width / sw, ky = shot.height / sh;   // shot pixels per screen pixel
  const clamp = (v, max) => Math.max(0, Math.min(max - 1, v));
  const bx = clamp(Math.floor(x0 * kx), shot.width), by = clamp(Math.floor(y0 * ky), shot.height);
  const bx1 = Math.min(shot.width, Math.max(bx + 1, Math.ceil(x1 * kx))), by1 = Math.min(shot.height, Math.max(by + 1, Math.ceil(y1 * ky)));
  // The click point: the centre's shot pixel, else a neighbour within 1 px, the first whose projection through the click mapping (shotToScreen) falls
  // inside the box [x0, x1) x [y0, y1) of the screen. Both axes are independent. null (no point) when no pixel does.
  const pick = (centre, max, lo, hi, axis) => {
    for (const d of [0, -1, 1]) {
      const p = clamp(centre, max) + d;
      if (p < 0 || p >= max) continue;
      const s = axis === 'x' ? shotToScreen(shot, p, 0).x : shotToScreen(shot, 0, p).y;
      if (s >= lo && s < hi) return p;
    }
    return null;
  };
  const cx = pick(Math.round(((x0 + x1) / 2) * kx), shot.width, x0, x1, 'x'), cy = pick(Math.round(((y0 + y1) / 2) * ky), shot.height, y0, y1, 'y');
  const ok = cx !== null && cy !== null;
  return { x: bx, y: by, w: bx1 - bx, h: by1 - by, cx: ok ? cx : null, cy: ok ? cy : null };
}

// The click mapping, in ONE place (server.js toScreen calls it after its own checks): shot pixel -> screen pixel. The scale is shot.sx / shot.sy when the
// shot has them (a remembered shot does), else screen size / shot size.
function shotToScreen(shot, x, y) {
  const sx = shot.sx !== undefined ? shot.sx : shot.screenWidth / shot.width, sy = shot.sy !== undefined ? shot.sy : shot.screenHeight / shot.height;
  return { x: Math.min(shot.screenWidth - 1, Math.round(x * sx)), y: Math.min(shot.screenHeight - 1, Math.round(y * sy)) };
}

// The text for the agent. `clean` is the server's text cleaner (control characters out, secrets hidden, cut). Cut at MAX_BYTES with a note.
function formatElements(parsed, shot, clean) {
  const q = (s) => clean(s, MAX_TEXT).replace(/"/g, "'");
  const lines = [];
  let n = 0, dropped = 0;
  for (const w of parsed.windows) {
    lines.push(`Window "${q(w.title)}":`);
    const behind = w.front === false;   // another window covers it: a click point might hit the window on top, so none is given
    for (const e of w.elements) {
      const b = toShot(e, shot);
      if (!b) { dropped++; continue; }
      n++;
      const value = e.value ? ` [${q(e.value)}]` : '';
      const point = behind ? '' : b.cx === null ? ' too small to click by point' : ` click ${b.cx},${b.cy}`;
      lines.push(`${n}. ${clean(e.type, 40) || 'Unknown'} "${q(e.name)}"${value} (${b.x},${b.y} ${b.w}x${b.h})${point}${e.enabled ? '' : ' disabled'}${e.focused ? ' focused' : ''}`);
    }
    if (behind) lines.push(BEHIND);
  }
  if (!n) lines.push('No controls found in that window on this screenshot\'s screen.');
  const tail = [];
  if (parsed.more) tail.push('The list stops here: there are more controls. Use a larger limit or depth, or the window filter.');
  if (dropped) tail.push(`${dropped} control${dropped === 1 ? ' is' : 's are'} not shown: outside this screenshot's screen.`);
  let text = '', cut = 0;
  const all = [...lines, ...tail];
  for (let i = 0; i < all.length; i++) {
    const next = (text ? text + '\n' : '') + all[i];
    if (Buffer.byteLength(next) > MAX_BYTES - 200) { cut = all.length - i; break; }
    text = next;
  }
  if (cut) text += `\n[Cut at 24 KB: ${cut} more line${cut === 1 ? '' : 's'} not shown. Use a smaller depth or limit, or the window filter.]`;
  return { text, count: n };
}

module.exports = { uiaScript, filterData, parseUia, toShot, shotToScreen, BEHIND, formatElements, UIA_CS, BODY, MAX_BYTES, MAX_DEPTH, MAX_LIMIT, MAX_FILTER, OK };
