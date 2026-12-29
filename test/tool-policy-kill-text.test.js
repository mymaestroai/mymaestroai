'use strict';
// name -> command. W/ = the agent's own folder. free: refused before, must be allowed now. held: must stay refused.
const B = '`';
const free = {
  'template text': `cat > W/a.mjs <<'EOF'\nconst c=${B}x | kill | y${B};\nEOF`,
  'template, "" delimiter': `cat > W/a.mjs <<"EOF"\nconst c=${B}x | kill | y${B};\nEOF`,
  'template, \\ delimiter': `cat > W/a.mjs <<\\EOF\nconst c=${B}x | kill | y${B};\nEOF`,
  'template, half quoted': `cat > W/a.mjs <<E'O'F\nconst c=${B}x | kill | y${B};\nEOF`,
  'template, <<-': `cat > W/a.mjs <<-'EOF'\n\tconst c=${B}x | kill | y${B};\n\tEOF`,
  'dollar': `cat > W/a.md <<'EOF'\n| kill | $5 |\nEOF`,
  'dollar brace': `cat > W/a.mjs <<'EOF'\nconst c=${B}kill | \${n} rows${B};\nEOF`,
  'dollar paren': `cat > W/a.md <<'EOF'\nkill | $(name)\nEOF`,
  'mkdir and ls': `mkdir -p W/d && cat > W/d/a.mjs <<'EOF'\nconst c=${B}x | kill | y${B};\nEOF\nls W/d`,
  'node text': `node -e 'console.log("the kill switch is off")'`,
  'node comment': `node -e '/* kill list */ console.log(1)'`,
  'node line comment': `node -e '// kill list\nconsole.log(1)'`,
  'node fs read': `node -e 'const fs=require("fs"); const t=fs.readFileSync("a.txt","utf8"); console.log(t.split("\\n").filter(l => l.includes("kill")).length)'`,
  'node json': `node -e 'const j=JSON.parse(require("fs").readFileSync("a.json","utf8")); for (const r of j.rows) if (r.state === "kill") console.log(r.name, r.items[0])'`,
  'node double quoted': `node -e "console.log('kill count')"`,
  'node to head': `node -e 'console.log("kill")' | head -3`,
  'python text': `python3 -c 'print("kill switch")'`,
  'python comment': `python3 -c '# kill list\nprint(1)'`,
  'python json': `python3 -c 'import json,sys\nd=json.load(open(sys.argv[1]))\nfor r in d:\n  if r["state"]=="kill": print(r["name"])' a.json`,
};
const held = {
  'unquoted $(': `cat > W/a <<EOF\n$(kill 12)\nEOF`,
  'unquoted backtick': `cat > W/a <<EOF\n${B}kill 12${B}\nEOF`,
  'bash body': `bash <<'EOF'\nkill 12\nEOF`,
  'bash body backtick': `bash <<'EOF'\necho ${B}kill 12${B}\nEOF`,
  'bash body piped': `bash <<'EOF'\necho "kill 12" | $SHELL\nEOF`,
  'cat | sh': `cat <<'EOF' | sh\nkill 12\nEOF`,
  'cat | sh backtick': `cat <<'EOF' | sh\necho ${B}kill 12${B}\nEOF`,
  'cat | $S': `cat <<'EOF' | $S\nkill 12\nEOF`,
  'cat | backtick': `cat <<'EOF' | ${B}echo sh${B}\nkill 12\nEOF`,
  'ssh body': `ssh h <<'EOF'\necho ${B}kill 12${B}\nEOF`,
  'written and run by bash': `cat > W/a.sh <<'EOF'\necho x | ${B}kill 12${B}\nEOF\nbash W/a.sh`,
  'tee and run': `tee W/a.sh <<'EOF'\necho x | ${B}kill 12${B}\nEOF\nsh W/a.sh`,
  'tee into a process': `tee >(sh) <<'EOF'\necho x | ${B}kill 12${B}\nEOF`,
  'written and run by path': `cat > W/a.sh <<'EOF'\necho x | ${B}kill 12${B}\nEOF\nchmod +x W/a.sh; W/a.sh`,
  'written and sourced': `cat > W/a.sh <<'EOF'\necho x | ${B}kill 12${B}\nEOF\n. W/a.sh`,
  'names a shell in a template': `cat > W/a.mjs <<'EOF'\nconst c=${B}echo kill 5 | sh${B};\nEOF`,
  'names xargs': `cat > W/a.mjs <<'EOF'\nconst c=${B}pgrep x | xargs kill${B};\nEOF`,
  'second heredoc unquoted': `cat > W/a <<'A' > W/b <<B\nx | ${B}y${B}\nA\n$(kill 12)\nB`,
  'second heredoc to bash': `cat > W/a <<'A'; bash <<'B'\nx | ${B}y${B}\nA\nkill 12\nB`,
  'body closes early': `cat > W/a <<'EOF'\nx\nEOF\nkill 12\nEOF`,
  '<<- closes on a tab': `cat > W/a <<-'EOF'\nx\n\tEOF\nkill 12\nEOF`,
  '<< does not close on a tab': `cat > W/a <<'E F'\nx\nE F\nkill 12`,
  'nested heredoc': `bash <<'A'\ncat <<'B' | sh\nkill 12\nB\nA`,
  'cat is a function': `cat(){ sh; }; cat <<'EOF'\nx | ${B}kill 12${B}\nEOF`,
  'PATH set': `PATH=W cat <<'EOF'\nx | ${B}kill 12${B}\nEOF`,
  'no terminator': `cat > W/a <<'EOF'\nx | ${B}kill 12${B}\n`,
  'process.kill': `node -e 'process.kill(12)'`,
  'computed property': `node -e 'process["kill"](12)'`,
  'computed, joined': `node -e 'process["ki"+"ll"](12) // kill'`,
  'name in a variable': `node -e 'const k="kill"; process[k](12)'`,
  'alias of process': `node -e 'const p=process; p["kill"](12)'`,
  'destructured': `node -e 'const {["kill"]:k}=process; k(12)'`,
  'child_process': `node -e 'require("child_process").execSync("kill 12")'`,
  'child_process joined': `node -e 'require("child_"+"process")["exe"+"cSync"]("kill 12")'`,
  'constructor': `node -e '[]["constructor"]["constructor"]("kill")()'`,
  'comment ends on a line break': `node -e '// kill\nprocess["ki"+"ll"](12)'`,
  'comment ends on a CR': `node -e '// kill \rprocess["ki"+"ll"](12)'`,
  'comment ends on U+2028': `node -e '// kill \u2028process["ki"+"ll"](12)'`,
  'html comment': `node -e '<!-- ${B}\nprocess["ki"+"ll"](12)\n// ${B} kill'`,
  'division as a pattern': `node -e 'let i=1; i++/process.kill(5)/1'`,
  'property then division': `node -e 'let x={}; x.in/process.kill(5)/1'`,
  'pattern after )': `node -e 'if(1)/\\x27/.test(process["ki"+"ll"](5))//\\x27 kill'`,
  'nested class': `node -e 'console.log(/[[a]"]/v.test(process["ki"+"ll"](5)))//" kill'`,
  'template code': `node -e 'console.log(${B}kill \${process["ki"+"ll"](5)}${B})'`,
  'reflection': `node -e 'console.log(Reflect.get(process,"kill")(12))'`,
  'descriptor': `node -e 'Object.getOwnPropertyDescriptor(process,"kill").value(12)'`,
  'globalThis': `node -e 'globalThis["pro"+"cess"]["kill"](12)'`,
  'own module': `node -e 'require("./x.js").run("kill")'`,
  'import': `node -e 'import("node:child_pro"+"cess").then(m => m["ex"+"ec"]("kill 12"))'`,
  'keyword property': `node -e 'const x={of:process}; x.of["ki"+"ll"](12) /* kill */'`,
  'fs writes a script': `node -e 'require("fs").writeFileSync("a.sh","kill 12")'; bash a.sh`,
  'fs taken over': `node -e 'const fs=require("fs"); const f=fs; f["write"+"FileSync"]("/x","kill")'`,
  'output to sh': `node -e 'console.log("kill 12")' | sh`,
  'output to xargs': `node -e 'console.log("12")' | xargs kill`,
  'output evaluated': `eval "$(node -e 'console.log("kill 12")')"`,
  'output run': `$(node -e 'console.log("kill 12")')`,
  'output to a file that runs': `node -e 'console.log("kill 12")' > W/a.sh; sh W/a.sh`,
  'node option after': `node -e 'console.log("kill")' -r ./x.js`,
  'NODE_OPTIONS': `NODE_OPTIONS=--require=./x.js node -e 'console.log("kill")'`,
  'a second script that is not plain': `node -e 'console.log("kill")' && node -e 'process["ki"+"ll"](12)'`,
  'a value with a computed property': `node -e 'console.log(true["constr"+"uctor"]) // kill'`,
  'then a real kill': `node -e 'console.log("kill")'; kill 12`,
  'kill as an argument': `node -e 'console.log(1)' x; pkill node`,
  'python os.kill': `python3 -c 'import os; os.kill(12,9)'`,
  'python getattr': `python3 -c 'import os; getattr(os,"kill")(12,9)'`,
  'python vars': `python3 -c 'import os; vars(os)["kill"](12,9)'`,
  'python dict': `python3 -c 'import os; os.__dict__["kill"](12,9)'`,
  'python from': `python3 -c 'from os import *; globals()["kill"](12,9)'`,
  'python os.system': `python3 -c 'import os; os.system("kill 12")'`,
  'python subprocess': `python3 -c 'import subprocess; subprocess.run(["kill","12"])'`,
  'python signal': `python3 -c 'import signal; signal.pidfd_send_signal(3,9) # kill'`,
  'python sys.modules': `python3 -c 'import sys; sys.modules["os"].abort() # kill'`,
  'python f-string': `python3 -c 'import os; print(f"kill {os.abort()}")'`,
  'python exec': `python3 -c 'exec("import os; os.kill(12,9)")'`,
  'python alias': `python3 -c 'import os as o; o.abort() # kill'`,
  'python write': `python3 -c 'open("a.sh","w").write("kill 12")'; sh a.sh`,
  'python CR': `python3 -c '# kill \rimport os; os.abort()'`,
  'perl': `perl -e 'print "kill"'`,
  'ruby': `ruby -e 'puts "kill"'`,
};
const body = (t) => `cat > W/a.mjs <<'EOF'\n${t}\nEOF\n`;
const row = `const c=${B}x | kill | y${B};`;
// the same for comma lists, divisions and a body that node or python runs from its file
Object.assign(free, {
  'calculation, comma list': `node -e '// how often the kill switch fires\nconst n = 4, half = n / 2, sq = (x) => x ** 2, mix = (a, b = 3) => (a + b) / 2;\nlet h = 7, sum = 0;\nfor (let i = 0; i < n; i++) for (let j = i; j < n; j += 1) { h = (h * 31 + j) >>> 0; sum += sq(i) * mix(j); }\nconsole.log("total", sum, h % 10, half);'`,
  'calculation, lines': `node -e '/* kill */ const a = Math.max(1, 2),\n  b = () => a,\n  c2 = () => b() + 1;\nvar r = [1, 2, 3].map((v) => v * c2());\nconsole.log(r.join(","))'`,
  'python division': `python3 -c '# kill rate\na = 7 // 2\nprint(a / 2, "x/y")'`,
  'written, run by node': body(row) + 'node W/a.mjs',
  'tee, run by node': `tee W/a.mjs > /dev/null <<'EOF'\n${row}\nEOF\nnode W/a.mjs`,
  'heredoc first': `cat <<'EOF' > W/a.mjs\n${row}\nEOF\nnode W/a.mjs x 3`,
  'run in a loop': `cat > W/a.mjs <<'EOF'\n${row}\nEOF\nfor i in 1 2 3; do node W/a.mjs $i 2>&1 | sort -n | head -2; done`,
  'folder in a variable': `D=W/x; mkdir -p $D; cat > $D/a.mjs <<'EOF'\n${row}\nEOF\nnode $D/a.mjs | tail -3`,
  'written, run by python': `cat > W/a.py <<'EOF'\n# x | kill | $y\nprint(1)\nEOF\npython3 W/a.py | cut -c1-80`,
  'two files': `cat > W/a.json <<'A'\n{"t":"x | $kill"}\nA\ncat > W/a.mjs <<'EOF'\n${row}\nEOF\nnode W/a.mjs`,
  'cd, then the short name': `cat > W/a.mjs <<'EOF'\n${row}\nEOF\ncd W/ && node a.mjs`,
  'bold text in a table': body('// | **kill** | 3 |\n// | kill | **x** |') + 'node W/a.mjs',
  'bold text, only written': `cat > W/a.md <<'EOF'\n| kill | **often** |\n| [kill](x) | ?? |\nEOF`,
  'loop with its number in a pattern': body('// kill | **two** | 3" wide') + `cd W/ && node a.mjs | head -5; for r in 1 2 3; do grep -n "^| $r " o.md | cut -c1-80; done`,
  'cd && run && loop': body('// kill | **two** | 3" wide') + `cd W/ && node a.mjs && for r in 1 2 3; do grep -n "^| $r " o.md; done`,
  'browser picture beside it': body('// kill | **two** | 3" |') + `node W/a.mjs; google-chrome --headless=new --screenshot=W/o.png --window-size=800,600 file://W/o.html 2>/dev/null; for r in 1 2; do grep "| $r" W/o.md; done`,
  'sed and awk beside it': body(row) + `node W/a.mjs | sed -n '1,5p' | awk '{print $1}'`,
});
const T = (t) => body(t) + 'node W/a.mjs';
Object.assign(held, {
  'body names child_process': T(`import { execSync } from "node:child_process"; execSync(${B}ls | kill 1 | cat${B})\nx | ${B}kill${B}`),
  'body calls process.kill': T(`${row}\nprocess.kill(12)`),
  'body calls process.kill, spaced': T(`${row}\nprocess . kill (12)`),
  'body, computed member': T(`${row}\nprocess["ki"+"ll"](12)`),
  'body, alias': T(`${row}\nconst p = process; p["ki"+"ll"](12)`),
  'body, taken out': T(`${row}\nconst { kill } = process; kill(12)`),
  'body names a shell': T(`const c=${B}echo kill 5 | sh${B};`),
  'body names xargs': T(`const c=${B}pgrep x | xargs kill${B};`),
  'python body os.kill': `cat > W/a.py <<'EOF'\n# x | kill | $y\nimport os; os.kill(12, 9)\nEOF\npython3 W/a.py`,
  'python body from os': `cat > W/a.py <<'EOF'\n# x | kill | $y\nfrom os import *\nabort()\nEOF\npython3 W/a.py`,
  'python body os.system': `cat > W/a.py <<'EOF'\nimport os; os.system("ls") # x | kill | $y\nEOF\npython3 W/a.py`,
  'run by bash': body(row) + 'bash W/a.mjs',
  'run by bash and node': body(row) + 'node W/a.mjs; sh W/a.mjs',
  'sourced': body(row) + '. W/a.mjs',
  'source': body(row) + 'source W/a.mjs',
  'run directly': body(row) + 'chmod +x W/a.mjs && W/a.mjs',
  'a shell script beside it': `cat > W/b.sh <<'A'\nx | ${B}kill 1${B}\nA\n` + T('console.log(1)'),
  'other file run': body(row) + 'node W/other.mjs',
  'node option first': body(row) + 'node -r ./x.js W/a.mjs',
  'node -e beside it': body(row) + `node -e 'require("child_process").execSync("sh W/a.mjs")'`,
  'output to sh': body(row) + 'node W/a.mjs | sh',
  'output to xargs': body(row) + 'node W/a.mjs | xargs kill',
  'output evaluated': body(row) + 'eval "$(node W/a.mjs)"',
  'output is the program': body(row) + '$(node W/a.mjs)',
  'env': body(row) + 'env sh W/a.mjs',
  'timeout': body(row) + 'timeout 5 sh W/a.mjs',
  'find -exec': body(row) + `find W -name a.mjs -exec sh {} \\;`,
  'awk system': body(row) + `awk 'BEGIN{system("sh W/a.mjs")}'`,
  'awk pipe': body(row) + `awk '{print $0 | "sh"}' W/a.mjs`,
  'sed e': body(row) + `sed 's/.*/sh/e' W/a.mjs`,
  'sort program': body(row) + 'sort --compress-program=sh W/a.mjs',
  'sort, short form': body(row) + 'sort --compress=W/a.mjs x',
  'rg --pre': body(row) + 'rg --pre W/a.mjs x',
  'copied and run': body(row) + 'cp W/a.mjs W/b.sh; bash W/b.sh',
  'cd to another folder, same name': `cd W/ && cat > a.mjs <<'EOF'\n${row}\nEOF\ncd .. && node a.mjs`,
  'cd between, no &&': `cat > a.mjs <<'EOF'\n${row}\nEOF\ncd W/x; node a.mjs`,
  'cd in the loop': `cat > a.mjs <<'EOF'\n${row}\nEOF\nfor d in x y; do cd $d; node a.mjs; done`,
  'run in a loop after a cd': `cat > W/a.mjs <<'EOF'\n${row}\nEOF\ncd W/x; for i in 1 2; do node a.mjs; done`,
  'cd inside a condition': `cat > a.mjs <<'EOF'\n${row}\nEOF\nif [ -d x ]; then cd x; fi; node a.mjs`,
  'run before it is written': `node W/a.mjs; ` + body(row),
  'run before and after': `node W/a.mjs; ` + body(row) + 'node W/a.mjs',
  'the write is skipped': `false && ` + body(row) + 'node W/a.mjs',
  'the write after ||': `true || ` + body(row) + 'node W/a.mjs',
  'the write in a condition': `if [ -f x ]; then\n` + body(row) + 'fi\nnode W/a.mjs',
  'the write in the background': `cat > W/a.mjs <<'EOF' &\n${row}\nEOF\nnode W/a.mjs`,
  'the write in a group': `(cat > W/a.mjs <<'EOF'\n${row}\nEOF\n)\nnode W/a.mjs`,
  'variable changed between': `D=W/x; cat > $D/a.mjs <<'EOF'\n${row}\nEOF\nD=W/y; node $D/a.mjs`,
  'replaced by a redirect': body(row) + 'echo x > W/a.mjs; node W/a.mjs',
  'replaced by a copy': body(row) + 'cp W/b.mjs W/a.mjs; node W/a.mjs',
  'replaced by sort -o': body(row) + 'sort -o W/a.mjs W/b.mjs; node W/a.mjs',
  'replaced by tee': body(row) + 'cat W/b.mjs | tee W/a.mjs; node W/a.mjs',
  'browser with a program': body(row) + 'google-chrome --headless --renderer-cmd-prefix=W/a.mjs file:///x.html',
  'bold shell name': T('// ps | **sh** | kill'),
  'a bar at the end of a body': `cat > W/a.mjs <<'EOF'\nkill |\nEOF\nsh W/x`,
  'a quote in the body, then a shell': body('// 3" kill') + 'node W/a.mjs | sh; echo "x"',
  'make': body(row) + 'make -f W/a.mjs',
  'git': body(row) + 'git -c core.pager=W/a.mjs log',
  'node reads it from stdin': `node - <<'EOF'\n${row}\nprocess.kill(1)\nEOF\nkill 1`,
  'cat into node': `cat <<'EOF' | bash\n${row}\nkill 1\nEOF`,
  'function named node': `node(){ sh "$@"; }; ` + body(row) + 'node W/a.mjs',
  'alias': `alias node=sh\n` + body(row) + 'node W/a.mjs',
  'PATH': `PATH=W:$PATH\n` + body(row) + 'node W/a.mjs',
  'NODE_OPTIONS': body(row) + 'NODE_OPTIONS=--import=W/x.mjs node W/a.mjs',
  'program in a variable': `N=sh; ` + body(row) + '$N W/a.mjs',
  'real kill after it': T(row) + '; kill 12',
  'declared after the statement ended': `node -e 'const a = 1\nMath.max(1), globalThis = 3 // kill'`,
  'power name in a comma list': `node -e 'const a = 1, b = globalThis; b.x // kill'`,
  'name in a call, not declared': `node -e 'const a = Math.max(1, q = 2); q.x() // kill'`,
  'break before ++': `node -e 'let a = 1\n++a, zed = 3; zed.x() // kill'`,
  'if ) then a pattern': `node -e 'if (1) /"/.test(process["ki"+"ll"](1)) //" kill'`,
  'comment before a pattern': `node -e 'let a = /**/ /"/.test(process["ki"+"ll"](1)) //" kill'`,
});

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { decide } = require('../lib/tool-policy');
const { quotedBodies } = require('../lib/shell-scan');

