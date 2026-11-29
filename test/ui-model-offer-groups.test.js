'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mountModelOfferGroups } = require('../lib/ui-model-offer-groups');
const { resolve } = require('../lib/static-files');

class Node {
  constructor(tag) {
    this.tag = tag;
    this.textContent = '';
    this.children = [];
    this.style = {};
  }
  append(node) { this.children.push(node); }
  replaceChildren() { this.children = []; }
  get firstChild() { return this.children[0]; }
  setAttribute(key, value) { this[key] = value; }
  addEventListener(event, fn) { this[event] = fn; }
  nodes() { return [this, ...this.children.flatMap(n => n.nodes())]; }
}

const rows = ['<alpha>', 'beta', 'gamma', 'delta'].map(name => ({
  name, from: 'example/v1', to: 'example/v2', route: 'example', cost: 'same subscription'
}));
const group = { id: 'snapshot-1', rows };
function harness() {
  const document = new Node('document');
  document.body = new Node('body');
  document.createElement = tag => new Node(tag);
  const calls = [];
  const win = {
    document, calls, groups: [], status: 200,
    // keeps every callback with its delay; poll stays the 60000 ms refresh so the existing tests work (review r1 added a 500 ms re-place interval)
    intervals: [],
    setInterval(fn, ms) { this.intervals.push({ fn, ms }); if (ms === 60000) this.poll = fn; },
    async fetch(url, init) {
      calls.push({ url, init });
      const payload = init.method ? { results: this.results } : { groups: this.groups };
      return { ok: this.status === 200, status: this.status, json: async () => payload };
    }
  };
  win.top = win;
  win.nodes = () => document.body.nodes();
  win.button = label => win.nodes().find(n => n.tag === 'button' && n.textContent === label);
  return win;
}

test('both pages load the shared script independent of mode', () => {
  const root = path.resolve(__dirname, '..');
  for (const file of ['index.html', 'mobile.html']) {
    assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /<script defer src="\/ui-model-offer-groups\.js"><\/script>/);
  }
  assert.equal(resolve('/ui-model-offer-groups.js', root), path.join(root, 'lib/ui-model-offer-groups.js'));
});

test('discovers while open, shows all rows, applies once and retries only a refreshed offer', async () => {
  const win = harness();
  await mountModelOfferGroups(win);
  assert.equal(win.calls.length, 1);
  win.groups = [group];
  await win.poll();
  for (const row of rows) assert.ok(win.nodes().some(n => n.textContent === row.name));
  assert.equal(win.nodes().filter(n => n.textContent === 'From example/v1 to example/v2').length, 4);
  const apply = win.button('Upgrade all 4 agents');
  await win.poll();
  assert.equal(win.button('Upgrade all 4 agents'), apply);
  win.results = rows.map(({ name }, i) => ({ name, status: ['switched','busy','changed','failed'][i] }));
  win.groups = [{ id: 'snapshot-2', rows: [rows[1]] }];
  await Promise.all([apply.click(), apply.click()]);
  const posts = () => win.calls.filter(c => c.init.method === 'POST');
  assert.deepEqual(posts().map(c => JSON.parse(c.init.body)), [{ id: group.id, action: 'apply' }]);
  for (const fragment of ['<alpha> — Upgraded','beta — Busy','gamma — Changed','delta — Upgrade failed']) {
    assert.ok(win.nodes().some(n => n.textContent.startsWith(fragment)));
  }
  win.results = [{ name: 'beta', status: 'dismissed' }];
  win.groups = [];
  await win.button('Dismiss offer').click();
  assert.deepEqual(JSON.parse(posts()[1].init.body), { id: 'snapshot-2', action: 'dismiss' });
  assert.ok(win.nodes().some(n => n.textContent === 'beta — Offer dismissed'));
  await win.button('Close results').click();
  assert.ok(win.document.body.firstChild.hidden);
});

test('authorization loss on refresh or answer clears offers and names', async () => {
  for (const answer of [false, true]) {
    const win = harness();
    win.groups = [group];
    await mountModelOfferGroups(win);
    win.status = 403;
    if (answer) await win.button('Upgrade all 4 agents').click();
    else await win.poll();
    assert.ok(win.document.body.firstChild.hidden);
    assert.equal(win.nodes().some(n => n.textContent.includes('alpha')), false);
  }
});

