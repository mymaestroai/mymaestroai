'use strict';
// A fake <dialog> for the Build team question (app.js / mobile.js buildTeamAsk): it keeps the listeners the page adds, counts showModal,
// knows its text and its two buttons (desktop classes .bt-ask-*, phone ids #build-team-ask-*), and presses them like a person.
// opts.auto: 'yes' | 'no' answers every question as soon as it opens (for tests that only care about what follows).
function fakeAskDialog(opts) {
  const o = opts || {};
  const btn = (yes) => ({ id: yes ? 'build-team-ask-yes' : 'build-team-ask-no', dataset: { btAsk: yes ? 'yes' : 'no' }, focused: 0, focus() { this.focused++; d.focusedOn = yes ? 'yes' : 'no'; } });
  const text = { textContent: '' };
  const no = btn(false), yes = btn(true);
  const d = {
    open: false, opens: 0, closes: 0, listeners: {}, attrs: {}, id: '', className: '', innerHTML: '', focusedOn: null, auto: o.auto || null,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); },
    querySelector(sel) {
      if (sel === '.bt-ask-text' || sel === '#build-team-ask-text') return text;
      if (sel === '.bt-ask-no' || sel === '#build-team-ask-no') return no;
      if (sel === '.bt-ask-yes' || sel === '#build-team-ask-yes') return yes;
      return null;
    },
    showModal() {
      if (this.open) throw new Error('showModal on an open dialog');   // the real one throws too
      this.open = true; this.opens++;
      if (this.auto) { const a = this.auto; Promise.resolve().then(() => this.press(a)); }
    },
    close() { if (!this.open) return; this.open = false; this.closes++; },
    fire(type, ev) { for (const f of this.listeners[type] || []) f(ev); },
    // a press on a button ('yes' | 'no'), Escape ('escape') or a click outside the box ('outside')
    press(which) {
      if (which === 'escape') { this.fire('cancel', { preventDefault() {} }); return; }
      if (which === 'outside') { this.fire('click', { target: Object.assign(d, { closest: () => null }), clientX: 1, clientY: 1 }); return; }
      const b = which === 'yes' ? yes : no;
      this.fire('click', { target: { closest: () => b } });
    },
    text: () => text.textContent,
    buttonsHtml: () => d.innerHTML,
    getBoundingClientRect: () => ({ left: 100, right: 400, top: 100, bottom: 300 }),
  };
  return d;
}
module.exports = { fakeAskDialog };
