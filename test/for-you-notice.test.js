'use strict';
// The "for you" notice on the desktop page: nothing opens a chat by itself; a small notice tells the person instead.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const N = require('../lib/ui-owner-notices');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

function bodyOf(name) {
  const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(app);
  assert.ok(m, `function ${name} not found`);
  const open = app.indexOf('{', app.indexOf(')', app.indexOf('(', m.index)) + 1);
  let depth = 0;
  for (let i = open; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}' && --depth === 0) return app.slice(m.index, i + 1);
  }
  throw new Error('unbalanced braces');
}
const html = new Function('ownerNoticeText', `${bodyOf('ownerNoticeHtml')}\nreturn ownerNoticeHtml;`)(N.ownerNoticeText);
const entry = (agent, label, kind) => ({ agent, label, kind: kind || 'reply', turnId: 't-' + agent, at: 1 });

test('no background open and no forOwnerOpened map anywhere', () => {
  assert.doesNotMatch(app, /background: true/);
  assert.doesNotMatch(app, /forOwnerOpened|openedForOwner/);
  assert.match(app, /function startSoloChat\(agentName, model\) \{/);
});

test('onHubForOwner adds a reply entry and never opens a chat', () => {
  const b = bodyOf('onHubForOwner');
  assert.match(b, /ownerNoticeAddFor\(a\.name, 'reply', ev\.turnId\)/);
  assert.match(b, /!open \|\| open\.id !== activeChat/, 'an open chat on screen adds nothing; an open chat behind another one does');
  assert.doesNotMatch(b, /startSoloChat\(|switchToChat\(/);
});

test('ask_user adds a question entry; ask_user_done clears only that question (review r2)', () => {
  assert.match(app, /source\.addEventListener\('ask_user', e => \{[\s\S]*?ownerNoticeAddFor\(ev\.agent, 'question'/);
  assert.match(app, /source\.addEventListener\('ask_user_done'[^\n]*ownerNoticeQuestionDone\(ev\.agent, ev\.request_id\)/);
  assert.match(bodyOf('ownerNoticeQuestionDone'), /id \? ownerNoticeClearTurn\(ownerNotices, id\) : ownerNoticeClear\(ownerNotices, agent, 'question'\)/);
});

test('switchToChat clears the entries of the agent whose chat opens', () => {
  assert.match(bodyOf('switchToChat'), /ownerNoticeClearFor\(opened\.agent\)/);
});

test('the notice is one #for-you status element; Open uses startSoloChat; the list survives a reload', () => {
  const paint = bodyOf('ownerNoticePaint');
  assert.match(paint, /el\.id = 'for-you'/);
  assert.match(paint, /setAttribute\('role', 'status'\)/);
  assert.match(paint, /setAttribute\('aria-live', 'polite'\)/);
  assert.match(bodyOf('ownerNoticeOpen'), /startSoloChat\(a\.name, a\.model \|\| 'claude-sdk\/default'\)/);
  // Stored per account (review r2): nothing read or written before /api/me; the old browser-wide key is removed.
  const load = bodyOf('ownerNoticeLoadAccount');
  assert.match(load, /localStorage\.removeItem\('hub-for-you'\)/);
  assert.match(load, /ownerNoticeParse\(localStorage\.getItem\(key\)\)/);
  assert.match(bodyOf('ownerNoticeStoreKey'), /ownerNoticeKey\(window\.hubMe\)/);
  assert.match(bodyOf('ownerNoticeSave'), /if \(!key\) return; try \{ localStorage\.setItem\(key, JSON\.stringify\(ownerNotices\)\)/);
  assert.doesNotMatch(app, /localStorage\.(?:get|set)Item\('hub-for-you'/, 'the shared key is never read or written');
  assert.match(app, /window\.hubMe = await r\.json\(\);[\s\S]{0,600}ownerNoticeLoadAccount\(\)/, 'loaded once the account is known');
});

test('Teams rows get has-for-you after renderTeams draws; the All agents list is untouched', () => {
  assert.match(bodyOf('renderTeams'), /ownerNoticeMarkRows\(\)/);
  const mark = bodyOf('ownerNoticeMarkRows');
  assert.match(mark, /#teams-list \.teams-row\[data-agent\]/);
  assert.doesNotMatch(mark, /agent-list/);
  assert.match(index, /#teams-list \.teams-row\.has-for-you::after/);
  assert.match(index, /#for-you \{/);
  assert.doesNotMatch(index, /#agent-list[^{]*has-for-you/);
});

test('the words for one entry: reply, question; for three entries; escaped', () => {
  const one = html([entry('hazel', 'Hazel')], false);
  assert.match(one, /Hazel has a reply for you/);
  assert.match(one, /data-fy-open="hazel"[^>]*aria-label="Open Hazel's chat">Open</);
  assert.match(one, /aria-label="Dismiss"/);
  assert.match(html([entry('birch', 'Birch', 'question')], false), /Birch needs your answer/);
  const three = [entry('hazel', 'Hazel'), entry('birch', 'Birch'), entry('cedar', 'Cedar')];
  const closed = html(three, false);
  assert.match(closed, /3 replies for you/);
  assert.match(closed, /aria-expanded="false"/);
  assert.doesNotMatch(closed, /<ul/);
  assert.doesNotMatch(closed, /data-fy-open/, 'several entries: Open sits in the list');
  assert.match(closed, /<button[^>]*fy-toggle[^>]*>3 replies for you <span class="fy-open">Open<\/span><\/button>/, 'the toggle shows the same Open class as the one-entry form');
  assert.match(one, /class="fy-open"[^>]*>Open</);
  const open = html(three, true);
  assert.match(open, /aria-expanded="true"/);
  assert.strictEqual((open.match(/<li>/g) || []).length, 3, 'one line per entry');
  assert.ok(open.indexOf('Hazel') < open.indexOf('Cedar'), 'newest last');
  assert.strictEqual((open.match(/data-fy-open=/g) || []).length, 3);
  assert.match(html([entry('hazel', 'Hazel'), entry('birch', 'Birch', 'question')], false), /2 for you \(1 needs your answer\)/);
  assert.strictEqual(html([], false), '');
  const evil = html([entry('owner', '<b>"x"</b>')], false);
  assert.doesNotMatch(evil, /<b>/);
  assert.match(evil, /&lt;b&gt;/);
});
