'use strict';
// A small stand-in DOM for tests of page code that keeps scroll positions: elements with classes, children, dataset,
// a tiny HTML parser for innerHTML, and scrolling boxes that behave as a browser's do where it matters here:
//  - scrollTop is clamped to [0, scrollHeight - clientHeight];
//  - taking an element out of its parent (innerHTML rewrite, move) resets its scrollTop (and its descendants') to 0;
//  - a body (class rs-body, rsn-full-body, rsn-body, rsn-sheet-body, ts-body) has clientHeight = its `h` (200) and scrollHeight = max(h, its text length).
// Scroll events are not raised by themselves: a test calls fire('scroll', el) the way the browser would after a reader's
// scroll (and may call it after the page's own writes, which the page must tell apart from the reader's).
class N {
  constructor(doc, tag = 'div') {
    this.doc = doc; this.tag = tag; this.cls = new Set(); this.children = []; this.parent = null; this.dataset = {};
    this.attrs = {}; this.style = {}; this.hidden = false; this._text = ''; this._top = 0; this.h = 200; this.handlers = {};
    this.id = ''; this.title = '';
  }
  get classList() {
    const s = this.cls, me = this;
    return {
      add: (...c) => c.forEach(x => s.add(x)), remove: (...c) => c.forEach(x => s.delete(x)), contains: (c) => s.has(c),
      toggle: (c, force) => { const on = force === undefined ? !s.has(c) : !!force; if (on) s.add(c); else s.delete(c); return on; },
      get length() { return s.size; }, _me: me,
    };
  }
  set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.cls].join(' '); }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this._detachAll(); this._text = String(v); }
  _detachAll() { for (const c of this.children) { c.parent = null; c._reset(); } this.children = []; this._text = ''; }
  _reset() { this._top = 0; this.children.forEach(c => c._reset()); }
  get scroller() { return /(^| )(rs-body|rsn-full-body|rsn-body|rsn-sheet-body|ts-body)( |$)/.test(this.className); }
  get clientHeight() { return this.scroller ? this.h : 0; }
  get scrollHeight() { return this.scroller ? Math.max(this.h, this.textContent.length) : 0; }
  get scrollTop() { return this._top; }
  set scrollTop(v) { this._top = Math.max(0, Math.min(Number(v), Math.max(0, this.scrollHeight - this.clientHeight))); }
  set innerHTML(html) { this._detachAll(); parseInto(this, String(html)); }
  get innerHTML() { return ''; }
  get firstChild() { return this.children[0] || null; }
  get parentElement() { return this.parent; }
  get parentNode() { return this.parent; }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n === this.doc.body || n === this.doc.root; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = v; if (k === 'hidden') this.hidden = true; }
  getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; }
  focus() { this.doc.activeElement = this; }
  addEventListener(t, fn) { (this.handlers[t] = this.handlers[t] || []).push(fn); }
  removeEventListener() {}
  _unlink() { if (this.parent) { this.parent.children = this.parent.children.filter(k => k !== this); this.parent = null; this._reset(); } }
  appendChild(k) { k._unlink(); k.parent = this; this.children.push(k); return k; }
  insertBefore(k, ref) {
    k._unlink(); k.parent = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(k); else this.children.splice(i, 0, k);
    return k;
  }
  after(k) { const p = this.parent; k._unlink(); k.parent = p; p.children.splice(p.children.indexOf(this) + 1, 0, k); }
  remove() { this._unlink(); }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  matches(sel) {
    return sel.split(',').map(s => s.trim()).some(s => {
      s = s.replace(/^:scope\s*>\s*/, '');
      if (s.startsWith('#')) return this.id === s.slice(1);
      const m = s.match(/^([a-z]+)?((?:\.[\w-]+)*)$/i);
      if (!m) return false;
      if (m[1] && m[1] !== this.tag) return false;
      return (m[2] || '').split('.').filter(Boolean).every(c => this.cls.has(c));
    });
  }
  closest(sel) { for (let n = this; n; n = n.parent) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) {
    const out = [];
    const direct = /^:scope\s*>/.test(sel.trim());
    const walk = (n, depth) => { for (const k of n.children) { if ((!direct || depth === 0) && k.matches(sel)) out.push(k); if (!direct) walk(k, depth + 1); } };
    walk(this, 0);
    return out;
  }
  querySelector(sel) {
    const parts = sel.split(',').map(s => s.trim());
    for (const p of parts) { const r = this.querySelectorAll(p)[0]; if (r) return r; }
    return null;
  }
}
// <tag class="a b" attr="v" hidden>text<child></child></tag>
function parseInto(root, html) {
  const re = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  const stack = [root];
  let m;
  while ((m = re.exec(html))) {
    const cur = stack[stack.length - 1];
    if (m[4] !== undefined) { cur._text += m[4]; continue; }
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const el = new N(root.doc, m[2].toLowerCase());
    const attrs = m[3];
    for (const a of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      if (a[2] === undefined) { if (a[1] === 'hidden') el.hidden = true; else el.attrs[a[1]] = ''; continue; }
      if (a[1] === 'class') el.className = a[2]; else if (a[1] === 'id') el.id = a[2]; else el.attrs[a[1]] = a[2];
    }
    cur.appendChild(el);
    if (!/^(br|img|input)$/.test(el.tag)) stack.push(el);
  }
}
function makeDoc() {
  const doc = { listeners: {}, activeElement: null };
  doc.root = new N(doc, 'div'); doc.body = doc.root; doc.root.id = 'body';
  doc.ids = new Map();
  doc.createElement = (tag) => new N(doc, tag);
  doc.getElementById = (id) => { const f = (n) => { if (n.id === id) return n; for (const k of n.children) { const r = f(k); if (r) return r; } return null; }; return f(doc.root); };
  doc.addEventListener = (t, fn) => { (doc.listeners[t] = doc.listeners[t] || []).push(fn); };
  doc.querySelector = (sel) => doc.root.querySelector(sel);
  // The browser's way: a scroll event goes to the page's capturing 'scroll' listeners; a click goes up the tree.
  doc.fire = (type, target, extra = {}) => {
    const e = { type, target, preventDefault() {}, stopPropagation() { this.stopped = true; }, ...extra };
    if (type === 'click') { for (let n = target; n && !e.stopped; n = n.parent) (n.handlers.click || []).forEach(f => f(e)); }
    if (!e.stopped) (doc.listeners[type] || []).forEach(f => f(e));
    return e;
  };
  return doc;
}
// A scrolling body of height h inside `parent`.
function scroller(doc, parent, cls, h) {
  const n = new N(doc); n.className = cls; n.h = h; if (parent) parent.appendChild(n); return n;
}
module.exports = { N, makeDoc, scroller };
