'use strict';
// PowerShell for Windows computers, as pure functions. Every action is ONE line of plain, readable PowerShell (statements joined with "; "), sent with
// runcommands type 2: the agent starts powershell.exe -noprofile -nologo -command - and writes "<cmds>\r\nexit\r\n" to its stdin
// (agents/meshcore.js:1974-2038, the type 2 branch at :2005-2018). There is no cmd.exe in the way (cmd takes about 8191 characters per line), no script file
// of ours is written to the computer (Add-Type still compiles the C# helper through temporary files, as PowerShell always does), and the line has no line break.
// Why plain: Microsoft Defender's AMSI blocks "iex over Base64-decoded text" (an old obfuscation pattern) intermittently, with
// ScriptContainedMaliciousContent. So there is no iex, no Invoke-Expression, no FromBase64String and no -EncodedCommand here. Caller text becomes a quoted
// literal built from plain pieces (psLiteral): it is never decoded and never evaluated. The one exception is run's own command, which the caller wants
// executed: it is a literal too, handed to [scriptblock]::Create and dot-sourced (runLine). Everything else is an integer or a fixed word that this file
// checks first.
// Screenshots are NOT here: a PowerShell screenshot script (System.Drawing CopyFromScreen, then Base64 text out) looks like PowerShell Empire's
// Get-Screenshot and Defender flags it as HackTool:PowerShell/EmpireGetScreenshot.C. The picture comes through MeshCentral's remote-desktop channel
// instead (lib/kvmshot.js), with no PowerShell at all.

const MAX_LINE = 60000;
const MAX_TYPE_CHARS = 2000;
const OK_LINE = 'MMOK';

class WindowsError extends Error {
  constructor(message, code) { super(message); this.name = 'WindowsError'; this.code = code || 'EBADARG'; }
}

// A PowerShell expression whose value is exactly `text`. Printable ASCII only: the single-quoted string ('' for a quote). Anything else: a FLAT list,
// (-join @('run','run',[char]0x2018,...)), one piece per ASCII run or per other UTF-16 code unit. A long '+' chain would nest as deep as it is long and
// can overflow PowerShell's recursive parser; a list is one level. Curly quotes, $, backtick, # and line breaks all travel as [char]. Empty text is ''.
function psLiteral(text) {
  const s = String(text);
  if (!s) return "''";
  const quote = (r) => "'" + r.replace(/'/g, "''") + "'";
  if (/^[\x20-\x7e]+$/.test(s)) return quote(s);
  const parts = [];
  let run = '';
  const flush = () => { if (run) { parts.push(quote(run)); run = ''; } };
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c <= 0x7e) run += s[i];
    else { flush(); parts.push('[char]0x' + c.toString(16).toUpperCase().padStart(4, '0')); }
  }
  flush();
  return '(-join @(' + parts.join(',') + '))';
}

// The line to send: the script already joined into one line. Nothing is changed.
function plainLine(script) {
  if (typeof script !== 'string' || !script) throw new WindowsError('A script is needed.');
  if (/[\r\n]/.test(script)) throw new WindowsError('A script line must not contain a line break.', 'EBADARG');
  if (script.length > MAX_LINE) throw new WindowsError('That is too long to send in one command.', 'ETOOLONG');
  return script;
}

// The line for the run tool: the caller's command is a literal that becomes a script block and is dot-sourced (the scope iex used to give).
// "as user" guard. MeshCentral 1.3.1 on Windows moves the process into the user's session but keeps the agent's LocalSystem token, so the command would
// run as SYSTEM while the caller was told it runs as the user. The guard checks the token first; when it is the system account (or cannot be verified) it
// prints MM-RUN-AS-SYSTEM-<nonce> and the command is not run. The nonce (12 lowercase hex characters, new for every request) is the only variable text.
// PowerShell: the whole command line is the else branch of an if, so it is parsed but never executed when the guard fires; the marker is joined at run
// time from pieces so an echo of the sent line cannot contain it.
// cmd: the guard is its own line; the command runs ONLY when a fixed-path powershell positively says the token is not the system account. Any failure to
// start powershell, or any non-zero exit, prints the marker and ends the shell before it reads the next line (the command).
const NONCE_RE = /^[0-9a-f]{12}$/;
function checkNonce(nonce) {
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw new WindowsError('The run marker is not valid.', 'EBADNONCE');
  return nonce;
}
const RUN_AS_SYSTEM_MARKER_PREFIX = 'MM-RUN-AS-SYSTEM-';
function runAsSystemMarker(nonce) { return RUN_AS_SYSTEM_MARKER_PREFIX + checkNonce(nonce); }
function psUserGuard(nonce) {
  checkNonce(nonce);
  return `if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) { Write-Output ('MM-RUN-AS-' + 'SYSTEM-' + '${nonce}') } else { `;
}
function cmdUserGuard(nonce) {
  checkNonce(nonce);
  return `%windir%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -noprofile -nologo -noninteractive -command "if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) { exit 3 } else { exit 0 }" || (echo ${RUN_AS_SYSTEM_MARKER_PREFIX}${nonce}& exit 0)\r\n`;
}

