'use strict';
// A script's own variable or property named like a mail or network program is no program;
// in a text, a call or a script that can start programs it still counts. Commands are only classified, never run.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('policy-names-iso-');
const tp = require(path.join(ISO.lib, 'tool-policy'));
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const WS = path.join(ISO.inst, 'workspaces', 'worker');
const classify = (c, byAction) => tp.classifyCommand(c, { cwd: WS, roots: [WS], agentName: 'worker', byAction });
const both = (c, fn) => { fn(classify(c, false), c, false); fn(classify(c, true), c, true); };

const say = (c, b, x) => `command=${JSON.stringify(c)} mode=${b} result=${JSON.stringify(x)}`;

test('own variables and properties are judged as if they had another name', () => {
  const WANT = 'read';
  const cmds = [
    "node -e 'const nc=1'",
    'node -e \'const nc = new Set([1]); console.log(nc.has(1))\'',
    'node -e \'let mail=[]; mail.push(1); for (const m of mail) console.log(m)\'',
    'node -e \'const u={mail:1}; console.log(u.mail)\'',
    'node -e \'const f=(a, nc)=>nc+1; console.log(f(1))\'',
    'node -e \'for (const nc of [1]) console.log(nc)\'',
    'node -e \'function f(a, nc) { return nc[0]; } f(1,[2])\'',
    'node -e "const nc=1; console.log(nc)"',
    "node -p 'const nc=(x)=>x; nc(3)'",
    'node -e \'const nc=1; console.log("it is", nc) // a note\'',
    'python3 -c \'nc = 1; print(nc)\'',
    'python3 -c \'for nc in [1]: print(nc)\'',
    'python3 -c \'f = lambda a, mail: mail\'',
    'python3 -c \'print(x.mail)\'',
    'python3 -c \'import json\nnc=json.loads("{}");print(nc)\'',
    'python3 -c \'import json\nmail = 2\nprint(mail)\'',
    'python3 -c \'from os import (\n  path)\nmail = 2\'',
    'node -e \'console.log(d.mail.length, o.mail, d.mail[0])\'',
    'timeout 20 node -e \'const nc=1\' 2>&1 | head -3',
  ];
  for (const c of cmds) {
    both(c, (x, c, b) => assert.strictEqual(x.cls, WANT, say(c, b, x)));
  }
});

test('the word in a text, a list, a call or without a declaration still counts', () => {
  const WANT = 'send';
  const cmds = [
    'node -e \'const nc="nc"; exec(nc+" host")\'',
    'node -e \'exec("nc host 443")\'',
    'node -e \'const nc=1; run(["nc","-l"])\'',
    'node -e \'const nc=1; run(`nc h 1`)\'',
    'node -e \'const mail=1; run(`${mail} -s x`)\'',
    'node -e \'const mail=1; run("mail -s x a")\'',
    'node -e \'const nc=1; // nc h 1\'',
    'node -e \'console.log(nc)\'',
    'node -e \'if (nc) { go(nc) }\'',
    'node -e \'lib.mail("a")\'',
    'node -e \'const nc=1; const r=/"/; run("nc h")\'',
    'node -e \'const nc=1; require("child_process").execSync(q)\'',
    "node -e 'const nc=1' ; nc h 1",
    "node -e 'const nc=1' nc",
    'python3 -c \'import os; os.system("mail -s x a")\'',
    'python3 -c \'from sh import nc; nc("-l")\'',
    'python3 -c \'nc = 1; import subprocess\'',
    'python3 -c \'nc = 1; __builtins__.exec(q)\'',
    'python3 -c \'for x in nc if a in b: pass\'',
    'python3 -c \'import django.core.mail; print(django.core.mail.__name__)\'',
    'python3 -c \'from django.core.mail import send_mail; send_mail("a", "b", "c@example.com", ["d@example.com"])\'',
    'python3 -c \'import django.core.mail as m; m.send_mail("a")\'',
    'python3 -c \'from django.core import (cache, mail)\'',
    'python3 -c \'app.mail.send(msg)\'',
    'node -e \'client.mail.send({to: 1})\'',
    'node -e \'void client.mail?.send\'',
    'node -e \'client.mail?.send?.({})\'',
    'node -e \'client.mail.messages.create({})\'',
    'node -e \'client.mail.messages?.["create"]({})\'',
    'node -e \'client.mail[k[0]].create({})\'',
    'node -e \'client.mail\n  .messages\n  .create({})\'',
    'python3 -c \'client.mail.messages.create(a=1)\'',
    'python3 -c \'from django.core import (\n  cache,\n  mail)\'',
    "bash -c 'nc=1; echo $nc'",
    "bash -c 'nc h 1'",
    "perl -e 'my $nc=1; system qw(nc h 1)'",
  ];
  for (const c of cmds) {
    both(c, (x, c, b) => assert.strictEqual(x.cls, WANT, say(c, b, x)));
  }
});

test('the rest of such a script is judged as before', () => {
  both("node -e 'const nc=1; process.kill(nc)'", (x, c, b) => assert.strictEqual(x.cls, 'destroy', say(c, b, x)));
  const withNc = "node -e 'const nc=1; fs.readFileSync(\"/home/sam/.ssh/id_ed25519\")'";
  const withZq = "node -e 'const zq=1; fs.readFileSync(\"/home/sam/.ssh/id_ed25519\")'";
  both(withNc, (x, c, b) => {
    both(withZq, (z, c2, b2) => {
      assert.strictEqual(x.cls, z.cls, `${say(c, b, x)} expected same class as ${say(c2, b2, z)}`);
      assert.notStrictEqual(x.cls, 'read', say(c, b, x));
    });
  });
});

test('a very long script keeps the word rule and is judged quickly', () => {
  const script = (n) => `node -e '${'o.mail.a.b.c;'.repeat(n)}'`;
  both(script(10), (x, c, b) => assert.strictEqual(x.cls, 'read', say(c, b, x)));
  const t0 = Date.now();
  both(script(20000), (x) => assert.strictEqual(x.cls, 'send'));   // 260,000 characters
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);   // reading it name by name took about 4 s
});
