'use strict';
// Plain words, round 2: the grey help in Settings speaks plainly (no "Records against their cap", "install folder", "decided
// actions", "admin-side", "Sandboxes:", "Lazy Tools", "Terse", "SDK workers"); the Memory and Self-check lists line up with
// their section's text; "Not checked yet." is dim like the text around it; the tuning rows carry their records' names.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const selfcheck = fs.readFileSync(path.join(root, 'lib', 'selfcheck', 'index.js'), 'utf8');

test('the jargon Easel named is gone from what a person reads in Settings', () => {
  for (const s of ['its Records against their cap', 'inside and outside its install folder', "an agent's decided actions", 'admin-side ${', 'Sandboxes: members',
    "'in the install folder'", "'outside the install folder'", 'pre-scan, lazy tools, SDK workers', 'LLM-ready']) {
    assert.ok(!app.includes(s), `app.js no longer says: ${s}`);
  }
  assert.ok(!/FOLDER_WORDS = \{ install: 'in the install folder'/.test(selfcheck), 'the self-check results name the folders in plain words');
  for (const s of ['>🔬 Pre-scan<', '>⚡ Lazy Tools<', 'SDK workers</label>', '>🦴 Terse<', 'SDK sub-workers', 'Classify each prompt']) {
    assert.ok(!html.includes(s), `index.html no longer says: ${s}`);
  }
  assert.ok(!app.includes("'⚡ Lazy Tools'") && !app.includes("'🦴 Terse'"), 'the page does not paint the old labels back');
});

test('review r1: the rewritten hints stay true (search services without a key, keys in shared folders, daily caps)', () => {
  assert.ok(app.includes('a service that needs a key or an address is skipped until you add one'), 'DuckDuckGo needs no key and is never skipped');
  assert.ok(!app.includes('services without a key are skipped'));
  assert.ok(app.includes('the folders you share with it (and anything kept in them): none of your Maestro\'s own data or keys'), 'a key kept in a shared folder is visible in the box');
  assert.ok(app.includes('Over a daily cap, the things an agent may otherwise do without asking'), 'the monthly cap refuses instead; this sentence is about the daily caps');
});

test('the boxes summary says who is in a box in words', () => {
  const src = /const stBoxWords = [^\n]*\n\s*const stSandboxText = [^\n]*/.exec(app);
  assert.ok(src, 'stBoxWords and stSandboxText are next to each other');
  const stSandboxText = new Function(`${src[0]}; return stSandboxText;`)();
  assert.strictEqual(stSandboxText({ member: 'container', admin: 'off' }), "Members' agents in a box, admins' agents not in a box");
  assert.strictEqual(stSandboxText({}), "Members' agents in a box, admins' agents not in a box");
  assert.strictEqual(stSandboxText({ member: 'off', admin: 'container' }), "Members' agents not in a box, admins' agents in a box");
});

test('Memory and Self-check lists line up with their section text (no left-edge override); "Not checked yet." is dim', () => {
  for (const id of ['st-mh-list', 'st-mh-msg', 'st-sc-list', 'st-sc-msg']) {
    const m = new RegExp(`<div id="${id}"[^>]*>`).exec(app);
    assert.ok(m, `${id} is drawn`);
    assert.ok(m[0].includes('class="st-hint'), `${id} is a section hint, so the two-pane rule indents it like the text above`);
    assert.ok(!/margin-left:\s*0/.test(m[0]), `${id} has no margin-left:0 of its own`);
  }
  assert.ok(/\.st-section > \.st-hint[^{]*\{ margin-left: 208px; \}/.test(html), 'the two-pane indent for section hints is still there');
  assert.strictEqual((app.match(/<div class="sc-last sc-none">Not checked yet\.<\/div>/g) || []).length, 2);
  assert.ok(!app.includes('<div class="sc-last">Not checked yet.</div>'));
  assert.ok(/\.sc-last\.sc-none \{ color: var\(--text-dim\); \}/.test(html));
});

test('the tuning rows carry the names their records use', () => {
  const recs = JSON.parse(fs.readFileSync(path.join(root, 'templates', 'settings-records.json'), 'utf8'));
  const list = recs.records || recs;
  const byId = (id) => list.find((r) => r.id === id);
  assert.strictEqual(byId('OPT-0450').name, 'Quick first look');
  assert.deepStrictEqual(byId('OPT-0450').labels, ['🔬 Quick first look']);
  assert.deepStrictEqual(byId('OPT-0451').labels, ['⚡ Load tools on demand']);
  assert.deepStrictEqual(byId('OPT-0452').labels, ["Claude's built-in helpers"]);
  assert.deepStrictEqual(byId('OPT-0454').labels, ['🦴 Shorter answers']);
  assert.ok(html.includes('id="prescan-label">🔬 Quick first look<'));
  assert.ok(html.includes('id="lazy-tools-label">⚡ Load tools on demand<'));
  assert.ok(html.includes("Claude's built-in helpers</label>"));
  assert.ok(html.includes('id="caveman-label">🦴 Shorter answers<'));
});
