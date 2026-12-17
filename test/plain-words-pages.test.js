'use strict';
// Plain words on the other pages: no visible "hub" in the strings a person reads (changes, help, local models, login, modules,
// recordings, remote desktop, tiger team, users, welcome, agent settings, and the lib/ui-*.js scripts they load; the agent card
// files have their own change). Comments, ids, storage keys, token prefixes, markers that agents write and file names are not words
// a person reads, so they are removed before the check.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const PAGES = ['changes.html', 'help.html', 'local-models.html', 'login.html', 'modules.html', 'recordings.html', 'recordings.js',
  'remote-desktop.html', 'tiger-team.html', 'users.html', 'welcome.html', 'agent-settings.html'];
const UI = fs.readdirSync(path.join(root, 'lib')).filter((f) => /^ui-.*\.js$/.test(f) && !/^ui-agent-card/.test(f)).map((f) => `lib/${f}`);

// Things that contain "hub" but are not words on screen.
const ALLOWED = [
  /hub-[a-z][a-z-]*/g,            // storage keys, ids, classes, database names (hub-keep-desktop, hub-voice, hub-review-banner ...)
  /\bhub_…/g,                      // the API token prefix a token starts with
  /scripts\/hub-token\.js/g,       // a file name
  /\/icons\/hub-\d+\.png/g,        // the logo's file name (icons/hub-192.png)
  /startsWith\('\[[^'\n]*'\)/g,    // the start of those markers
  /\[[^\]\n]*the hub[^\]\n]*\]/g,  // markers the server writes into an agent's turn, matched to tell turns apart
  /\['hub',/g,                     // the sender name 'hub' in a list of non-agent senders
  /\bhub: ["'][^"'\n]*["']/g,      // RUN_MODE_LINE key
  /GitHub|Docker Hub/g,
];

function visibleText(src) {
  let t = src.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  t = t.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).map((l) => l.replace(/(^|\s)\/\/\s.*$/, '$1')).join('\n');
  for (const re of ALLOWED) t = t.replace(re, '');
  return t;
}
const hubs = (src) => visibleText(src).split('\n').filter((l) => /\bhubs?\b/i.test(l)).map((l) => l.trim().slice(0, 140));

for (const f of [...PAGES, ...UI]) {
  if (!fs.existsSync(path.join(root, f))) continue;
  test(`${f}: no visible "hub"`, () => {
    assert.deepStrictEqual(hubs(read(f)), []);
  });
}

test('pins: the main strings read "your Maestro"', () => {
  const pins = {
    'help.html': ['Check for an update.', 'Publish your Maestro to your devices', 'It reviews your Maestro and the computer', 'Your Maestro is stopped.', 'even when your Maestro is stopped.'],
    'login.html': ['Ask the administrator of your Maestro for a new invitation link.', 'Could not reach your Maestro. Check your connection and reload.'],
    'local-models.html': ['Refresh model list</button>', 'Could not reach your Maestro.', 'Model list refreshed:'],
    'users.html': ['← Back to your Maestro', 'default for your Maestro</option>', 'programs that call your Maestro without a person signed in'],
    'welcome.html': ["your Maestro's address", 'administrator of your Maestro'],
    'modules.html': ['encrypted in your Maestro.', 'are installed in your Maestro.', 'deleted from your Maestro and'],
    'agent-settings.html': ['Opening your Maestro… '],
    'lib/ui-auto-turns.js': ['`Maestro task', "'Maestro turn'"],
    'lib/ui-chat-view.js': ['Working on a Maestro task'],
    'lib/ui-review.js': ['Your Maestro has no login yet'],
    'lib/ui-version-label.js': ['`Maestro started: ', 'running Maestro)'],
    'lib/ui-call-display.js': ['not available on your Maestro.', 'Your Maestro could not start the download.', 'Your Maestro did not answer; try again.'],
  };
  for (const [f, list] of Object.entries(pins)) for (const s of list) assert.ok(read(f).includes(s), `${f}: ${s}`);
  assert.ok(!read('help.html').includes('Update from GitHub'), 'the update action has one name everywhere');
});
