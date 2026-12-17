'use strict';
// Tasks view small things (page part): queued reasons get two lines on the phone, tap heights, and the older-server line's Restart button
// (admin) or its ask-the-person words (member), plus the restart confirms that say running work is interrupted.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const NOW = new Date(2026, 10, 29, 7, 0).getTime();
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[\s ]+/g, ' ');
const cssRule = (sel) => { let out = ''; for (const m of T.CSS.matchAll(/(?:^|\n)([^{\n]+) \{([^}]*)\}/g)) if (m[1].split(',').map((x) => x.trim()).includes(sel)) out += ' ' + m[2]; return out; };
const px = (rule, prop) => { const m = rule.match(new RegExp('(?:^|[ ;])' + prop + ': (\\d+)px')); return m ? Number(m[1]) : null; };

const LEAD = { name: 'lead', display: 'Lead', icon: null };
const kid = (o) => ({ id: 'k' + Math.random(), kind: 'Task', agent: { name: 'helper', display: 'Helper', icon: null }, state: 'working', title: 'T', line: 'x', lineAt: NOW, endedAt: null, dueAt: null, resumed: 0, ...o });

test('a queued work item\'s reason line is marked, a working one is not', () => {
  const q = T.workItem(kid({ state: 'queued', line: 'waits for “Other” to finish.' }), NOW);
  const w = T.workItem(kid({ state: 'working', line: 'Comparing' }), NOW);
  assert.match(q, /class="tv-kline tv-kq"/);
  assert.doesNotMatch(w, /tv-kq/);
});

test('on the phone only queued reasons get two lines before the cut', () => {
  const r = cssRule('.tv-phone .tv-kq .tv-lt');
  assert.match(r, /-webkit-line-clamp: 2/);
  assert.match(r, /line-clamp: 2/);
  assert.match(r, /white-space: normal/);
  assert.match(cssRule('.tv-lt'), /white-space: nowrap/, 'working progress lines stay one line');
});

test('the sidebar link and the phone chip are at least 36 px tall', () => {
  const idx = read('index.html'), mob = read('mobile.html');
  const a = idx.match(/#agents-tasks \{[^}]*\}/)[0];
  const c = mob.match(/#chip-tasks \{[^}]*\}/)[0];
  assert.ok(px(a, 'min-height') >= 36, a);
  assert.ok(px(c, 'min-height') >= 36, c);
});

test('every pressable in the Tasks view is at least 36 px tall on the phone', () => {
  const pressables = ['.tv-jump', '.tv-refresh', '.tv-sechead', '.tv-exp', '.tv-wbh', '.tv-more', '.tv-go', '.tv-link', '.tv-stopbtn', '.tv-danger', '.tv-keepgoing', '.tv-restart'];
  for (const sel of pressables) {
    const base = px(cssRule(sel), 'min-height') || (cssRule(sel).match(/min-height/) ? 0 : null);
    const ph = px(cssRule('.tv-phone ' + sel), 'min-height');
    const h = Math.max(ph || 0, base || 0);
    assert.ok(h >= 36, sel + ' is ' + h + ' px on the phone');
  }
  // .tv-stopbtn / .tv-danger / .tv-keepgoing share one phone rule
  assert.match(T.CSS, /\.tv-phone \.tv-stopbtn, \.tv-phone \.tv-danger, \.tv-phone \.tv-keepgoing \{ min-height: 44px; \}/);
});

const OLD = { ok: true, now: NOW, rows: [] };

test('older server, administrator: the line has a Restart button that runs the page\'s restart', () => {
  const h = T.render(OLD, { isAdmin: () => true, restart: () => {} });
  assert.match(text(h), /Restart your Maestro to see the new Tasks view\./);
  assert.match(h, /<button[^>]*data-tv-restart[^>]*>Restart<\/button>/);
});

test('older server, member (or unknown): the ask-the-person words and no button', () => {
  for (const o of [{ isAdmin: () => false, restart: () => {} }, {}, { restart: () => {} }]) {
    const h = T.render(OLD, o);
    assert.match(text(h), /Your Maestro needs a restart to show the new Tasks view\. Ask the person who runs it to restart it\./);
    assert.doesNotMatch(h, /data-tv-restart/);
  }
});

test('pressing Restart calls opts.restart', () => {
  let called = 0;
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  const prevFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => OLD });
  try {
    T.open(box, { isAdmin: () => true, restart: () => { called++; } });
    const btn = { closest: () => btn, hasAttribute: (a) => a === 'data-tv-restart', getAttribute: () => null };
    box.handlers.click({ target: btn });
    assert.equal(called, 1);
  } finally { T.close(); global.fetch = prevFetch; }
});

test('the pages pass restart and isAdmin into Tasks, and the confirms say running work is interrupted', () => {
  const app = read('app.js'), mob = read('mobile.js');
  assert.match(app, /TasksView\.open\(box, \{[^}]*restart: \(\) => restartHub\(\), isAdmin: \(\) => isHubAdmin\(\)/);
  assert.match(mob, /TasksView\.open\(\$\('tasks-body'\), \{[^\n]*restart: \(\) => confirmRestart\(\), isAdmin: \(\) => !!hubMe && isAdmin\(\)/);   // admin only once /api/me has answered
  assert.match(app, /• Work your agents are doing right now is interrupted'\)\) return;/);
  assert.match(mob, /unavailable for about 15 seconds\. Work your agents are doing right now is interrupted\.'/);
  assert.match(mob, /Restarting now cuts/, 'the busy variant keeps saying turns are cut');
});
