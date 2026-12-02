'use strict';
// The 'agents_changed' live event (payload {at}, no names): each page re-fetches its agent list,
// coalescing bursts with a 400 ms timer, and keeps the list's scroll position through the redraw.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const mobile = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');

function body(src, header) {
  const i = src.indexOf(header);
  assert.ok(i >= 0, header + ' present');
  const next = src.indexOf('\n    function ', i + header.length);
  return src.slice(i, next < 0 ? undefined : next);
}
// mobile.js uses 2-space indentation; app.js 4-space.
function bodyMobile(src, header) {
  const i = src.indexOf(header);
  assert.ok(i >= 0, header + ' present');
  const next = src.indexOf('\nfunction ', i + header.length);
  return src.slice(i, next < 0 ? undefined : next);
}

test('app.js: the agents_changed listener calls onAgentsChanged', () => {
  assert.ok(app.includes("source.addEventListener('agents_changed', () => { onAgentsChanged(); });"),
    'agents_changed listener wired next to the agent_updated one');
});

test('app.js: onAgentsChanged coalesces bursts (400 ms timer guard) and calls loadAgents', () => {
  const f = body(app, 'function onAgentsChanged()');
  assert.ok(f.includes('if (_agentsChangedTimer) return;'), 'timer guard');
  assert.ok(f.includes('setTimeout(') && f.includes('400'), '400 ms timer');
  assert.ok(f.includes('loadAgents().catch(() => {})'), 'loadAgents, errors ignored');
});

test('app.js: onAgentsChanged saves and restores the sidebar list scroll position', () => {
  const f = body(app, 'function onAgentsChanged()');
  assert.ok(f.includes("document.getElementById('agent-list')"), 'the container renderAgents fills');
  assert.ok(f.includes('.scrollTop'), 'scroll position read and written');
  assert.ok(/const scroll = list \? list\.scrollTop : 0;/.test(f), 'saved before');
  assert.ok(/if \(list\) list\.scrollTop = scroll;/.test(f), 'restored after');
});

test('mobile.js: the agents_changed listener calls onAgentsChanged', () => {
  assert.ok(mobile.includes("on('agents_changed', onAgentsChanged);"),
    'agents_changed listener wired next to the agent_updated one');
});

test('mobile.js: onAgentsChanged coalesces bursts (400 ms timer guard) and awaits loadAgents', () => {
  const f = bodyMobile(mobile, 'async function onAgentsChanged()');
  assert.ok(f.includes('if (_agentsChangedTimer) return;'), 'timer guard');
  assert.ok(f.includes('setTimeout(') && f.includes('400'), '400 ms timer');
  assert.ok(f.includes('await loadAgents().catch(() => {})'), 'await loadAgents, errors ignored');
});

test('mobile.js: onAgentsChanged redraws when screen === agents and saves/restores scroll', () => {
  const f = bodyMobile(mobile, 'async function onAgentsChanged()');
  assert.ok(f.includes("if (screen === 'agents') renderAgents();"), 'same redraw onAgentUpdated uses');
  assert.ok(f.includes("$('agents-list')"), 'the container renderAgents fills');
  assert.ok(/const scroll = list \? list\.scrollTop : 0;/.test(f), 'saved before');
  assert.ok(/if \(list\) list\.scrollTop = scroll;/.test(f), 'restored after');
});