function runLine(command, { asUser = false, nonce } = {}) {
  let line = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; . ([scriptblock]::Create(${psLiteral(command)}))`;
  if (asUser) line = `${psUserGuard(nonce)}${line} }`;
  if (line.length > MAX_LINE) throw new WindowsError(`That command is too long to send (${MAX_LINE} characters on the line; characters outside plain English count about 12 each). Split it up.`, 'ETOOLONG');
  return plainLine(line);
}

// True when Defender (AMSI) blocked what was sent. strict (for run, whose output is the caller's own and may quote the message, for example while
// reading Defender's logs): only PowerShell's own error record for the block counts.
const AV_RECORD = /(?:^|\n)[ \t]*\+[ \t]*FullyQualifiedErrorId[ \t]*:[ \t]*ScriptContainedMaliciousContent\b/;
const STRICT_CREATE = /(?:^|\n)Exception calling "Create" with "1" argument\(s\): "This script contains malicious content and has been blocked by your antivirus software/;
function blockedByAntivirus(output, { strict = false } = {}) {
  const s = String(output == null ? '' : output).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '');   // colour codes around the error record
  if (AV_RECORD.test(s)) return true;
  if (strict) return STRICT_CREATE.test(s);
  return s.includes('ScriptContainedMaliciousContent') || /contains malicious content and has been blocked by your antivirus software/i.test(s);
}

const int = (v, name, min, max) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new WindowsError(`${name} must be a whole number from ${min} to ${max}.`);
  return v;
};

// The C# helper compiled on the computer. Only what the scripts below use.
const INPUT_CS = `
using System; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public class MMIn {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int x; public int y; }
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(PT pt, uint flags);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr mon, int type, out uint dx, out uint dy);
  public static void Aware() { try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch (EntryPointNotFoundException) { SetProcessDPIAware(); } catch (DllNotFoundException) { SetProcessDPIAware(); } }
  public static uint Dpi(int x, int y) { try { PT p = new PT(); p.x = x; p.y = y; uint dx = 0, dy = 0; if (GetDpiForMonitor(MonitorFromPoint(p, 2), 0, out dx, out dy) == 0) return dx; } catch (Exception) { } return 0; }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  static void Send(INPUT i) { if (SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))) != 1) throw new Exception("The computer did not accept the input (is a secure screen showing?)."); }
  public static void Mouse(uint flags, int data) { INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = unchecked((uint)data); Send(i); }
  public static void Key(ushort vk, uint flags) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.dwFlags = flags; Send(i); }
  public static void Uni(ushort ch, bool up) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wScan = ch; i.u.ki.dwFlags = 4u | (up ? 2u : 0u); Send(i); }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint tid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, EntryPoint = "VkKeyScanExW")] public static extern short VkKeyScanEx(char ch, IntPtr hkl);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyEx(uint code, uint type, IntPtr hkl);
  [DllImport("user32.dll")] static extern short GetKeyState(int vk);
  static void Real(ushort vk, ushort scan, bool up) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = up ? 2u : 0u; Send(i); }
  static void Spin(int ms) { System.Diagnostics.Stopwatch w = System.Diagnostics.Stopwatch.StartNew(); while (w.Elapsed.TotalMilliseconds < ms) { Thread.SpinWait(50); } }
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  static bool Dn(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }
  static void Guard(IntPtr fg, IntPtr hkl, bool shiftOurs) { if (Dn(0x11) || Dn(0x12) || Dn(0x5B) || Dn(0x5C) || (!shiftOurs && Dn(0x10))) { throw new Exception("a modifier key is held down"); } uint gp = 0; if (GetForegroundWindow() != fg || GetKeyboardLayout(GetWindowThreadProcessId(fg, out gp)) != hkl) { throw new Exception("the window in front changed while typing"); } }
  [StructLayout(LayoutKind.Sequential)] public struct RC { public int l; public int t; public int r; public int b; }
  [StructLayout(LayoutKind.Sequential)] public struct GTI { public uint cb; public uint flags; public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture; public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret; public RC rcCaret; }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GTI info);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, EntryPoint = "GetClassNameW")] static extern int GetClassName(IntPtr h, StringBuilder b, int n);
  [DllImport("user32.dll", ExactSpelling = true, EntryPoint = "GetWindowLongW")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, EntryPoint = "SendMessageTimeoutW")] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, EntryPoint = "RealGetWindowClassW")] static extern uint RealGetWindowClass(IntPtr h, StringBuilder b, uint n);
  static string Cls(IntPtr h) { StringBuilder b = new StringBuilder(256); GetClassName(h, b, 256); return b.ToString(); }
  public static void NotDesktop(IntPtr fg) { if (fg == IntPtr.Zero) { throw new Exception("the desktop is in front, not a program window"); } string c = Cls(fg); if (c == "Progman" || c == "WorkerW") { throw new Exception("the desktop is in front, not a program window"); } }
  static IntPtr Focus(uint tid) { GTI g = new GTI(); g.cb = (uint)Marshal.SizeOf(typeof(GTI)); if (!GetGUIThreadInfo(tid, ref g)) { return IntPtr.Zero; } return g.hwndFocus; }
  static string Norm(string x) { return x.Replace(((char)13).ToString() + ((char)10).ToString(), ((char)10).ToString()).Replace((char)13, (char)10); }
  static string ReadAll(IntPtr h, string why) { IntPtr r = IntPtr.Zero; if (SendMessageTimeout(h, 0x000Eu, IntPtr.Zero, IntPtr.Zero, 0x22u, 5000u, out r) == IntPtr.Zero) { throw new Exception(why); } long len = r.ToInt64(); if (len > 1000000) { return null; } IntPtr b = Marshal.AllocHGlobal((int)((len + 1) * 2)); try { Marshal.WriteInt16(b, 0, (short)0); if (SendMessageTimeout(h, 0x000Du, new IntPtr(len + 1), b, 0x22u, 5000u, out r) == IntPtr.Zero) { throw new Exception(why); } return Marshal.PtrToStringUni(b); } finally { Marshal.FreeHGlobal(b); } }
  static bool Rich(IntPtr h) { return Cls(h).IndexOf("RICHEDIT", StringComparison.OrdinalIgnoreCase) >= 0; }
  public static bool IsText(IntPtr h) { if (Rich(h)) { return true; } StringBuilder b = new StringBuilder(256); RealGetWindowClass(h, b, 256u); if (String.Equals(b.ToString(), "Edit", StringComparison.OrdinalIgnoreCase)) { return true; } string c = Cls(h); string[] ks = new string[] { "Edit", "TEdit", "TMemo", "ThunderRT6TextBox", "ThunderTextBox" }; for (int i = 0; i < ks.Length; i++) { if (String.Equals(c, ks[i], StringComparison.OrdinalIgnoreCase)) { return true; } } return c.IndexOf(".EDIT.", StringComparison.OrdinalIgnoreCase) >= 0; }
  static bool Has(IntPtr h, IntPtr fg) { if (fg == IntPtr.Zero || GetForegroundWindow() != fg) { return false; } IntPtr root = GetAncestor(h, 2u); if (root == IntPtr.Zero || root != GetAncestor(fg, 2u)) { return false; } uint p = 0; uint q = 0; return Focus(GetWindowThreadProcessId(fg, out p)) == h || Focus(GetWindowThreadProcessId(h, out q)) == h; }
  static void Sel(IntPtr h, out int a, out int b) { IntPtr pa = IntPtr.Zero; IntPtr pb = IntPtr.Zero; try { pa = Marshal.AllocHGlobal(4); pb = Marshal.AllocHGlobal(4); Marshal.WriteInt32(pa, 0, 0); Marshal.WriteInt32(pb, 0, 0); IntPtr rs = IntPtr.Zero; if (SendMessageTimeout(h, 0x00B0u, pa, pb, 0x22u, 5000u, out rs) == IntPtr.Zero) { throw new Exception("the program is not answering; nothing was typed"); } a = Marshal.ReadInt32(pa, 0); b = Marshal.ReadInt32(pb, 0); } finally { if (pa != IntPtr.Zero) { Marshal.FreeHGlobal(pa); } if (pb != IntPtr.Zero) { Marshal.FreeHGlobal(pb); } } if (a > b) { int w = a; a = b; b = w; } }
  static bool All(IntPtr h) { string t = ReadAll(h, "the program is not answering; nothing was typed"); if (t == null) { return false; } if (t.Length == 0) { return true; } int a; int b; Sel(h, out a, out b); return a == 0 && b >= (Rich(h) ? Norm(t).Length : t.Length); }
  static void Last(IntPtr fg, IntPtr hkl, IntPtr h) { try { Guard(fg, hkl, false); } catch (Exception e) { if (e.Message == "a modifier key is held down") { throw; } throw new Exception("the keyboard focus i" + "s no longer in the field that was checked"); } if (!Has(h, fg)) { throw new Exception("the keyboard focus i" + "s no longer in the field that was checked"); } }
  public static void TypeInto(string s, IntPtr h, bool whole) { IntPtr fg = GetForegroundWindow(); NotDesktop(fg); for (int i = 0; i < s.Length; i++) { if (s[i] < 32) { throw new Exception("only one line of plain text can be typed into a field; nothing was typed"); } } if (!IsText(h)) { throw new Exception("this field only take" + "s key presses, which could land in another field, so the helper does not type into it; nothing was typed"); } if (!Has(h, fg)) { throw new Exception("the keyboard focus i" + "s no longer in the field that was checked"); } if (!IsWindowEnabled(h)) { throw new Exception("this field cannot be" + " edited; nothing was typed"); } bool rich = Rich(h); if (!rich) { int st = GetWindowLong(h, -16); if ((st & 0x0800) != 0) { throw new Exception("this field cannot be" + " edited; nothing was typed"); } if ((st & 0x2000) != 0) { for (int i = 0; i < s.Length; i++) { if (s[i] < '0' || s[i] > '9') { throw new Exception("this field takes dig" + "its only; nothing was typed"); } } } } if (whole) { System.Diagnostics.Stopwatch w = System.Diagnostics.Stopwatch.StartNew(); while (!All(h)) { if (w.ElapsedMilliseconds >= 1000) { throw new Exception("this field can only " + "be filled as a whole and its text is not all selected; nothing was typed"); } Thread.Sleep(50); } } uint pid = 0; uint tid = GetWindowThreadProcessId(fg, out pid); Insert(fg, GetKeyboardLayout(tid), tid, h, s, rich, true); }
  static void Insert(IntPtr fg, IntPtr hkl, uint tid, IntPtr h, string s, bool rich, bool bound) { if ((GetWindowLong(h, -16) & 0x20) != 0) { throw new Exception("this is a password field"); } string requested = Norm(s); string n = requested.Replace((char)10, (char)13); if (n.Length == 0) { return; } string before = ReadAll(h, "the program is not answering; nothing was typed"); int a; int b; Sel(h, out a, out b); string nb = before == null ? null : rich ? Norm(before) : before; bool usable = nb != null && a >= 0 && b <= nb.Length; if (bound) { Last(fg, hkl, h); } else { Guard(fg, hkl, false); } if (!bound && Focus(tid) != h) { throw new Exception("the window in front changed while typing"); } IntPtr p = Marshal.StringToHGlobalUni(n); IntPtr r = IntPtr.Zero; bool sent = false; try { sent = SendMessageTimeout(h, 0x00C2u, new IntPtr(1), p, 0x22u, 5000u, out r) != IntPtr.Zero; } finally { Marshal.FreeHGlobal(p); } if (!sent) { throw new Exception("the program did not answer; read the field before typing again"); } string after = ReadAll(h, "the program did not answer; read the field before typing again"); if (!usable || after == null) { throw new Exception("the text was sent but could not be checked; read the field before typing again"); } string expected = nb.Substring(0, a) + requested + nb.Substring(b); if (!rich) { expected = Norm(expected); } if (!String.Equals(Norm(after), expected, StringComparison.Ordinal)) { throw new Exception("the program did not take the text as written; read the field before typing again"); } }
  public static void TypeText(string s) { IntPtr fg = GetForegroundWindow(); NotDesktop(fg); uint pid = 0; uint tid = GetWindowThreadProcessId(fg, out pid); IntPtr hkl = GetKeyboardLayout(tid); bool shiftDown = false; try { Guard(fg, hkl, false); IntPtr foc = Focus(tid); if (foc != IntPtr.Zero && Cls(foc).StartsWith("RichEditD2DPT", StringComparison.OrdinalIgnoreCase)) { Insert(fg, hkl, tid, foc, s, true, false); return; } for (int i = 0; i < s.Length; i++) { Guard(fg, hkl, shiftDown); char c = s[i]; if (c == (char)13) { continue; } if (c == (char)10) { Key(13, 0); Key(13, 2); } else if (c == (char)9) { Key(9, 0); Key(9, 2); } else { bool done = false; short v = VkKeyScanEx(c, hkl); if (v != -1) { uint vk = (uint)(v & 255); uint st = (uint)((v >> 8) & 255); if ((st & 254) == 0 && (MapVirtualKeyEx(vk, 2, hkl) & 0x80000000u) == 0) { bool shift = (st & 1) != 0; bool ok = true; if ((GetKeyState(0x14) & 1) != 0) { if (vk >= 0x41 && vk <= 0x5A) { shift = !shift; } else { ok = false; } } if (ok) { ushort scan = (ushort)MapVirtualKeyEx(vk, 0, hkl); if (shift) { Key(16, 0); shiftDown = true; } Real((ushort)vk, scan, false); Real((ushort)vk, scan, true); if (shift) { Key(16, 2); shiftDown = false; } done = true; } } } if (!done) { Uni(c, false); Uni(c, true); Spin(40); } } Spin(10); } } finally { if (shiftDown) { Key(16, 2); } } }
  public static void Pause(int ms) { Thread.Sleep(ms); }
}
`;
const here = (cs) => `Add-Type -TypeDefinition ${psLiteral(cs.replace(/\s+/g, ' ').trim())}`;

const SCREEN_CHANGED = 'The screen changed since that screenshot; take a new one.';
// System.Windows.Forms is loaded once, at the front of a script that reads the live screen or the live cursor: a type name inside a statement is
// resolved when that statement runs, so every [System.Windows.Forms...] use needs this before it.
const LOAD_FORMS = 'Add-Type -AssemblyName System.Windows.Forms';
// Per-monitor DPI aware (v2) FIRST in every script that reads screen bounds or moves the cursor, else on a scaled screen (150%) Bounds and SetCursorPos
// are logical (2560x1440) while screenshots are physical (3840x2160). Falls back to SetProcessDPIAware on older Windows (inside MMIn.Aware).
// Then the primary monitor's top-left is 0,0 and a shot of it maps 1:1 to SetCursorPos.
const AWARE = '[MMIn]::Aware()';
// The live primary screen must be the size it was when the screenshot was taken (the click position was worked out from that size).
const screenCheck = (sw, sh) => [
  '$mmb = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
  `if ($mmb.Width -ne ${sw} -or $mmb.Height -ne ${sh}) { throw "${SCREEN_CHANGED}" }`,
  'if ($mmx -lt 0 -or $mmy -lt 0 -or $mmx -ge $mmb.Width -or $mmy -ge $mmb.Height) { throw "That place is outside the screen." }',
].join('; ');

// The name of the main screen as Windows prints it (\\.\DISPLAY1). It comes from the PC's own output, so only this exact shape may reach a script.
const PRIMARY_NAME = /^\\\\\.\\DISPLAY[0-9]{1,2}$/;
const PRIMARY_CHANGED = 'The main screen changed since that screenshot; take a new one.';
const validPrimaryName = (name) => typeof name === 'string' && PRIMARY_NAME.test(name);
// '' when no name is expected (a single-screen computer); else the live main screen must still be that one, checked before anything moves the cursor.
function primaryCheck(name) {
  if (name === undefined || name === null) return null;
  if (!validPrimaryName(name)) throw new WindowsError('The main screen name is not one that can be checked.');
  return `if ([System.Windows.Forms.Screen]::PrimaryScreen.DeviceName -ne '${name}') { throw "${PRIMARY_CHANGED}" }`;
}

const head = ['$ErrorActionPreference = \'Stop\'', '$ProgressPreference = \'SilentlyContinue\''];
const tail = ['Write-Output \'' + OK_LINE + '\''];
const script = (...parts) => [...head, ...parts, ...tail].join('; ');

// One read-only question to Defender, run as the system account after a block: the name of the newest detection of the last 2 minutes (for example
// "HackTool:PowerShell/..."). An older detection is not this block (another antivirus may have blocked it), so it is never named.
const THREAT_PREFIX = 'MMTHREAT ';
const THREAT_NAME = /^[A-Za-z0-9:\/._!#()-]{1,120}$/;
function threatNameLine() {
  return "$ErrorActionPreference = 'Stop'; $mmsince = (Get-Date).AddMinutes(-2); $d = Get-MpThreatDetection | Where-Object { $_.InitialDetectionTime -gt $mmsince -and ((($_.Resources -join ' ') -match 'amsi:') -or ($_.ProcessName -match 'powershell')) } | Sort-Object InitialDetectionTime -Descending | Select-Object -First 1; if ($d) { Write-Output ('MMTHREAT ' + (Get-MpThreat -ThreatID $d.ThreatID).ThreatName) }";
}
// The name after "MMTHREAT " when it looks like a detection name, else null. The shell's echo of the sent line is removed first (it holds "MMTHREAT " too).
function parseThreatName(output) {
  let s = String(output == null ? '' : output).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '');
  s = s.split(threatNameLine()).join('');
  const m = /(?:^|\n)(?:PS [^\n>]*> ?)?MMTHREAT ([^\r\n]*)/.exec(s);
  if (!m) return null;
  const name = m[1].trim();
  return THREAT_NAME.test(name) ? name : null;
}

const BUTTONS = { left: [0x0002, 0x0004], right: [0x0008, 0x0010], middle: [0x0020, 0x0040] };

// The default jitter radius in screen pixels for clicks and positioned scrolls: a small random offset around the place asked for.
const CLICK_JITTER = 8;

// The jitter radius: a whole number from 0 to 50 (the settings box allows 0 to 50). 0 gives the exact place with no randomness at all.
function jitterRadius(v) {
  if (!Number.isInteger(v) || v < 0 || v > 50) throw new WindowsError('jitter must be a whole number from 0 to 50.');
  return v;
}

// The PowerShell for one SetCursorPos: the point is first held in $mmx/$mmy (the screen check reads them), then the cursor goes there.
const moveTo = (x, y) => `$mmx = ${x}; $mmy = ${y}`;
const setCursor = '[void][MMIn]::SetCursorPos($mmx, $mmy)';

// A short approach path from the cursor's current place to the target: 1-3 intermediate points, each with a small random sideways offset, so the
// browser sees real mousemove events (a single SetCursorPos teleport produces none and reads as scripted). Returns the PowerShell statements,
// starting with the current-position read. jitter: the random offset radius (0 = no randomness, one straight jump). rnd: a function from [0,1),
// default Math.random, so a test can seed it.
function approachStatements({ px, py, jitter: j = CLICK_JITTER, rnd = Math.random } = {}) {
  const steps = 1 + Math.floor(rnd() * 3);   // 1-3 intermediate points ($mmcur is read by the caller, before these run)
  const parts = [];
  for (let k = 1; k <= steps; k++) {
    const f = k / steps;   // fraction of the way to the target at this point (1 = the target itself)
    const ox = Math.floor(rnd() * (2 * j + 1)) - j;   // a small sideways offset at each point
    const oy = Math.floor(rnd() * (2 * j + 1)) - j;
    // $mmx/$mmy are PowerShell expressions read at run time: the point is the straight line from where the cursor is now to the target,
    // plus the offset, kept inside the screen.
    parts.push(`$mmx = [int][Math]::Max(0, [Math]::Min(($mmcur.X + [int]((${px} - $mmcur.X) * ${f.toFixed(3)})) + ${ox}, 32767))`);
    parts.push(`$mmy = [int][Math]::Max(0, [Math]::Min(($mmcur.Y + [int]((${py} - $mmcur.Y) * ${f.toFixed(3)})) + ${oy}, 32767))`);
    parts.push('[void][MMIn]::SetCursorPos($mmx, $mmy)');
    if (k < steps) parts.push(`[MMIn]::Pause(${5 + Math.floor(rnd() * 11)})`);   // a short pause between points
  }
  return parts;
}

// jitter: the random offset radius in screen pixels (0 = the exact place, a plain teleport and the old fixed pauses, no randomness). rnd: a
// function from [0,1), default Math.random, so a test can seed it. With a radius the cursor walks a short random path to the place, the pauses
// vary between calls, so sites that watch for perfect, evenly spaced input do not read the click as a bot.
function clickScript({ x, y, screenWidth, screenHeight, button = 'left', double = false, jitter: radius = CLICK_JITTER, rnd = Math.random, expectedPrimary } = {}) {
  const body = clickBody({ x, y, screenWidth, screenHeight, button, double, jitter: radius, rnd });
  const pcheck = primaryCheck(expectedPrimary);
  return script(here(INPUT_CS), AWARE, LOAD_FORMS, ...(pcheck ? [pcheck] : []), ...body);
}

// The statements of one click, after the DPI call, the Forms load and the main-screen check (the script around them holds those): the walk to the place,
// the live screen-size check and the press. Shared by clickScript and batchScript.
function clickBody({ x, y, screenWidth, screenHeight, button = 'left', double = false, jitter: radius = CLICK_JITTER, rnd = Math.random } = {}) {
  int(x, 'x', 0, 32767); int(y, 'y', 0, 32767);
  int(screenWidth, 'screenWidth', 1, 32767); int(screenHeight, 'screenHeight', 1, 32767);
  if (typeof button !== 'string' || !Object.prototype.hasOwnProperty.call(BUTTONS, button)) throw new WindowsError('button must be left, right or middle.');
  if (typeof double !== 'boolean') throw new WindowsError('double must be true or false.');
  const j = jitterRadius(radius);   // checked first: a bad number throws before anything is built
  const on = j > 0;
  const off = () => (on ? Math.floor(rnd() * (2 * j + 1)) - j : 0);   // one offset in [-j, +j]
  const between = (lo, hi, fixed) => (on ? lo + Math.floor(rnd() * (hi - lo + 1)) : fixed);   // a random pause, or the old fixed one
  const pressOf = (pauseMs) => `[MMIn]::Mouse(${BUTTONS[button][0]}, 0); [MMIn]::Pause(${pauseMs}); [MMIn]::Mouse(${BUTTONS[button][1]}, 0)`;
  const px = x + off(), py = y + off();
  // The final point is always the exact target: the path is the approach, the click itself is the place asked for.
  // System.Windows.Forms is loaded before either read: the cursor position (the approach path) and the live screen size.
  const moveStatements = on
    ? ['$mmcur = [System.Windows.Forms.Cursor]::Position', ...approachStatements({ px, py, jitter: j, rnd }), moveTo(px, py)]
    : [moveTo(px, py)];
  const parts = [...moveStatements, screenCheck(screenWidth, screenHeight), setCursor, `[MMIn]::Pause(${between(30, 100, 40)})`, pressOf(between(15, 54, 30))];
  if (double) {
    // The second press lands a pixel away and after its own pause: two presses on one exact pixel look scripted.
    parts.push(`[MMIn]::Pause(${between(40, 119, 60)})`, moveTo(px + (rnd() < 0.5 ? -1 : 1), py), setCursor, pressOf(between(15, 54, 30)));
  }
  return parts;
}

// The top-level window of a UI Automation element: climb to the first element with a window handle, then its root window (GA_ROOT). $null when unknown.
const ROOT_OF = '$mmrootof = { param($e) try { $mmrw = [System.Windows.Automation.TreeWalker]::RawViewWalker; for ($mmri = 0; $mmri -le 250 -and $e -ne $null; $mmri++) { $mmrh = $e.Current.NativeWindowHandle; if ($mmrh -ne 0) { $mmrr = ([MMIn]::GetAncestor([IntPtr]$mmrh, 2)).ToInt64(); if ($mmrr -eq 0) { return $null }; return [string]$mmrr }; $e = $mmrw.GetParent($e) }; return $null } catch { return $null } }';

// Loads UI Automation and registers its client-side providers, before the first use of AutomationElement. Windows PowerShell never loads them by itself (the
// lazy load throws once and is not retried), so ordinary Win32 and Forms controls would show as Pane. The first registration call throws there and the second
// works, hence two tries. A failure carries on without them ($mmprov says which).
const UIA_LOAD = 'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes; $mmprov = $false; try { Add-Type -AssemblyName UIAutomationClientsideProviders; for ($mmpt = 0; $mmpt -lt 2 -and -not $mmprov; $mmpt++) { try { [System.Windows.Automation.ClientSettings]::RegisterClientSideProviders([UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable); $mmprov = $true } catch { $mmprov = $false } } } catch { $mmprov = $false }';

// The focus guard of the hands helper: `focus` = { id, wh, whole? } is the field it checked (the UI Automation runtime id and, when known, the top-level window).
// The statements go right before the input; they throw TYPE_FOCUS unless the keyboard focus is still that field. Any failure to tell counts as moved.
const FOCUS_ID = /^-?\d+(?:\.-?\d+)*$/, FOCUS_WH = /^-?\d{1,20}$/;
const TYPE_FOCUS = 'the keyboard focus is no longer in the field that was checked';
// Refusals of the delivery into the verified field (nothing was sent).
const TYPE_NOADDRESS = 'this field only takes key presses, which could land in another field, so the helper does not type into it; nothing was typed';
const TYPE_WHOLE = 'this field can only be filled as a whole and its text is not all selected; nothing was typed';
const TYPE_READONLY = 'this field cannot be edited; nothing was typed';
const TYPE_DIGITS = 'this field takes digits only; nothing was typed';
// [the sentence, what a batch step says to the agent, the advice alone] for every refusal after which the typing record is put back.
const refusal = (sentence, advice) => [sentence, `${sentence[0].toUpperCase()}${sentence.slice(1)}. ${advice}`, advice];
const REREAD = 'Click the field, read it with hands_elements, then type.';
const TYPE_NOTHING = [
  [TYPE_FOCUS, `The keyboard focus is no longer in the field that was checked, so nothing was typed. ${REREAD}`, REREAD],
  refusal(TYPE_NOADDRESS, 'Finish with hands_done stuck, so the calling agent can type it itself.'),
  refusal(TYPE_WHOLE, 'Select its text with hands_key ctrl+a, read it with hands_elements, then type the full value.'),
  refusal(TYPE_READONLY, 'Use a field that can be edited, or finish with hands_done stuck.'),
  refusal(TYPE_DIGITS, 'Type digits only, or finish with hands_done stuck.'),
];
// A PowerShell expression for a sentence, in two parts: an error that quotes the sent line must not read as that sentence.
const say = (sentence) => `('${sentence.slice(0, 20).replace(/'/g, "''")}' + '${sentence.slice(20).replace(/'/g, "''")}')`;
function focusGuard(focus) {
  if (focus === undefined || focus === null) return [];
  const { id, wh, whole } = focus;
  if (whole !== undefined && typeof whole !== 'boolean') throw new WindowsError('Whether the field is replaced must be true or false.');
  if (typeof id !== 'string' || id.length > 200 || !FOCUS_ID.test(id)) throw new WindowsError('The field to type into is not one that can be checked.');
  if (wh !== undefined && wh !== null && (typeof wh !== 'string' || !FOCUS_WH.test(wh))) throw new WindowsError('The window to type into is not one that can be checked.');
  const window = wh ? `; if (([string](& $mmrootof $mmc)) -cne '${wh}') { return $false }` : '';
  return [
    UIA_LOAD,
    ROOT_OF,
    // The one place the focused element is read: $true, with the element left in $mmh.e, only when it is the checked field.
    `$mmsame = { param($mmh) try { $mmc = [System.Windows.Automation.AutomationElement]::FocusedElement; $mmfi = (($mmc.GetRuntimeId()) -join '.'); if ($mmfi -cne '${id}') { return $false }${window}; $mmh.e = $mmc; return $true } catch { return $false } }`,
    '$mmfh = @{}; $mmfk = & $mmsame $mmfh; $mmfe = $mmfh.e',
    `if (-not $mmfk) { throw ${say(TYPE_FOCUS)} }`,
  ];
}

// The typing when a field was checked (after focusGuard, which leaves it in $mmfe): never global key presses. A text window gets the text by message;
// any other Edit, ComboBox or Spinner gets it as its whole value through UI Automation; everything else is refused. whole: ctrl+a was sent just before.
function boundType(whole) {
  const types = ['Edit', 'ComboBox', 'Spinner'].map((t) => `$mmct -ne [System.Windows.Automation.ControlType]::${t}`).join(' -and ');
  const byValue = [
    `$mmct = $mmfe.Current.ControlType; if ($mmvp -eq $null -or (${types})) { throw ${say(TYPE_NOADDRESS)} }`,
    // $true only when the field is empty or its ONE selection is the whole value, both read now (the selection first, so a value that grew since does not match). Ordinal: -ceq skips characters such as a soft hyphen.
    '$mmfull = { try { $mmsx = $null; $mmtp = $null; if ($mmfe.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$mmtp)) { $mmsl = @($mmtp.GetSelection()); if ($mmsl.Count -eq 1) { $mmsx = [string]($mmsl[0].GetText(-1)) } }; $mmcv = [string]$mmvp.Current.Value; if ($mmcv.Length -eq 0) { return $true }; return (($mmsx -ne $null) -and [string]::Equals($mmsx, $mmcv, [System.StringComparison]::Ordinal)) } catch { return $false } }',
    '$mmpw = [System.Diagnostics.Stopwatch]::StartNew(); $mmall = & $mmfull; while (-not $mmall -and $mmpw.ElapsedMilliseconds -lt 1000) { [MMIn]::Pause(50); $mmall = & $mmfull }',
    `if (-not $mmall) { throw ${say(TYPE_WHOLE)} }`,
    `if (-not (& $mmsame @{})) { throw ${say(TYPE_FOCUS)} }`,
    '[MMIn]::NotDesktop([MMIn]::GetForegroundWindow())',
    `if (-not (& $mmfull)) { throw ${say(TYPE_WHOLE)} }`,
    `try { $mmvp.SetValue($mmt) } catch { throw ${say(TYPE_NOANSWER)} }`,
    '$mmpw = [System.Diagnostics.Stopwatch]::StartNew()',
    'while ($true) { $mmok = $false; try { $mmok = [string]::Equals([string]$mmvp.Current.Value, $mmt, [System.StringComparison]::Ordinal) } catch { $mmok = $false }; if ($mmok -or $mmpw.ElapsedMilliseconds -ge 1500) { break }; [MMIn]::Pause(50) }',
    `if (-not $mmok) { throw ${say(TYPE_NOTAKEN)} }`,
  ];
  return [
    `if ($mmfe.Current.IsPassword) { throw ${say(TYPE_PASSWORD)} }`,
    `if (-not $mmfe.Current.IsEnabled) { throw ${say(TYPE_READONLY)} }`,
    '$mmvp = $null; [void]$mmfe.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$mmvp)',
    `if ($mmvp -ne $null -and $mmvp.Current.IsReadOnly) { throw ${say(TYPE_READONLY)} }`,
    '$mmth = 0; try { $mmtw = [System.Windows.Automation.TreeWalker]::RawViewWalker; $mmtn = $mmfe; for ($mmti = 0; $mmti -le 60 -and $mmtn -ne $null; $mmti++) { $mmth = $mmtn.Current.NativeWindowHandle; if ($mmth -ne 0) { break }; $mmtn = $mmtw.GetParent($mmtn) } } catch { $mmth = 0 }',
    // The window counts only when it IS the checked element (the same runtime id): controls inside a rich editor can share its window, and a message would go to the one that has the selection.
    "if ($mmth -ne 0) { try { $mmnw = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$mmth); if ((($mmnw.GetRuntimeId()) -join '.') -cne (($mmfe.GetRuntimeId()) -join '.')) { $mmth = 0 } } catch { $mmth = 0 } }",
    `if ($mmth -ne 0 -and [MMIn]::IsText([IntPtr]$mmth)) { [MMIn]::TypeInto($mmt, [IntPtr]$mmth, $${whole === true}) } else { ${byValue.join('; ')} }`,
  ];
}

function typeScript({ text, focus } = {}) {
  const [set, send] = typeBody(text);
  const guard = focusGuard(focus);
  return script(here(INPUT_CS), set, ...guard, ...(guard.length ? boundType(focus.whole === true) : [send]));
}
// What TypeText throws when it stops (the script then ends without MMOK, the error text is in the output). The single type tool names the reason; the batch
// reports it as the step's failure message.
const TYPE_HELD = 'a modifier key is held down', TYPE_MOVED = 'the window in front changed while typing';
// Also thrown by the helper: before anything is sent (the desktop is in front; a password field), and after the text was sent by message (no answer; not as written).
const TYPE_DESKTOP = 'the desktop is in front, not a program window', TYPE_PASSWORD = 'this is a password field';
const TYPE_NOANSWER = 'the program did not answer; read the field before typing again', TYPE_NOTAKEN = 'the program did not take the text as written; read the field before typing again';
const TYPE_UNCHECKED = 'the text was sent but could not be checked; read the field before typing again', TYPE_NOTREADY = 'the program is not answering; nothing was typed';
// The reason the typing stopped, or null. The caller removes the echo of our own line first (it holds both phrases inside the C#).
function typeStopped(output) {
  const s = String(output == null ? '' : output);
  if (s.includes(TYPE_HELD)) return TYPE_HELD;
  if (s.includes(TYPE_MOVED)) return TYPE_MOVED;
  for (const w of [TYPE_DESKTOP, TYPE_PASSWORD, TYPE_NOTREADY, TYPE_NOANSWER, TYPE_NOTAKEN, TYPE_UNCHECKED, ...TYPE_NOTHING.map(([w]) => w)]) if (s.includes(w)) return w;
  return null;
}
// The TYPE_NOTHING row the output names, or null; a sentence that means the text may have gone in wins (typeStopped looks for those first).
function nothingTyped(output) {
  const why = typeStopped(output);
  return TYPE_NOTHING.find(([sentence]) => sentence === why) || null;
}
function typeBody(text) {
  if (typeof text !== 'string' || !text) throw new WindowsError('There is no text to type.');
  if (text.length > MAX_TYPE_CHARS) throw new WindowsError(`Type at most ${MAX_TYPE_CHARS} characters at a time.`);
  return [
    `$mmt = ${psLiteral(text.replace(/\r\n?/g, '\n'))}`,
    '[MMIn]::TypeText($mmt)',
  ];
}

// Names -> [virtual-key code, extended key]. Nothing outside this list can be pressed.
const KEYS = new Map();
const addKey = (names, vk, ext = 0) => { for (const n of names) KEYS.set(n, [vk, ext]); };
addKey(['enter', 'return'], 0x0d); addKey(['esc', 'escape'], 0x1b); addKey(['tab'], 0x09); addKey(['space'], 0x20);
addKey(['backspace'], 0x08); addKey(['delete', 'del'], 0x2e, 1); addKey(['insert', 'ins'], 0x2d, 1);
addKey(['home'], 0x24, 1); addKey(['end'], 0x23, 1); addKey(['pageup', 'pgup'], 0x21, 1); addKey(['pagedown', 'pgdn'], 0x22, 1);
addKey(['left'], 0x25, 1); addKey(['up'], 0x26, 1); addKey(['right'], 0x27, 1); addKey(['down'], 0x28, 1);
for (let i = 1; i <= 12; i++) addKey([`f${i}`], 0x6f + i);
for (let i = 0; i < 26; i++) addKey([String.fromCharCode(97 + i)], 0x41 + i);
for (let i = 0; i < 10; i++) addKey([String(i)], 0x30 + i);
const MODS = new Map([['ctrl', [0x11, 0]], ['control', [0x11, 0]], ['alt', [0x12, 0]], ['shift', [0x10, 0]], ['win', [0x5b, 1]], ['windows', [0x5b, 1]]]);

// 'ctrl+shift+esc' -> [[vk, ext], ...] in the order they are pressed (modifiers first, then the key); throws on a name that is not allowed.
function parseKeys(keys) {
  if (typeof keys !== 'string' || !keys.trim() || keys.length > 60) throw new WindowsError('keys must be like "ctrl+c", "enter" or "alt+tab".');
  const parts = keys.toLowerCase().split('+').map((p) => p.trim());
  if (parts.length > 5 || parts.some((p) => !p)) throw new WindowsError('keys must be like "ctrl+c", "enter" or "alt+tab".');
  const last = parts[parts.length - 1], mods = parts.slice(0, -1);
  const out = [];
  const seen = new Set();
  for (const m of mods) {
    if (!MODS.has(m)) throw new WindowsError(`"${m.replace(/[^\x20-\x7e]/g, '?').slice(0, 20)}" is not a modifier I can press (use ctrl, alt, shift or win).`);
    const vk = MODS.get(m)[0];
    if (seen.has(vk)) throw new WindowsError('A modifier is repeated.');
    seen.add(vk); out.push(MODS.get(m));
  }
  if (KEYS.has(last)) out.push(KEYS.get(last));
  else if (MODS.has(last) && !mods.length) out.push(MODS.get(last));   // a lone "win" or "shift"
  else throw new WindowsError(`"${last.replace(/[^\x20-\x7e]/g, '?').slice(0, 20)}" is not a key I can press. Allowed: enter, esc, tab, space, backspace, delete, insert, home, end, pageup, pagedown, arrows, f1 to f12, a letter or a digit.`);
  return out;
}

function keyScript({ keys, check } = {}) {
  if (!check) return script(here(INPUT_CS), ...keyBody(keys));
  const body = keyBody(keys);
  return script(here(INPUT_CS), UIA_LOAD, ...keyCheck(check.confirmed), `if ($mmkgo) { ${body.join('; ')} }`);
}
// Enter or Space, alone or with shift or ctrl: the keys that press the control with the focus.
const isActivate = (keys) => { try { const vks = parseKeys(keys).map(([vk]) => vk), last = vks.pop(); return (last === 0x0d || last === 0x20) && vks.every((vk) => vk === 0x10 || vk === 0x11); } catch { return false; } };
// The hands helper's check before such a key: reads the control with the keyboard focus and, right after, presses the key only when that control is a text field,
// a combo box, a document or the window itself, or has no name that can be read, or is the one the server has cleared (`confirmed` = { id, name }: the same
// runtime id and exactly the same name). Otherwise nothing is pressed. Either way it prints MMKEYF <1 pressed, 0 held, 2 held: the name is longer than MAX_KEY_NAME and is cut in this line, so it cannot be checked> <type> <runtime id> <name>, where the
// name is its UTF-16 code units (so no text of the screen can look like a line of ours) and - stands for nothing. Read twice when it gives no name or only a
// container: a program may describe its controls only after it was asked once.
const KEY_PASS = "'Edit', 'ComboBox', 'Spinner', 'Document', 'Window'", MAX_KEY_NAME = 2000;
function keyCheck(confirmed) {
  let same = '$false';
  if (confirmed) {
    const { id, name } = confirmed;
    if (typeof id !== 'string' || id.length > 200 || !FOCUS_ID.test(id) || typeof name !== 'string' || !name || name.length > MAX_KEY_NAME) throw new WindowsError('The control to press is not one that can be checked.');
    same = `($mmki -ceq '${id}' -and [string]::Equals($mmkn, (-join [char[]]@(${Array.from({ length: name.length }, (_, i) => name.charCodeAt(i)).join(',')})), [System.StringComparison]::Ordinal))`;
  }
  return [
    "$mmkt = ''; $mmkn = ''; $mmki = ''",
    'for ($mmkx = 0; $mmkx -lt 2; $mmkx++) { if ($mmkx -gt 0) { [MMIn]::Pause(200) }; '
      + "$mmkt = ''; $mmkn = ''; $mmki = ''; $mmkf = $null; try { $mmkf = [System.Windows.Automation.AutomationElement]::FocusedElement } catch { $mmkf = $null }; "
      + "if ($mmkf -ne $null) { try { $mmkt = [string]$mmkf.Current.ControlType.ProgrammaticName -replace '^ControlType\\.', '' } catch { $mmkt = '' }; try { $mmkn = [string]$mmkf.Current.Name } catch { $mmkn = '' }; try { $mmki = (($mmkf.GetRuntimeId()) -join '.') } catch { $mmki = '' } }; "
      + "if (@('Edit', 'ComboBox', 'Spinner') -contains $mmkt -or ($mmkn.Trim() -and @('', 'Document', 'Window', 'Pane') -notcontains $mmkt)) { break } }",
    `$mmkgo = (@(${KEY_PASS}) -contains $mmkt) -or -not $mmkn.Trim() -or ${same}`,
    `$mmks = [int][bool]$mmkgo; if (-not $mmkgo -and $mmkn.Length -gt ${MAX_KEY_NAME}) { $mmks = 2 }; if ($mmkn.Length -gt ${MAX_KEY_NAME}) { $mmkn = $mmkn.Substring(0, ${MAX_KEY_NAME}) }`,
    "$mmkl = '-'; if ($mmkn.Length -gt 0) { $mmkl = (@($mmkn.ToCharArray() | ForEach-Object { [int]$_ }) -join ',') }; if (-not $mmkt) { $mmkt = '-' }; if (-not $mmki) { $mmki = '-' }",
    "Write-Output ('MMKEYF ' + $mmks + ' ' + $mmkt + ' ' + $mmki + ' ' + $mmkl)",
  ];
}
// -> { pressed, type, id, name, long? } (long: held because the name is too long to check) or null when the output has no such line.
function parseKeyCheck(output) {
  const m = /(?:^|\n)(?:PS [^\n>]*> ?)?MMKEYF ([012]) ([A-Za-z]{1,40}|-) (-?\d+(?:\.-?\d+)*|-) (\d{1,5}(?:,\d{1,5})*|-)\r?(?=\n|$)/.exec(String(output == null ? '' : output));
  if (!m) return null;
  const or = (v) => (v === '-' ? '' : v);
  return { pressed: m[1] === '1', type: or(m[2]), id: or(m[3]), name: m[4] === '-' ? '' : String.fromCharCode(...m[4].split(',').map(Number)), ...(m[1] === '2' ? { long: true } : {}) };
}
function keyBody(keys) {
  const seq = parseKeys(keys);
  const down = seq.map(([vk, ext]) => `[MMIn]::Key(${vk}, ${ext})`);
  const up = [...seq].reverse().map(([vk, ext]) => `[MMIn]::Key(${vk}, ${ext | 2})`);
  const cuts = seq.some(([vk]) => vk === 0x2e) || (seq.length === 2 && seq[0][0] === 0x11 && seq[1][0] === 0x58);   // delete (any modifiers) and ctrl+x remove what is selected: never on the desktop
  return [...(cuts ? ['[MMIn]::NotDesktop([MMIn]::GetForegroundWindow())'] : []), ...down, '[MMIn]::Pause(30)', ...up];
}

function scrollScript({ x, y, screenWidth, screenHeight, amount, jitter: radius = 0, rnd = Math.random, expectedPrimary } = {}) {
  const pcheck = primaryCheck(expectedPrimary);
  const body = scrollBody({ x, y, screenWidth, screenHeight, amount, jitter: radius, rnd });
  const move = x !== undefined || y !== undefined;
  // A positioned scroll reads the live screen size, so System.Windows.Forms is loaded before it (the screen check needs it).
  return script(here(INPUT_CS), AWARE, ...(move ? [LOAD_FORMS, ...(pcheck ? [pcheck] : [])] : []), ...body);
}
// The statements of one scroll, after the DPI call (and, for a positioned one, the Forms load and the main-screen check, which the script around holds).
function scrollBody({ x, y, screenWidth, screenHeight, amount, jitter: radius = 0, rnd = Math.random } = {}) {
  int(amount, 'amount', -20, 20);
  if (amount === 0) throw new WindowsError('amount must not be 0.');
  const move = x !== undefined || y !== undefined;
  if (move) { int(x, 'x', 0, 32767); int(y, 'y', 0, 32767); int(screenWidth, 'screenWidth', 1, 32767); int(screenHeight, 'screenHeight', 1, 32767); }
  const j = jitterRadius(radius);
  const on = j > 0;
  const off = () => (on ? Math.floor(rnd() * (2 * j + 1)) - j : 0);
  return [
    ...(move ? [moveTo(x + off(), y + off()), screenCheck(screenWidth, screenHeight), setCursor, `[MMIn]::Pause(${on ? 20 + Math.floor(rnd() * 60) : 40})`] : []),
    `[MMIn]::Mouse(0x0800, ${amount * 120})`,
  ];
}

// ── batch: several steps in ONE line ──
// Every step is built by the same statement builders as the single tools (clickBody, typeBody, keyBody, scrollBody), nothing from the caller reaches the line
// except through them (integers, fixed words, key codes and psLiteral). The line is: the C# helper, the DPI call, (when a step has a place) the Forms load
// and the main-screen check ONCE, then one guarded block per step. A block that fails writes "STEP n FAILED: <message>", sets $mmfail, and the blocks after
// it are skipped; the line always ends with MMOK (the script ran to its end) and, when no step failed, "STEPS DONE n". The marker text is never written
// in one piece in the line, so the shell's echo of the line cannot be read as a result.
const MAX_BATCH_STEPS = 20, MAX_STEP_WAIT_MS = 3000, MAX_BATCH_WAIT_MS = 10000;
const BATCH_FIELDS = { click: ['do', 'x', 'y', 'button', 'double'], type: ['do', 'text'], key: ['do', 'keys'], scroll: ['do', 'amount', 'x', 'y'], wait: ['do', 'ms'] };
// What a step kind needs: every kind is drive level. The batch needs the highest of its steps (look < act < drive).
const BATCH_NEED = { click: 'drive', type: 'drive', key: 'drive', scroll: 'drive', wait: 'drive' };
const NEED_RANK = { look: 0, act: 1, drive: 2 };
const batchNeed = (steps) => steps.reduce((top, s) => (NEED_RANK[BATCH_NEED[s && s.do]] > NEED_RANK[top] ? BATCH_NEED[s.do] : top), 'drive');
const stepFail = (n, msg) => new WindowsError(`Step ${n}: ${msg}`);
// Checks the shape and the limits of every step (step numbers start at 1) and returns what the batch will type and wait, in total. Throws WindowsError("Step n: ...").
function checkBatch(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new WindowsError('steps: give 1 to ' + MAX_BATCH_STEPS + ' steps.');
  if (steps.length > MAX_BATCH_STEPS) throw new WindowsError(`steps: at most ${MAX_BATCH_STEPS} steps in one batch (you gave ${steps.length}).`);
  let typed = 0, waited = 0;
  steps.forEach((s, i) => {
    const n = i + 1;
    if (!s || typeof s !== 'object' || Array.isArray(s) || typeof s.do !== 'string' || !Object.prototype.hasOwnProperty.call(BATCH_FIELDS, s.do)) throw stepFail(n, 'do must be click, type, key, scroll or wait.');
    const extra = Object.keys(s).filter((k) => !BATCH_FIELDS[s.do].includes(k));
    if (extra.length) throw stepFail(n, `a ${s.do} step has no field "${extra[0].replace(/[^\x20-\x7e]/g, '?').slice(0, 20)}".`);
    try {
      if (s.do === 'click') { int(s.x, 'x', 0, 32767); int(s.y, 'y', 0, 32767); if (s.button !== undefined && !Object.prototype.hasOwnProperty.call(BUTTONS, s.button)) throw new WindowsError('button must be left, right or middle.'); if (s.double !== undefined && typeof s.double !== 'boolean') throw new WindowsError('double must be true or false.'); }
      else if (s.do === 'type') {
        if (typeof s.text !== 'string' || !s.text) throw new WindowsError('There is no text to type.');
        if (s.text.length > MAX_TYPE_CHARS) throw new WindowsError(`Type at most ${MAX_TYPE_CHARS} characters at a time.`);
        typed += s.text.length;
        if (typed > MAX_TYPE_CHARS) throw new WindowsError(`the typed text of the whole batch is more than ${MAX_TYPE_CHARS} characters.`);
      } else if (s.do === 'key') parseKeys(s.keys);
      else if (s.do === 'scroll') {
        int(s.amount, 'amount', -20, 20);
        if (s.amount === 0) throw new WindowsError('amount must not be 0.');
        if ((s.x === undefined) !== (s.y === undefined)) throw new WindowsError('Give both x and y, or neither.');
        if (s.x !== undefined) { int(s.x, 'x', 0, 32767); int(s.y, 'y', 0, 32767); }
      } else {
        int(s.ms, 'ms', 0, MAX_STEP_WAIT_MS);
        waited += s.ms;
        if (waited > MAX_BATCH_WAIT_MS) throw new WindowsError(`the waits of the whole batch add up to more than ${MAX_BATCH_WAIT_MS} ms.`);
      }
    } catch (e) {
      if (e instanceof WindowsError) throw stepFail(n, e.message);
      throw e;
    }
  });
  return { typed, waited };
}
const MMT_START = "$mmsw = [System.Diagnostics.Stopwatch]::StartNew(); Write-Output ('MMT start ' + $mmsw.ElapsedMilliseconds)";
const MMT_READY = "Write-Output ('MMT ready ' + $mmsw.ElapsedMilliseconds)";
const MMT_DONE = "Write-Output ('MMT done ' + $mmsw.ElapsedMilliseconds)";
// steps: as checkBatch, with every x and y already in SCREEN pixels of a screen of screenWidth x screenHeight (needed when a click or a positioned scroll is there).
// expectedPrimary: Windows' name of the main screen when the picture was confirmed through the monitor list (checked before the first move and again as the first statement of every click and positioned scroll, since waits can run long).
// focus (the hands helper only): the focus guard runs inside every key and type step, right before its input.
const isSelectAll = (keys) => { try { return parseKeys(keys).map(([vk]) => vk).join() === '17,65'; } catch { return false; } };   // ctrl+a, in any spelling parseKeys takes
const selectsAll = (s) => s.do === 'key' && isSelectAll(s.keys);
function batchScript({ steps, screenWidth, screenHeight, jitter: radius = CLICK_JITTER, rnd = Math.random, expectedPrimary, focus } = {}) {
  checkBatch(steps);
  const guard = focusGuard(focus);
  const j = jitterRadius(radius);
  const placed = steps.some((s) => s.do === 'click' || (s.do === 'scroll' && s.x !== undefined));
  if (placed) { int(screenWidth, 'screenWidth', 1, 32767); int(screenHeight, 'screenHeight', 1, 32767); }
  const pcheck = placed ? primaryCheck(expectedPrimary) : null;
  const blocks = steps.map((s, i) => {
    const n = i + 1;
    let body;
    try {
      if (s.do === 'click') body = [...(pcheck ? [pcheck] : []), ...clickBody({ x: s.x, y: s.y, screenWidth, screenHeight, button: s.button === undefined ? 'left' : s.button, double: s.double === undefined ? false : s.double, jitter: j, rnd })];   // the main screen is checked again inside the step: waits before it may have let the owner swap it
      else if (s.do === 'type') { const [set, send] = typeBody(s.text); body = [set, ...guard, ...(guard.length ? boundType(focus.whole === true || steps.slice(0, i).some(selectsAll)) : [send])]; }
      else if (s.do === 'key') body = [...guard, ...keyBody(s.keys)];
      else if (s.do === 'scroll') body = [...(pcheck && s.x !== undefined ? [pcheck] : []), ...scrollBody({ x: s.x, y: s.y, screenWidth, screenHeight, amount: s.amount, jitter: s.x === undefined ? 0 : j, rnd })];
      else body = [`[MMIn]::Pause(${s.ms})`];
    } catch (e) {
      if (e instanceof WindowsError) throw stepFail(n, e.message);
      throw e;
    }
    return `if ($mmfail -eq 0) { try { ${body.join('; ')} } catch { $mmfail = ${n}; Write-Output ('STEP ' + $mmfail + ' FAILED: ' + ($_.Exception.Message -replace '\\s+', ' ')) } }`;
  });
  // MMT lines are timing only (fixed text, nothing from the steps): milliseconds since the script started, when it started, when every Add-Type was done, and when the steps ended.
  return script(
    MMT_START, here(INPUT_CS), AWARE, ...(placed ? [LOAD_FORMS] : []), MMT_READY, ...(pcheck ? [pcheck] : []),
    '$mmfail = 0', ...blocks,
    MMT_DONE,
    `if ($mmfail -eq 0) { Write-Output ('STEPS DONE ' + ${steps.length}) }`,
  );
}
// What the batch said: { done: n } (all n steps ran), { failed: n, message } (step n failed; the ones before it ran, the ones after it did not), or null when it
// said neither. Looked for as lines of their own (the shell may put its prompt in front); the caller removes the echo of our own line first.
function parseBatch(output) {
  const s = String(output == null ? '' : output).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '');
  const r = parseBatchSteps(s);
  if (!r) return null;
  const t = {};
  const re = /(?:^|\n)(?:PS [^\n>]*> ?)?MMT (start|ready|done) (\d{1,9})\r?(?=\n|$)/g;
  for (let m; (m = re.exec(s));) if (t[m[1]] === undefined) t[m[1]] = Number(m[2]);
  if (t.start !== undefined && t.ready !== undefined) t.compile = Math.max(0, t.ready - t.start);
  if (t.ready !== undefined && t.done !== undefined) t.steps = Math.max(0, t.done - t.ready);
  return Object.keys(t).length ? { ...r, timing: t } : r;
}
function parseBatchSteps(s) {
  const fail = /(?:^|\n)(?:PS [^\n>]*> ?)?STEP (\d{1,2}) FAILED: ([^\r\n]*)/.exec(s);
  if (fail) return { failed: Number(fail[1]), message: fail[2].trim().slice(0, 300) };
  const done = /(?:^|\n)(?:PS [^\n>]*> ?)?STEPS DONE (\d{1,2})\r?(?:\n|$)/.exec(s);
  return done ? { done: Number(done[1]) } : null;
}

// One line per monitor, read-only: MON|name|primary|x|y|w|h|lx|ly|lw|lh (physical bounds after DPI awareness, then logical = physical * 96 / the monitor's
// effective DPI; when GetDpiForMonitor fails the DPI counts as 96, so the logical values equal the physical ones), then MONOK. Nothing on the PC changes.
const MON_OK = 'MONOK';
function monitorsScript() {
  const mm = (e) => `[int][Math]::Round(${e} * 96 / $mmd)`;
  const loop = '$mmb = $mms.Bounds; $mmd = [MMIn]::Dpi($mmb.X + [int]($mmb.Width / 2), $mmb.Y + [int]($mmb.Height / 2)); if ($mmd -lt 96) { $mmd = 96 }; '
    + `Write-Output ('MON|' + $mms.DeviceName + '|' + [int]$mms.Primary + '|' + $mmb.X + '|' + $mmb.Y + '|' + $mmb.Width + '|' + $mmb.Height + '|' + ${mm('$mmb.X')} + '|' + ${mm('$mmb.Y')} + '|' + ${mm('$mmb.Width')} + '|' + ${mm('$mmb.Height')})`;
  return plainLine([...head, here(INPUT_CS), AWARE, LOAD_FORMS, `foreach ($mms in [System.Windows.Forms.Screen]::AllScreens) { ${loop} }`, `Write-Output '${MON_OK}'`].join('; '));
}
// -> [{ name, primary, x, y, w, h, logical: { x, y, w, h } }] in the order printed, or null without a MONOK line of its own, without a monitor, or on a malformed line.
function parseMonitors(stdout) {
  const s = String(stdout == null ? '' : stdout).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '');
  const lines = s.split(/\r?\n/).map((l) => l.replace(/^PS [^>]*> ?/, ''));
  if (!lines.includes(MON_OK)) return null;
  const out = [];
  for (const l of lines) {
    if (!l.startsWith('MON|')) continue;
    const f = l.split('|');
    if (f.length !== 11 || !f[1] || !/^[01]$/.test(f[2]) || !f.slice(3).every((v) => /^-?\d{1,6}$/.test(v))) return null;
    const n = f.slice(3).map(Number);
    if (n[2] <= 0 || n[3] <= 0 || n[6] <= 0 || n[7] <= 0) return null;
    out.push({ name: f[1], primary: f[2] === '1', x: n[0], y: n[1], w: n[2], h: n[3], logical: { x: n[4], y: n[5], w: n[6], h: n[7] } });
  }
  return out.length ? out : null;
}

// The shell the agent starts may echo a banner, our line and its prompt around the output, so MMOK is looked for as a line of its own
// (PowerShell reading stdin may put its "PS C:\...> " prompt in front of it).
const sawOk = (output) => /(?:^|\n)(?:PS [^\n>]*> ?)?MMOK\r?(?:\n|$)/.test(String(output == null ? '' : output));

module.exports = { psLiteral, plainLine, runLine, RUN_AS_SYSTEM_MARKER_PREFIX, runAsSystemMarker, psUserGuard, cmdUserGuard, NONCE_RE, blockedByAntivirus, threatNameLine, parseThreatName, clickScript, typeScript, typeStopped, TYPE_HELD, TYPE_MOVED, TYPE_DESKTOP, TYPE_PASSWORD, TYPE_NOANSWER, TYPE_NOTAKEN, TYPE_UNCHECKED, TYPE_NOTREADY, TYPE_FOCUS, TYPE_NOADDRESS, TYPE_WHOLE, TYPE_READONLY, TYPE_DIGITS, TYPE_NOTHING, nothingTyped, ROOT_OF, UIA_LOAD, isSelectAll, isActivate, parseKeyCheck, FOCUS_ID, FOCUS_WH, keyScript, scrollScript, monitorsScript, parseMonitors, parseKeys, sawOk, WindowsError, SCREEN_CHANGED, PRIMARY_CHANGED, validPrimaryName, MAX_LINE, MAX_TYPE_CHARS, OK_LINE, KEYS, CLICK_JITTER, here, INPUT_CS, AWARE, LOAD_FORMS, head, primaryCheck };
Object.assign(module.exports, { batchScript, checkBatch, parseBatch, batchNeed, BATCH_NEED, MAX_BATCH_STEPS, MAX_STEP_WAIT_MS, MAX_BATCH_WAIT_MS });   // the batch tool (see batchScript)
