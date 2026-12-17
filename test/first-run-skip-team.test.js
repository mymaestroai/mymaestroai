'use strict';
// First run: Skip honours the team choice; the offer card says what it does. (offerState for a lone lead: team-setup.test.js.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const welcome = fs.readFileSync(path.join(ROOT, 'welcome.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const mjs = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');

test('welcome.html: the Skip handler runs the team step before it finishes with how:skip, and both buttons go off', () => {
  const i = welcome.indexOf("e.target.closest('[data-skip]')");
  assert.ok(i > 0, 'the skip handler exists');
  const body = welcome.slice(i, welcome.indexOf("location.href = '/'", i));
  const team = body.indexOf('setUpTeam()');
  const fin = body.indexOf("finishSetup('skip')");
  assert.ok(team > 0 && fin > team, 'setUpTeam() runs before finishSetup(skip)');
  assert.match(body, /try \{ teamOutcome = await setUpTeam\(\); \} catch/, 'a failed team step never blocks the owner');
  assert.match(body, /setFinishing\(true\)/, 'every Skip button is disabled while it runs (the shared guard)');
  assert.ok(body.indexOf('setFinishing(true)') < team, 'disabled before the team step starts');
  assert.match(welcome, /async function setUpTeam\(\)[\s\S]*?\/api\/welcome\/team\/skip[\s\S]*?createTeamNow\(\)/, 'setUpTeam still skips or creates');
});

test('Skip and Start share one in-flight guard, set before the first await, and disable each other\'s buttons', () => {
  assert.match(welcome, /\n  let finishing = false;/, 'one shared flag');
  const fn = welcome.slice(welcome.indexOf('function setFinishing(on)'), welcome.indexOf("document.addEventListener('click', async (e) => {\n    const b = e.target.closest('[data-skip]')"));
  assert.match(fn, /querySelectorAll\('\[data-skip\]'\)\.forEach\(x => \{ x\.disabled = on; \}\)/, 'Skip buttons');
  assert.match(fn, /\$\('hello'\)/, 'the Start button');
  const s = welcome.indexOf("e.target.closest('[data-skip]')");
  const skip = welcome.slice(s, welcome.indexOf("location.href = '/'", s));
  assert.ok(skip.indexOf('if (finishing) return;') > 0 && skip.indexOf('setFinishing(true)') > skip.indexOf('if (finishing) return;'), 'skip checks then sets');
  assert.ok(skip.indexOf('setFinishing(true)') < skip.indexOf('await'), 'skip sets before its first await');
  const h = welcome.indexOf("$('hello').addEventListener('click'");
  const start = welcome.slice(h, welcome.indexOf("$('open-app').addEventListener", h));
  assert.ok(start.indexOf('if (finishing) return;') > 0 && start.indexOf('setFinishing(true)') > start.indexOf('if (finishing) return;'), 'start checks then sets');
  assert.ok(start.indexOf('setFinishing(true)') < start.indexOf('await'), 'start sets before its first await');
  assert.ok((start.match(/setFinishing\(false\)/g) || []).length >= 2, 'a failed start re-enables both');
});

test('a 409 "changed" plan: createTeamNow returns changed, Skip and Start stay on the step, a second press can POST again', () => {
  const create = welcome.slice(welcome.indexOf('async function createTeamNow()'), welcome.indexOf('// </team-box>'));
  assert.match(create, /r\.status === 409[\s\S]*?teamPlan = r\.body\.plan;[\s\S]*?return 'changed';/, 'createTeamNow returns changed on 409');
  for (const o of ['created', 'failed']) assert.ok(create.includes(`return '${o}'`), `createTeamNow returns ${o}`);
  const set = welcome.slice(welcome.indexOf('async function setUpTeam()'), welcome.indexOf('async function createTeamNow()'));
  for (const o of ['skipped', 'failed', 'none']) assert.ok(set.includes(`return '${o}'`), `setUpTeam returns ${o}`);
  const hold = welcome.slice(welcome.indexOf('function holdChangedTeam()'), welcome.indexOf("$('hello').addEventListener('click'"));
  assert.match(hold, /teamStarted = false; renderTeam\(\)/, 'a changed plan re-arms setUpTeam so the second press POSTs the new plan');
  const msg = 'The suggested team changed because your AI models changed. Check it, then press Skip again or start the interview.';
  assert.ok(hold.includes(msg), 'the line is shown in #team-result');
  const s = welcome.indexOf("e.target.closest('[data-skip]')");
  const skip = welcome.slice(s, welcome.indexOf("location.href = '/'", s));
  const stop = skip.indexOf("teamOutcome === 'changed'");
  assert.ok(stop > 0 && stop < skip.indexOf("finishSetup('skip')"), 'Skip stops on changed before finishSetup');
  assert.match(skip, /teamOutcome === 'changed'\) \{ holdChangedTeam\(\); setFinishing\(false\); return; \}/, 'the guard is released');
  const h = welcome.indexOf("$('hello').addEventListener('click'");
  const start = welcome.slice(h, welcome.indexOf("$('open-app').addEventListener", h));
  const st = start.indexOf("teamOutcome === 'changed'");
  assert.ok(st > 0 && st < start.indexOf('/api/chat'), 'Start stops on changed before the interview message');
});

test('the offer card words say it proposes reporting lines among existing agents and creates no agents, desktop and phone', () => {
  const words = 'can propose who reports to whom among your existing agents, for the Teams tab. This creates no new agents, and nothing changes in how your agents work unless you approve it.';
  assert.ok(app.includes(words), 'desktop');
  assert.ok(mjs.includes(words), 'phone');
  assert.ok(!app.includes('suggest teams for the Teams tab') && !mjs.includes('suggest teams for the Teams tab'), 'old wording gone');
});
