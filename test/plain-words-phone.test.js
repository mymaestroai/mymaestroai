'use strict';
// Plain words on the phone: no visible "hub" in mobile.js, mobile.html or index.html (the owner's rule: "your Maestro").
// Comments, ids, class names, storage keys, API paths, identifiers and the markers that match text written for agents
// (not shown as such) are left out of the check.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// Drop block comments, whole-line comments and trailing " // ..." comments (a "//" inside a URL has no space before it).
function withoutComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((l) => (/^\s*\/\//.test(l) ? '' : l.replace(/\s\/\/\s.*$/, '').replace(/\s\/\/$/, '')))
    .join('\n');
}

// What may still say "hub" on a line: data the page matches on, keys, routes, identifiers.
const ALLOWED = [
  /-hub\b/g,                                           // class names ('wk-hub')
  /\bhub-[A-Za-z]/g,                                   // storage keys, ids, classes ('hub-mobile-last', 'hub-chat-view')
  /\/api\/hub\//g,                                     // routes
  /X-Hub-Time-Zone/g,
  /!== 'hub'/g, /\['hub', /g,                          // the sender name 'hub' the server sends (data)
  /\[Scheduled task — started by the hub scheduler/g,  // markers that match the text written for the agent
  /\[Resumed after compression, from the hub\]/g,
  /\[Hub notice\] From the linked Maestro /g,          // the heading of an answer from a linked Maestro, matched to draw it as plain text
  /'hub\.ended'/g,                                    // a diagnostic token in the call log (Copy call details), never shown as a sentence
  /\[Delivery turn started by the hub/g,
  /\bhub(?=\s*[:,}]|\s*=)/g,                           // object keys / shorthand ({ hub: true })
  /[.\w]hub\b/g, /\bhub[A-Z]\w*/g, /\bHub[A-Z]\w*/g,   // identifiers: o.hub, hubMe, HubLooks
];

function visibleHub(src) {
  const out = [];
  withoutComments(src).split('\n').forEach((line, i) => {
    let l = line;
    for (const re of ALLOWED) l = l.replace(re, ' ');
    if (/\bhubs?\b/i.test(l)) out.push(`${i + 1}: ${line.trim().slice(0, 140)}`);
  });
  return out;
}

test('mobile.js: no visible "hub" in any string the phone shows', () => {
  assert.deepStrictEqual(visibleHub(read('mobile.js')), []);
});

test('mobile.html: no visible "hub" in text, title, aria-label or placeholder', () => {
  const html = read('mobile.html').replace(/<!--[\s\S]*?-->/g, '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const text = html.replace(/<[^>]*>/g, ' ');
  assert.ok(!/\bhubs?\b/i.test(text), 'visible text');
  for (const m of html.matchAll(/\b(?:title|aria-label|placeholder|alt)="([^"]*)"/g)) assert.ok(!/\bhubs?\b/i.test(m[1]), `attribute text: ${m[1]}`);
});

test('index.html: no visible "hub" in text, title, aria-label or placeholder (the page the phone shares its hints with)', () => {
  const html = read('index.html').replace(/<!--[\s\S]*?-->/g, '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const text = html.replace(/<[^>]*>/g, ' ');
  assert.ok(!/\bhubs?\b/i.test(text), 'visible text');
  for (const m of html.matchAll(/\b(?:title|aria-label|placeholder|alt)="([^"]*)"/g)) assert.ok(!/\bhubs?\b/i.test(m[1]), `attribute text: ${m[1]}`);
});

test('the main phone strings say "your Maestro"', () => {
  const js = read('mobile.js') + read('lib/ui-download-sheet.js');   // the download sheet's words moved to the shared sheet file
  for (const s of [
    "toast('Could not reach your Maestro')",
    '`Maestro started: ${when(v.startedAt)}`',   // byte-identical with lib/ui-version-label.js
    '<h3>Update your Maestro</h3>',
    'Updating restarts your Maestro and cuts',
    'Your Maestro restarts when it is done.',
    "toast('Your Maestro restarted. Reloading to the new version…')",
    "toast('Voice is not ready on your Maestro yet')",
    "toast('Your Maestro has no phone registered. Turn notifications off and on again.')",
    "toast('Push is not configured on your Maestro')",
    'a halted Maestro or health problems',
    'Open your Maestro on a computer to download it.',
    'Unlocked until your Maestro restarts.',
  ]) assert.ok(js.includes(s), s);
  assert.ok(read('index.html').includes("Fallback: your Maestro's agents first"));
});

test('the phone menu keeps "Update your Maestro" and has no old "Update from GitHub" wording', () => {
  const html = read('mobile.html'), js = read('mobile.js');
  assert.ok(html.includes('Update your Maestro<span id="menu-update-note">'));
  for (const src of [html, js]) {
    assert.ok(!/Update from GitHub[^ ]*\s*(?:<|'|")/.test(src.replace(/\/\/.*$/gm, '')), 'no visible "Update from GitHub"');
  }
});

test('the phone memory sheet says it once: "Every agent is fine." and no fold above it', () => {
  const js = read('mobile.js');
  const sheet = js.slice(js.indexOf('function paintMemorySheet()'), js.indexOf('// Subscriptions (menu)'));
  assert.ok(sheet.includes("'Every agent is fine.'"));
  assert.ok(!/agents? fine/.test(sheet.replace("'Every agent is fine.'", '')), 'no second "agents fine" line');
  assert.ok(!/<details|fold/i.test(sheet));
});