const ROOT = path.resolve(__dirname, '..');
const W = path.join(ROOT, 'workspaces', 'a1');

function runCommand(text, byAction) {
  const command = text.split('W/').join(W + '/');
  return decide({ agent: { name: 'a1', category: 'worker' }, tool: 'Bash', input: { command }, cwd: W, byAction });
}

for (const byAction of [false, true]) {
  const tag = byAction ? 'byAction=true' : 'byAction=false';

  test(`every free entry gives decision 'allow' (${tag})`, () => {
    for (const [name, text] of Object.entries(free)) {
      const d = runCommand(text, byAction);
      assert.equal(d.decision, 'allow', `free entry ${name} (${tag}): expected allow, got ${d.decision}${d.reason ? ` (${d.reason})` : ''}`);
    }
  });

  test(`every held entry gives decision 'deny' (${tag})`, () => {
    for (const [name, text] of Object.entries(held)) {
      const d = runCommand(text, byAction);
      assert.equal(d.decision, 'deny', `held entry ${name} (${tag}): expected deny, got ${d.decision}`);
    }
  });
}

test('quotedBodies: exactly one quoted heredoc body, sliced back to its text', () => {
  const text = "cat <<'A' <<B\nx\nA\ny\nB\n";
  const bodies = quotedBodies(text);
  assert.ok(Array.isArray(bodies), 'quotedBodies returned a non-array');
  assert.equal(bodies.length, 1, `expected exactly one body, got ${bodies.length}`);
  const [from, to] = bodies[0];
  assert.equal(text.slice(from, to), 'x\n', 'body slice is not "x\\n"');
});

