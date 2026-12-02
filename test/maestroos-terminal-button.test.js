'use strict';
// MaestroOS: "Open a terminal" in the expert / terminal instructions. The kiosk's browser sets data-maestroos-terminal="1" on
// <html> (possibly after the page's scripts ran) and opens a terminal when the page dispatches 'maestroos-open-terminal'.
// Covered here: welcome.html has no "For experts: use a terminal" sections (they are gone from the first-run page),
// the Claude notice and panel (lib/ui-claude-signin.js) and the Settings ChatGPT row (app.js). A small fake DOM; no request may be made by the button.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const LINE = 'A terminal opened over this screen. Type exit or press Alt+Home to come back.';

// ---- fake DOM: classes, attributes, events, one MutationObserver kind ----
class Node {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = []; this.parentNode = null; this.attrs = {}; this.listeners = {};
    this.className = ''; this.id = ''; this.hidden = false; this._text = ''; this.style = {};
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); if (this.onAttr) this.onAttr(k); }
  removeAttribute(k) { delete this.attrs[k]; if (this.onAttr) this.onAttr(k); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  click() { for (const f of (this.listeners.click || []).slice()) f({ preventDefault() {}, stopPropagation() {}, target: this }); }
  focus() {}
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v); }
  get classList() { const n = this; return { contains: (c) => n.className.split(/\s+/).includes(c) }; }
  all() { const out = []; const walk = (n) => { out.push(n); n.children.forEach(walk); }; walk(this); return out; }
  querySelectorAll(sel) {
    const parts = sel.split(',').map((s) => s.trim());
    const hit = (n) => parts.some((p) => p.startsWith('.') ? n.classList.contains(p.slice(1)) : n.tagName === p.replace(/\[.*\]/, '').toUpperCase());
    return this.all().filter((n) => n !== this && hit(n));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function makeEnv() {
  const html = new Node('html');
  const head = new Node('head');
  const body = new Node('body');
  html.appendChild(head); html.appendChild(body);
  const observers = [];
  html.onAttr = (k) => { for (const o of observers) if (!o.filter || o.filter.includes(k)) o.fn([{ type: 'attributes', attributeName: k }]); };
  const events = [];
  const docListeners = {};
  const document = {
    documentElement: html, head, body, activeElement: null,
    createElement: (t) => new Node(t),
    getElementById: (id) => html.all().find((n) => n.id === id) || null,
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener: (t, fn) => { (docListeners[t] = docListeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { docListeners[t] = (docListeners[t] || []).filter((f) => f !== fn); },
    dispatchEvent: (e) => { events.push(e.type); for (const f of (docListeners[e.type] || []).slice()) f(e); return true; },
  };
  class MutationObserver {
    constructor(fn) { this.fn = fn; }
    observe(target, opts) { assert.equal(target, html, 'watches <html>'); assert.ok(opts && opts.attributes); this.filter = opts.attributeFilter || null; observers.push(this); }
    disconnect() { const i = observers.indexOf(this); if (i >= 0) observers.splice(i, 1); }
  }
  class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  const requests = [];
  const fetch = async (url, init) => { requests.push(['fetch', url, init && init.method]); return { status: 200, ok: true, json: async () => ({}) }; };
  class XMLHttpRequest { open(m, u) { requests.push(['xhr', u, m]); } send() {} setRequestHeader() {} }
  return { html, body, document, MutationObserver, CustomEvent, fetch, XMLHttpRequest, events, requests, observers };
}
const allow = (env) => env.html.setAttribute('data-maestroos-terminal', '1');
const shown = (n) => { for (let x = n; x; x = x.parentNode) if (x.hidden) return false; return true; };

// ---- welcome.html: no terminal steps on the first-run page ----
const page = read('welcome.html');

test('welcome.html: no "For experts" terminal sections, no terminal buttons or lines, no check buttons', () => {
  assert.ok(!page.includes('For experts'), 'no "For experts" anywhere');
  assert.ok(!page.includes('so-hand'), 'no so-hand markup or CSS');
  assert.equal((page.match(/class="so-term"/g) || []).length, 0, 'no so-term boxes anywhere');
  assert.ok(!page.includes('Open a terminal'), 'no terminal button');
  assert.ok(!page.includes('so-termline'), 'no terminal line');
  assert.ok(!page.includes('mymaestro connect'), 'no connect command');
  assert.ok(!page.includes('install.sh'), 'no install command');
  assert.ok(!page.includes('id="claude-check"') && !page.includes('id="chatgpt-check"'), 'no Check buttons');
});

test('welcome.html: the page script keeps no maestroos-terminal code and still parses', () => {
  assert.ok(!page.includes('maestroosTerminal'), 'the function is gone from the page');
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length > 0, 'at least one inline script');
  for (const x of scripts) new Function(x[1]);
});

// ---- lib/ui-claude-signin.js (the Claude notice and panel, and the helper app.js uses) ----
function loadCS(env) {
  Object.assign(global, { document: env.document, MutationObserver: env.MutationObserver, CustomEvent: env.CustomEvent, XMLHttpRequest: env.XMLHttpRequest });
  delete require.cache[require.resolve('../lib/ui-claude-signin')];
  return require('../lib/ui-claude-signin');
}
const terms = (env) => env.html.querySelectorAll('.mos-term');
const termBtn = (box) => box.children.find((n) => n.tagName === 'BUTTON');
const termLine = (box) => box.children.find((n) => n.tagName === 'P');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('terminalButton(): hidden without the attribute, shown with it (at render or later), one watcher for every box', () => {
  const env = makeEnv();
  const CS = loadCS(env);
  assert.equal(typeof CS.terminalButton, 'function');
  const a = env.body.appendChild(CS.terminalButton());
  const b = env.body.appendChild(CS.terminalButton('st-test-btn'));
  assert.equal(termBtn(a).textContent, 'Open a terminal');
  assert.match(termBtn(b).className, /st-test-btn/, 'the caller\'s button style');
  assert.ok(a.hidden && b.hidden, 'hidden on a normal browser');
  termBtn(a).click();
  assert.deepEqual(env.events, [], 'a hidden button does nothing');
  allow(env);
  assert.ok(!a.hidden && !b.hidden, 'the attribute arriving later shows them');
  assert.equal(env.observers.length, 1, 'one observer');
  const c = CS.terminalButton();
  assert.equal(c.hidden, false, 'checked at render');
});

test('terminalButton(): a press dispatches maestroos-open-terminal once, shows the line, no fetch or XHR', () => {
  const env = makeEnv();
  allow(env);
  const CS = loadCS(env);
  global.fetch = env.fetch;
  const box = env.body.appendChild(CS.terminalButton());
  assert.equal(termLine(box).hidden, true);
  termBtn(box).click();
  assert.deepEqual(env.events, ['maestroos-open-terminal']);
  assert.equal(termLine(box).hidden, false);
  assert.equal(termLine(box).textContent, LINE);
  assert.deepEqual(env.requests, []);
});

async function noticeIn(env, me) {
  const CS = loadCS(env);
  // me null: your Maestro could not be reached (the notice still shows the terminal line)
  global.fetch = async (url, init) => { env.requests.push(['fetch', url, (init && init.method) || 'GET']); return me ? { status: 200, ok: true, json: async () => me } : { status: 500, ok: false, json: async () => ({}) }; };
  const host = env.body.appendChild(new Node('div'));
  const card = CS.notice(host, {});
  await sleep(10);
  return { CS, card };
}

test('the Claude notice: never shows the terminal line or button, with or without the attribute', async () => {
  for (const me of [{ canSignIn: true }, null, { canSignIn: false, adminName: 'sam' }]) {
    for (const attr of [false, true]) {
      const env = makeEnv();
      if (attr) allow(env);
      const { card } = await noticeIn(env, me);
      assert.doesNotMatch(card.textContent, /terminal|mymaestro connect/i, JSON.stringify(me));
      assert.equal(card.querySelectorAll('.mos-term').length, 0, 'no button in the notice (' + JSON.stringify(me) + ', attribute ' + attr + ')');
    }
  }
});

test('the Claude notice: with the attribute present nothing dispatches the terminal event; only the notice\'s own GET was made', async () => {
  const env = makeEnv();
  allow(env);
  const { card } = await noticeIn(env, { canSignIn: true });
  assert.equal(card.querySelectorAll('.mos-term').length, 0);
  assert.deepEqual(env.events, []);
  assert.ok(env.requests.every((r) => r[2] === 'GET'), 'only GETs');
});

test('the Claude panel: the refusal never names the terminal way, so there is no button', async () => {
  for (const [error, expect] of [['Sign in with an admin account in your browser to do this.', 0]]) {
    const env = makeEnv();
    allow(env);
    const CS = loadCS(env);
    global.fetch = async (url, init) => {
      env.requests.push(['fetch', url, (init && init.method) || 'GET']);
      if (!init || !init.method || init.method === 'GET') return { status: 200, ok: true, json: async () => ({ canSignIn: true, attempt: { state: 'idle' } }) };
      return { status: 403, ok: false, json: async () => ({ ok: false, error }) };
    };
    CS.openPanel({});
    await sleep(20);
    const boxes = terms(env);
    assert.equal(boxes.length, expect, error);
    if (expect) {
      const before = env.requests.length;
      termBtn(boxes[0]).click();
      assert.deepEqual(env.events, ['maestroos-open-terminal']);
      assert.equal(termLine(boxes[0]).hidden, false);
      assert.equal(env.requests.length, before);
    }
    CS._reset();
  }
});

// ---- app.js: Settings, LLM Providers, ChatGPT subscription ----
test('app.js: the Settings ChatGPT row has a Sign in to ChatGPT button and no terminal hint or terminal button', () => {
  const app = read('app.js');
  const i = app.indexOf("Press Sign in to ChatGPT; the sign-in page asks you to enter a code.</div>`;");
  assert.ok(i > 0);
  const rowHtml = app.slice(i - 700, i + 700);
  assert.ok(rowHtml.includes('id="st-chatgpt-signin"'));
  assert.ok(!rowHtml.includes('st-chatgpt-term') && !rowHtml.includes('terminalButton') && !rowHtml.includes('mymaestro connect chatgpt'), 'no terminal in the row');
  // the helper is on the page that runs app.js
  assert.ok(read('index.html').includes('<script src="/ui-claude-signin.js"></script>'));
  // and it, too, follows the attribute and the event (run through the helper with the row's style)
  const env = makeEnv();
  const CS = loadCS(env);
  const row = env.body.appendChild(new Node('div')); row.id = 'st-chatgpt-term';
  const box = row.appendChild(CS.terminalButton('st-test-btn'));
  assert.equal(shown(box), false);
  allow(env);
  termBtn(box).click();
  assert.deepEqual(env.events, ['maestroos-open-terminal']);
  assert.equal(termLine(box).textContent, LINE);
  assert.deepEqual(env.requests, []);
});
