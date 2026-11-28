'use strict';
// Plain words on the server side: texts a PERSON reads (error messages the page shows, banners, push texts, review
// items, setup texts) say "your Maestro", never "the hub". Each row names a file, words that must be gone from it, and
// the words that replaced them. Text written for an agent or a model, and logs, are deliberately not covered here.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const ROWS = [
  ['server.js', ['not allowed on this hub'], ['not allowed on your Maestro.']],
  ['lib/remote-desktop.js', ['not allowed on this hub'], ['not allowed on your Maestro.']],
  ['lib/readiness.js', ['The hub runs with no login', 'The hub listens on a network', 'point the hub at', 'where the hub looks for it', 'add the hub\\\'s user', 'the hub\'s relauncher', 'Nothing restarts the hub', 'so the hub starts at', 'brings the hub back'],
    ['Your Maestro runs with no login', 'Your Maestro listens on a network', 'point your Maestro at a local model', 'where your Maestro looks for it', 'Nothing restarts your Maestro', 'so your Maestro starts at login', 'brings your Maestro back on the new code']],
  ['lib/git-sync.js', ['The hub stays on', 'the hub stays on', 'The hub runs in the background', "Don't restart the hub", 'before restarting the hub'],
    ['Your Maestro stays on', 'your Maestro stays on', 'Your Maestro runs in the background', "Don't restart your Maestro yet", 'before restarting your Maestro']],
  ['lib/teams.js', ['no team templates on this hub', 'missing on this hub'], ['no team templates on your Maestro', 'missing on your Maestro']],
  ['lib/agents.js', ["kept for the hub\\'s own checks", 'the hub log says', 'while the hub runs'], ["kept for your Maestro\\'s own checks", "your Maestro's log says why", 'while your Maestro runs']],
  ['lib/modules/index.js', ['Sign in to the hub first'], ['Sign in to your Maestro first.']],
  ['lib/modules/installer.js', ['this hub runs Node'], ['your Maestro runs Node']],
  ['lib/push.js', ['wants to change hub data'], ["wants to change your Maestro's data"]],
  ['lib/service-manager.js', ['Start the hub with'], ['Start your Maestro with: mymaestro start']],
  ['lib/sdk-chat.js', ['this hub has no Anthropic API key', "add the hub\\'s user to the docker group", 'full host access on this hub', 'on the hub machine to sign', 'the hub stopped it so the turn', "'The hub gave no answer", 'so the hub closed the connection'],
    ['your Maestro has no Anthropic API key', 'the user your Maestro runs as to the docker group', 'full host access on your Maestro', 'on the computer your Maestro runs on to sign', 'your Maestro stopped it so the turn', "'Your Maestro gave no answer", 'so your Maestro closed the connection']],
  ['lib/error-help.js', ["the hub\\'s privacy setting", 'so the hub closed the connection', "The hub couldn't reach"], ["your Maestro\\'s privacy setting", 'so your Maestro closed the connection', "Your Maestro couldn't reach"]],
  ['lib/memory-health.js', ["The hub didn't start"], ["Your Maestro didn't start"]],
  ['lib/records.js', ['the hub can\\\'t open', "the hub can't follow", "the hub won\\'t follow"], ['your Maestro can\\\'t open', "your Maestro can't follow", "your Maestro won\\'t follow"]],
  ['lib/files.js', ['Hub share (your files)'], ['Maestro share (your files)']],
  ['lib/lockbox/settings.js', ["'hub default'", 'Command lockbox hub default'], ['Command lockbox default for your Maestro']],
  ['lib/settings-tool.js', ["'the hub default'", "follow the hub's command lockbox default"], ["the default for all agents, now ", "follow the command lockbox default for all agents, now "]],
  ['lib/ledger.js', ['`the hub is over its daily'], ['`your Maestro is over its daily']],
  ['lib/billing.js', ["'hub proxy'"], ["'Maestro proxy'"]],
  ['lib/welcome.js', ["Local models (the hub\\'s own proxy)"], ["Local models (your Maestro\\'s own proxy)"]],
  ['lib/component-watch.js', ["(the hub's build)"], ["(your Maestro's build)"]],
  ['lib/comms/service.js', ['on behalf of the Hub owner'], ['on behalf of the Maestro owner']],
  ['lib/wallet/hyperliquid.js', ["is the hub's own agent name", "the hub\\'s own agent key", 'this hub only trades isolated'], ["your Maestro's own agent name", "your Maestro\\'s own agent key", 'your Maestro only trades isolated']],
  ['lib/wallet/service.js', ['but the hub sent nothing'], ['but your Maestro sent nothing']],
  ['lib/wallet/keystore.js', ['The hub owner must unlock'], ['The owner must unlock it from the Wallet panel']],
  ['lib/auth.js', ["'not a hub token'", 'from the hub machine only'], ["'not a Maestro token'", 'from the computer your Maestro runs on only']],
  ['lib/backup/create.js', ["Give the hub\\'s user access", 'run the hub as a user'], ['Give the user your Maestro runs as access to Docker', 'run your Maestro as a user']],
  ['lib/voice/manifest.js', ['or empty for the hub default'], ["or empty for your Maestro's default"]],
  ['lib/settings-journal.js', ['file changed outside the hub'], ['file changed outside your Maestro']],
  ['lib/system-health/wire.js', ["label: 'hub home'"], ["label: 'Maestro home'"]],
];

for (const [file, gone, here] of ROWS) {
  test(`plain words: ${file} says "your Maestro" where a person reads it`, () => {
    const src = read(file);
    for (const g of gone) assert.ok(!src.includes(g), `${file} still has: ${g}`);
    for (const h of here) assert.ok(src.includes(h), `${file} lacks: ${h}`);
  });
}

test('plain words: no person-facing "the hub" is left in the strings of the covered files that name this app', () => {
  // Words a person reads, taken from the quoted strings of these files (comments and log lines are skipped).
  const files = ['lib/readiness.js', 'lib/git-sync.js', 'lib/error-help.js', 'lib/push.js', 'lib/welcome.js', 'lib/service-manager.js'];
  const allowed = [
    /'hub'|"hub"/,                       // a setting value (Tools: hub), not a word a person reads as the app name
    /tools = hub|set to hub|: hub\b/,    // setting names in readiness fix texts
    /\bhub-/,                            // file and module names
  ];
  for (const f of files) {
    const lines = read(f).split('\n');
    lines.forEach((line, i) => {
      const t = line.trim();
      if (/^(\/\/|\*|\/\*)/.test(t) || /console\.(log|warn|error)/.test(t)) return;
      const code = t.replace(/\s\/\/.*$/, '');
      if (!/\b[Tt]he hub\b|\bthis hub\b|\bthe hub's\b|\bHub\b/.test(code)) return;
      if (allowed.some((re) => re.test(code))) return;
      assert.fail(`${f}:${i + 1} still names the app "hub": ${t.slice(0, 160)}`);
    });
  }
});
