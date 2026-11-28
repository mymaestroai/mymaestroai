'use strict';
// The phone's "for you" bar (mobile.js, mobile.html): a reply marked for the owner or a question adds an entry and never
// navigates; opening the chat clears it; the words are the desktop's; the Teams rows get a dot (never the All agents list).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'mobile.html'), 'utf8');

function fn(name) {
  const m = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(js);
  assert.ok(m, `${name} exists`);
  let i = js.indexOf('{', m.index), depth = 0;
  for (; i < js.length; i++) {
    if (js[i] === '{') depth++;
    else if (js[i] === '}' && --depth === 0) break;
  }
  return js.slice(m.index, i + 1);
}
function between(a, b) { return js.slice(js.indexOf(a), js.indexOf(b)); }

function load() {
  const helpers = between('// ── owner notices helpers (begin) ──', '// ── owner notices helpers (end) ──');
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const ctx = { esc };
  vm.createContext(ctx);
  vm.runInContext(helpers + '\n' + fn('forYouBarHtml') + '\nthis.forYouBarHtml = forYouBarHtml; this.ownerNoticeAdd = ownerNoticeAdd;', ctx);
  return ctx;
}
const e = (agent, label, kind) => ({ agent, label, kind, turnId: '', at: 1 });

test('the bar says "Hazel has a reply for you · Open · ✕" for one entry', () => {
  const c = load();
  const h = c.forYouBarHtml([e('hazel', 'Hazel', 'reply')], false);
  assert.match(h, /Hazel has a reply for you/);
  assert.match(h, /data-fy-open="hazel" aria-label="Open Hazel&#39;s chat"|data-fy-open="hazel" aria-label="Open Hazel's chat"/);
  assert.match(h, /aria-label="Dismiss"/);
  assert.match(c.forYouBarHtml([e('birch', 'Birch', 'question')], false), /Birch needs your answer/);
});

test('the bar says "3 replies for you · Open · ✕" for three, and opens a list with one Open each', () => {
  const c = load();
  const l = [e('hazel', 'Hazel', 'reply'), e('birch', 'Birch', 'reply'), e('cedar', 'Cedar', 'reply')];
  const closed = c.forYouBarHtml(l, false);
  assert.match(closed, /3 replies for you/);
  assert.ok(!/data-fy-open/.test(closed), 'no per-entry Open until the list is opened');
  assert.match(closed, /<button[^>]*fy-toggle[^>]*>3 replies for you <span class="fy-open">Open<\/span><\/button>/, 'the toggle shows the same Open class as the one-entry form');
  assert.match(closed, /aria-label="3 replies for you, show the list"/);
  assert.match(c.forYouBarHtml([e('hazel', 'Hazel', 'reply')], false), /<button[^>]*class="fy-open"[^>]*>Open<\/button>/);
  assert.match(closed, /aria-expanded="false"/);
  const open = c.forYouBarHtml(l, true);
  assert.strictEqual((open.match(/data-fy-open=/g) || []).length, 3);
  assert.ok(open.indexOf('hazel') < open.indexOf('birch') && open.indexOf('birch') < open.indexOf('cedar'), 'newest last');
  assert.strictEqual(c.forYouBarHtml([], false), '');
});

test('names are escaped', () => {
  const c = load();
  assert.ok(!/<img/.test(c.forYouBarHtml([e('hazel', '<img src=x>', 'reply')], false)));
});

test('for_owner adds an entry and never navigates; ask_user adds a question; ask_user_done clears it', () => {
  const f = fn('forYouOnForOwner');
  assert.match(f, /forYouAdd\(/);
  assert.match(f, /kind: 'reply'/);
  assert.match(f, /chatOpenFor\(ev\.agent\)/, 'a chat on screen adds nothing');
  assert.ok(!/navigate\(|openChat\(|show\(/.test(f), 'never navigates');
  const a = fn('forYouOnAsk');
  assert.match(a, /kind: 'question'/);
  assert.ok(!/navigate\(|openChat\(/.test(a));
  assert.match(js, /on\('for_owner', forYouOnForOwner\)/);
  assert.match(js, /on\('ask_user', forYouOnAsk\)/);
  assert.match(js, /on\('ask_user_done', \(ev\) => \{ if \(ev && ev\.agent\) forYouQuestionDone\(ev\.agent, ev\.request_id\); \}\)/);
  assert.match(fn('forYouQuestionDone'), /id \? ownerNoticeClearTurn\(cur, id\) : ownerNoticeClear\(cur, agent, 'question'\)/, 'only that question goes (review r2)');
});

test('openChat clears that agent\'s entries; Open does the same as tapping its row', () => {
  assert.match(fn('openChat'), /forYouClear\(name\)/);
  assert.match(fn('forYouPaint'), /forYouClear\(name\); navigate\('chat', name\)/);
});

test('the list is kept per account (hub-for-you:<id>) and read with ownerNoticeParse (review r2)', () => {
  const load = fn('forYouLoadAccount');
  assert.match(load, /localStorage\.removeItem\('hub-for-you'\)/);
  assert.match(load, /ownerNoticeKey\(hubMe\)/);
  assert.match(load, /ownerNoticeParse\(localStorage\.getItem\(key\)\)/);
  assert.match(fn('forYouSet'), /if \(forYouKeyNow\) \{ try \{ localStorage\.setItem\(forYouKeyNow, JSON\.stringify\(list\)\)/);
  assert.doesNotMatch(js, /localStorage\.(?:get|set)Item\('hub-for-you'/, 'the shared key is never read or written');
  assert.match(fn('loadMe'), /hubMe = await r\.json\(\);[\s\S]*try \{ if \(typeof forYouLoadAccount === 'function'\) forYouLoadAccount\(\);/, 'loaded once the account is known');
  assert.match(fn('forYouAdd'), /ownerNoticeAdd\(forYouGet\(\), item, 20\)/);
});

test('the bar is a status element under the header on every screen; Teams rows get has-for-you, nothing touches the All list', () => {
  assert.match(fn('forYouPaint'), /setAttribute\('role', 'status'\)/);
  assert.match(fn('forYouPaint'), /aria-live', 'polite'/);
  assert.match(fn('forYouPlace'), /simple-top/);
  assert.match(fn('forYouPlace'), /\.screen\.active > \.topbar/);
  assert.match(fn('show'), /forYouPaint\(\)/);
  assert.match(fn('forYouRowsMark'), /teamsView\(\) === 'teams'/);
  assert.match(fn('forYouRowsMark'), /toggle\('has-for-you', teams && /);
  assert.match(fn('forYouPaint'), /new MutationObserver\(\(\) => forYouRowsMark\(al\)\)/, 'the phone list redraws itself: the dot follows');
  assert.match(fn('simpleTeamsFill'), /forYouRowsMark\(list\)/);
});

test('CSS: the bar, 44 px tap targets, the dot on Teams rows', () => {
  assert.match(html, /#for-you \{/);
  assert.match(html, /#for-you button \{[^}]*min-height: 44px/);
  assert.match(html, /\.agent-row\.has-for-you \.agent-name::after/);
  assert.match(html, /\.sa-row\.has-for-you/);
  assert.match(html, /#for-you button:focus-visible/);
});