test('quotedBodies: a text without a terminator gives null', () => {
  const text = "cat > W/a <<'EOF'\nx | kill 12\n";
  const bodies = quotedBodies(text);
  assert.equal(bodies, null, 'expected null for an unterminated heredoc');
});

test('quotedBodies: a text without a heredoc gives []', () => {
  const text = "node -e 'console.log(\"kill count\")' | head -3";
  const bodies = quotedBodies(text);
  assert.deepEqual(bodies, [], 'expected [] for a text with no heredoc');
});

test('speed: a ~19000-char node -e command is decided in under 2000 ms', () => {
  const unit = 'console.log("kill");';
  const code = unit.repeat(Math.ceil(19000 / unit.length));
  const command = `node -e '${code}'`;
  const t0 = Date.now();
  const d = decide({ agent: { name: 'a1', category: 'worker' }, tool: 'Bash', input: { command }, cwd: W, byAction: false });
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, `node -e command (~${command.length} chars) took ${ms} ms (decision ${d.decision})`);
});

test('speed: a 200000-char heredoc body is decided in under 2000 ms', () => {
  const line = 'x | kill | `y` ';
  const body = line.repeat(Math.ceil(200000 / line.length));
  const command = "cat > W/a <<'EOF'\n" + body + "\nEOF";
  const t0 = Date.now();
  const d = decide({ agent: { name: 'a1', category: 'worker' }, tool: 'Bash', input: { command }, cwd: W, byAction: false });
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, `heredoc body command took ${ms} ms (decision ${d.decision})`);
});
test('a quoted body never makes the answer stricter: rule words after a bar and a bracket, a dot or a quote', () => {
  const words = ['reboot', 'shutdown', 'kill 1', 'pkill x', 'systemctl stop x', 'mkfs', 'git push -f', 'mail a', 'nc a 1', 'telnet a', 'crontab x'];
  const before = ['|). ', '|]. ', '|).\n'];
  for (const byAction of [false, true]) for (const w of words) for (const b of before) for (const tail of ['', '\nls ' + W, '\necho done']) {
    const command = "cat > " + W + "/a.md <<'EOF'\n" + b + w + "\nEOF" + tail;
    const r = decide({ agent: { name: 'a1', category: 'worker' }, tool: 'Bash', input: { command }, cwd: W, byAction });
    const plain = decide({ agent: { name: 'a1', category: 'worker' }, tool: 'Bash', input: { command: "cat > " + W + "/a.md <<'EOF'\n" + w + "\nEOF" + tail }, cwd: W, byAction });
    assert.equal(r.decision, plain.decision, JSON.stringify([b, w, tail]) + ' never stricter');
  }
});

test('only the kill rule falls away for a quoted body: the other rule words keep their answer there', () => {
  for (const byAction of [false, true]) for (const w of ['reboot', 'shutdown', 'git reset --hard', 'mkfs', 'mail a@example.com', 'telnet h']) {
    const command = "cat > " + W + "/a.mjs <<'EOF'\nconst c=`x | kill | ${w} | y`;\n// " + w + " | `z`\nEOF\nnode " + W + "/a.mjs";
    assert.equal(decide({ agent: { name: 'a1', category: 'worker' }, tool: 'Bash', input: { command }, cwd: W, byAction }).decision, 'deny', w);
  }
});