function placed(win) {
  const panel = win.document.body.firstChild;
  const bottom = /^max\((\d+)px,/.exec(panel.style.bottom);
  return { panel, bottom: bottom ? Number(bottom[1]) : null, max: parseFloat(panel.style.maxHeight) };
}
function withComposer(win, top = 700, innerHeight = 900) {
  win.innerHeight = innerHeight;
  const composer = { rect: { top, width: 600, height: 80, bottom: top + 80 }, getBoundingClientRect() { return this.rect; } };
  const bar = { getBoundingClientRect: () => ({ top: 0, bottom: 60, width: 800, height: 60 }) };
  win.document.querySelectorAll = sel => sel === '.input-area' ? [composer] : sel === '.main-header' ? [bar] : [];
  return composer;
}

test('the panel sits above the message box, also while the Dismiss status shows', async () => {
  const win = harness();
  withComposer(win);
  win.groups = [group];
  await mountModelOfferGroups(win);
  let p = placed(win);
  assert.equal(p.panel.hidden, false);
  assert.equal(p.bottom, 208);
  assert.ok(p.max <= 700 - 8 - 60 - 8);
  win.results = [{ name: 'beta', status: 'dismissed' }];
  win.groups = [];
  await win.button('Dismiss offer').click();
  p = placed(win);
  assert.equal(p.panel.hidden, false);
  assert.ok(win.nodes().some(n => n.textContent === 'beta — Offer dismissed'));
  assert.equal(p.bottom, 208);
  assert.ok(p.max <= 700 - 8 - 60 - 8);
});

test('placement follows window resize, visualViewport resize and composer size changes', async () => {
  const win = harness();
  const composer = withComposer(win);
  const listeners = {};
  win.addEventListener = (type, fn) => { listeners[type] = fn; };
  let vvFn;
  win.visualViewport = { addEventListener: (type, fn) => { if (type === 'resize') vvFn = fn; } };
  let observed;
  win.ResizeObserver = class { constructor(fn) { this.fn = fn; observed = this; } observe(n) { this.node = n; } unobserve() {} };
  win.groups = [group];
  await mountModelOfferGroups(win);
  assert.equal(placed(win).bottom, 208);
  assert.equal(observed.node, composer);
  win.innerHeight = 800;
  listeners.resize();
  assert.equal(placed(win).bottom, 108);
  composer.rect = { top: 600, width: 600, height: 200, bottom: 800 };
  observed.fn([]);
  assert.equal(placed(win).bottom, 208);
  win.innerHeight = 500;
  composer.rect = { top: 400, width: 600, height: 100, bottom: 500 };
  vvFn();
  assert.equal(placed(win).bottom, 108);
  assert.ok(placed(win).max >= 96);
});

test('a composer too close to the top keeps the 6rem floor and stays above the composer', async () => {
  const win = harness();
  withComposer(win, 120, 900);
  win.groups = [group];
  await mountModelOfferGroups(win);
  const p = placed(win);
  assert.equal(p.max, 96);
  assert.equal(p.bottom, 788);
});

test('without a visible composer the old bottom rule stays', async () => {
  const win = harness();
  win.innerHeight = 900;
  win.document.querySelectorAll = () => [{ getBoundingClientRect: () => ({ top: 0, width: 0, height: 0, bottom: 0 }) }];
  win.groups = [group];
  await mountModelOfferGroups(win);
  const panel = win.document.body.firstChild;
  assert.equal(panel.hidden, false);
  assert.match(panel.style.cssText, /bottom:max\(1rem,env\(safe-area-inset-bottom\)\)/);
  assert.equal(panel.style.bottom, 'max(1rem,env(safe-area-inset-bottom))');
});

// review r1: a chat opened after the panel appeared fires no resize event; the 500 ms interval re-places the panel
test('a composer that appears after the panel was shown (no resize event) is picked up by the 500 ms interval', async () => {
  const win = harness();
  win.innerHeight = 900;
  win.document.querySelectorAll = () => [];
  win.groups = [group];
  await mountModelOfferGroups(win);
  const panel = win.document.body.firstChild;
  assert.equal(panel.hidden, false);
  assert.equal(panel.style.bottom, 'max(1rem,env(safe-area-inset-bottom))', 'no composer yet: the old bottom rule');
  const tick = win.intervals.find(i => i.ms === 500);
  assert.ok(tick, 'a 500 ms interval is registered');
  assert.ok(win.intervals.indexOf(tick) < win.intervals.findIndex(i => i.ms === 60000), 'registered before the 60 s refresh');
  withComposer(win);   // the composer shows up: no resize event is fired
  assert.equal(panel.style.bottom, 'max(1rem,env(safe-area-inset-bottom))', 'nothing moves until the interval runs');
  tick.fn();
  assert.equal(placed(win).bottom, 208, 'now above the composer');
  assert.ok(placed(win).max <= 700 - 8 - 60 - 8);
  // a hidden panel is left alone
  panel.hidden = true;
  panel.style.bottom = 'x';
  tick.fn();
  assert.equal(panel.style.bottom, 'x');
});
