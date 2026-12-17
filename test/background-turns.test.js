'use strict';
// A turn the hub starts (a schedule, a job notice or report) must not take the screen:
// only the person's own actions switch the active chat.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

// Text of `[async] function name(...) { ... }`, up to the matching closing brace.
function bodyOf(name) {
  const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
  assert.ok(m, `function ${name} not found`);
  const open = src.indexOf('{', src.indexOf(')', src.indexOf('(', m.index)) + 1);   // the body brace, after the parameter list
  return src.slice(m.index, matchingBrace(src, open) + 1);
}
function matchingBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  throw new Error('unbalanced braces');
}

const solo = bodyOf('startSoloChat');
const turnStart = bodyOf('onHubTurnStart');
const turnEnd = bodyOf('onHubTurnEnd');

test('onHubTurnStart never opens a window and never switches (an already open window still follows the turn)', () => {
  assert.doesNotMatch(turnStart, /startSoloChat\(/);
  assert.match(turnStart, /if \(!chat\) return;/);
  assert.doesNotMatch(turnStart, /switchToChat\(/);
});

test('the hub-turn end handler never switches (job reports included)', () => {
  assert.match(turnEnd, /job report|Hub turns/i);   // the comment is there to explain why
  assert.doesNotMatch(turnEnd, /switchToChat\(/);
  assert.match(turnEnd, /markTabUnread\(/);
});

test('startSoloChat has no background option: it always takes the screen', () => {
  assert.match(src, /function startSoloChat\(agentName, model\) \{/);
  assert.doesNotMatch(solo, /background/);
  for (const pattern of [/switchToChat\(/, /closeSidebarOnMobile\(/, /getElementById\('empty-state'\)/]) assert.match(solo, pattern);
});

test('no background open anywhere; onHubForOwner never calls startSoloChat (a notice tells the person instead)', () => {
  assert.doesNotMatch(src, /startSoloChat\([^;]*\{ background: true \}\)/);
  assert.doesNotMatch(src, /forOwnerOpened|openedForOwner/);
  assert.doesNotMatch(bodyOf('onHubForOwner'), /startSoloChat\(/);
  assert.doesNotMatch(bodyOf('onHubTurnStart'), /startSoloChat/);
  assert.match(bodyOf('onHubTurnEnd'), /if \(hubStarted && chat && chatViewGet\(localStorage\) === 'main' && !chat\.controller && !chat\.reattach\) soloHistoryRefresh\(chat\.id\);/);
});

test('a tab that changed while it was not on screen opens at its newest message', () => {
  const sw = bodyOf('switchToChat');
  assert.match(sw, /wasUnread = [^;]*classList\.contains\('unread'\)/);
  assert.match(sw, /if \(wasUnread\) \{.*scrollTop = m\.scrollHeight/);
});
