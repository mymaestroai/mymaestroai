'use strict';
// After a restart lost the answer to "Create account" and the account exists but this browser is not signed in, the step keeps
// only its heading, the one sentence and one Sign in button: no form and no second "Create account" (welcome.html showSignInOnly).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'welcome.html'), 'utf8');

function fnSource(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} is in welcome.html`);
  let depth = 0;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error('unbalanced');
}

function el(tag, id) {
  const e = { tagName: tag.toUpperCase(), id: id || '', hidden: false, className: '', textContent: '', children: [], parent: null, listeners: {} };
  e.closest = (sel) => { let p = e.parent; while (p) { if (p.tagName.toLowerCase() === sel) return p; p = p.parent; } return null; };
  e.querySelector = (sel) => e.children.find((c) => c.tagName.toLowerCase() === sel) || null;
  e.after = (n) => { const sib = e.parent.children; sib.splice(sib.indexOf(e) + 1, 0, n); n.parent = e.parent; };
  e.addEventListener = (t, f) => { e.listeners[t] = f; };
  return e;
}

function page() {
  const sec = el('section', 's-account');
  const kids = [el('h2'), el('p'), el('form', 'f-account'), el('div', 'account-msg'), el('p')];
  kids[0].textContent = 'Create your account';
  for (const k of kids) { k.parent = sec; sec.children.push(k); }
  const all = () => { const out = []; const walk = (n) => { out.push(n); n.children.forEach(walk); }; walk(sec); return out; };
  const loc = { href: '/welcome' };
  const ctx = {
    $: (id) => all().find((n) => n.id === id) || null,
    document: { createElement: (t) => el(t) },
    RW: { SIGNIN_SENTENCE: 'Your account was created just before your Maestro restarted. Sign in to carry on.' },
    location: loc, encodeURIComponent,
  };
  vm.createContext(ctx);
  vm.runInContext(fnSource('showSignInOnly'), ctx);
  return { sec, kids, ctx, loc };
}

test('showSignInOnly: the form, the explanation and the restore link are hidden; the heading, the sentence and one Sign in button stay', () => {
  const { sec, kids, ctx, loc } = page();
  ctx.showSignInOnly('account-msg');
  const [h2, sub, form, msg, hint] = kids;
  assert.equal(form.hidden, true, 'no second "Create account"');
  assert.equal(sub.hidden, true);
  assert.equal(hint.hidden, true);
  assert.equal(h2.hidden, false);
  assert.equal(h2.textContent, 'Your account is ready');
  assert.equal(msg.hidden, false);
  assert.equal(msg.className, 'msg on warn');
  assert.equal(msg.textContent, 'Your account was created just before your Maestro restarted. Sign in to carry on.');
  const buttons = sec.children.filter((c) => c.tagName === 'BUTTON');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, 'Sign in');
  assert.equal(buttons[0].className, 'primary');
  buttons[0].listeners.click();
  assert.equal(loc.href, '/login?next=%2Fwelcome');
  // a second call does not add a second button
  ctx.showSignInOnly('account-msg');
  assert.equal(sec.children.filter((c) => c.tagName === 'BUTTON').length, 1);
});

test('both places that learn "account there, not signed in" use showSignInOnly (no sentence with an inline link and the form left open)', () => {
  assert.equal((html.match(/showSignInOnly\('account-msg'\)/g) || []).length, 1, 'the lost-answer path of Create account');
  assert.ok(/showSignInOnly\(msgId\);\s*\n\s*return true;/.test(html), 'settledAfterResend');
  assert.ok(!/RW\.SIGNIN_SENTENCE \+ ' '/.test(html), 'the old sentence-plus-link form is gone');
  assert.ok(/section > \[hidden\] \{ display: none !important; \}/.test(html), 'hidden children stay hidden whatever their own display rule');
});
