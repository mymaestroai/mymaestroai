import re
p='/tmp/cl-rcspeed/modules/remote-computers/lib/windows.js'
s=open(p).read()
a=s.index("// The line for the run tool")
b=s.index("function runLine")
c=s.index("\n}\n",b)+3
new='''// The line for the run tool: the caller's command is a literal that becomes a script block and is dot-sourced (the scope iex used to give).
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
  return `%windir%\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe -noprofile -nologo -noninteractive -command "if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) { exit 3 } else { exit 0 }" || (echo ${RUN_AS_SYSTEM_MARKER_PREFIX}${nonce}& exit 0)\\r\\n`;
}

function runLine(command, { asUser = false, nonce } = {}) {
  let line = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; . ([scriptblock]::Create(${psLiteral(command)}))`;
  if (asUser) line = `${psUserGuard(nonce)}${line} }`;
  if (line.length > MAX_LINE) throw new WindowsError(`That command is too long to send (${MAX_LINE} characters on the line; characters outside plain English count about 12 each). Split it up.`, 'ETOOLONG');
  return plainLine(line);
}
'''
s=s[:a]+new+s[c:]
s=s.replace("RUN_AS_SYSTEM_MARKER, PS_USER_GUARD, CMD_USER_GUARD,","RUN_AS_SYSTEM_MARKER_PREFIX, runAsSystemMarker, psUserGuard, cmdUserGuard, NONCE_RE,")
open(p,'w').write(s)
