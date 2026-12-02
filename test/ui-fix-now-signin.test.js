'use strict';
// Fix now must let you sign in: the checklist's Claude item carries the Sign in again action, the readiness payload says
// live whether Claude is signed in, the pages listen for the sign-in event and the Setup checklist draws the button.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const R = require('../lib/ui-review.js');
const { createReadiness } = require('../lib/readiness');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const deps = (signedIn) => ({
  platform: 'linux', hasUsers: () => true, setupNeeded: () => false, hasSdkCredentials: () => signedIn,
  agents: async () => [{ name: 'sam', model: 'claude-sdk/claude-fable-5-1' }],
  sandboxStatus: async () => ({ docker: true, imageReady: true }), fetchStatus: async () => ({ renderer: true, pdftotext: true }),
  searchChain: () => ['brave'], supervisor: () => 'systemd', exposed: () => false,
});

test('readiness: the Claude sign-in item carries the claude-signin action (fix text unchanged)', async () => {
  const r = await createReadiness(deps(false)).check();
  const it = r.items.find((i) => i.id === 'claude-signin');
  assert.strictEqual(it.action, 'claude-signin');
  assert.match(it.fix, /Press Sign in again in Settings → Status/);
});

test('build(): the readiness Claude item alone (no health copy) gets the Sign in again fix', async () => {
  const ready = await createReadiness(deps(false)).check();
  const r = R.build({ readiness: ready, now: NOW });
  const p = r.problems.find((x) => x.id === 'ready:claude-signin');
  assert.strictEqual(p.tier, 'fix');
  assert.deepStrictEqual(p.fix, { label: 'Sign in again', kind: 'claude-signin' });
  assert.deepStrictEqual(R.bannerOf(r).fix, { label: 'Sign in again', kind: 'claude-signin' });
});

test('a stored health "signed out" stays when readiness has no Claude item (the self-check can say it for a refused token)', () => {
  const health = { items: [{ id: 'health-claude-signedout', level: 'critical', title: 'Claude is signed out on this computer', detail: 'x', action: 'claude-signin' }] };
  const r = R.build({ readiness: { items: [] }, health, now: NOW });
  assert.ok(r.problems.some((p) => p.id === 'health:health-claude-signedout'));
});

test('app.js and mobile.js refresh the review on mm:claude-signed-in; the Setup checklist draws the sign-in button', () => {
  const app = read('app.js'), mob = read('mobile.js');
  assert.match(app, /addEventListener\('mm:claude-signed-in', \(\) => \{[^]*?rvAfterSignIn\(\)/);
  assert.match(mob, /addEventListener\('mm:claude-signed-in', \(\) => \{[^]*?rvAfterSignIn\(\)/);
  const lr = app.slice(app.indexOf('async function loadReadiness()'), app.indexOf('async function readinessAction('));
  assert.match(lr, /action === 'claude-signin'/);
  assert.match(lr, /ClaudeSignin\.healthButton\(items\[idx\]\)/);
});

test('the sign-in loop: run, on 409 wait and run once more, poll /api/system-health every 2 s up to 90 s, then reviewRefresh; one loop at a time', () => {
  for (const f of ['app.js', 'mobile.js']) {
    const src = read(f);
    const from = src.indexOf('async function rvAfterSignIn()');
    assert.ok(from > 0, f);
    const fn = src.slice(from, src.indexOf('async function reviewRefresh()', from));
    assert.ok(fn.indexOf('/api/system-health/run') > 0, `${f} posts the health run route`);
    assert.match(fn, /r\.status === 409/);
    assert.match(fn, /await waitEnd\(until\); r = await post\(\)/);
    assert.match(fn, /fetch\('\/api\/system-health', /);
    assert.match(fn, /v\.running/);
    assert.match(fn, /sleep\(2000\)/);
    assert.match(fn, /Date\.now\(\) \+ 300000/);
    assert.match(fn, /if \(rvSignedInBusy\) return;/);
    assert.ok(fn.indexOf('/api/system-health/run') < fn.indexOf('await reviewRefresh()'), `${f}: refresh comes after the run`);
    assert.doesNotMatch(src.slice(src.indexOf("addEventListener('mm:claude-signed-in'"), src.indexOf("addEventListener('mm:claude-signed-in'") + 600), /setTimeout\(rvAfterHealth/);
  }
  assert.match(read('app.js').slice(read('app.js').indexOf('async function rvAfterSignIn()')), /await loadReadiness\(\)/);
});
