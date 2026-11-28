'use strict';
// Two-factor offer + skip warning: the shared words (lib/ui-twofactor.js) and the two pages that use them
// (welcome.html first run, login.html admin invite). Source-string tests plus buildWarning on a tiny fake document.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const tf = require('../lib/ui-twofactor.js');
const welcome = read('welcome.html');
const login = read('login.html');

class El {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.textContent = ''; this.className = ''; this.id = ''; this.focused = false; }
  setAttribute(k, v) { this.attrs[k] = v; }
  appendChild(c) { this.children.push(c); return c; }
  addEventListener(t, f) { this.listeners[t] = f; }
  focus() { this.focused = true; }
  fire(t, ev) { return this.listeners[t](ev); }
  all(tag) { return [this, ...this.children.flatMap(c => c.all(tag))].filter(e => e.tag === tag); }
}
const fakeDoc = { createElement: (t) => new El(t) };

test('TEXT has every string the screens use', () => {
  for (const k of ['recommended', 'offer', 'setUp', 'skipForNow', 'warnTitle', 'skipAnyway', 'skipFailed', 'remindText', 'remindSetUp', 'remindLater', 'remindLaterLabel']) {
    assert.equal(typeof tf.TEXT[k], 'string', k); assert.ok(tf.TEXT[k].length > 0, k);
  }
  assert.equal(tf.TEXT.warnBody.length, 5);
});

test('buildWarning: alert dialog, title, five paragraphs, Set it up then Skip anyway', () => {
  const calls = [];
  const box = tf.buildWarning(fakeDoc, { onSetup: () => calls.push('setup'), onSkip: () => calls.push('skip') });
  assert.equal(box.attrs.role, 'alertdialog');
  assert.ok(box.attrs['aria-labelledby'] && box.attrs['aria-describedby']);
  assert.equal(box.all('h2')[0].textContent, tf.TEXT.warnTitle);
  assert.deepEqual(box.all('p').map(p => p.textContent), tf.TEXT.warnBody);
  const buttons = box.all('button');
  assert.deepEqual(buttons.map(b => b.textContent), [tf.TEXT.setUp, tf.TEXT.skipAnyway]);
  assert.match(buttons[0].className, /primary/);
  box.focusFirst(); assert.ok(buttons[0].focused && !buttons[1].focused, 'Set it up is focused first');
  buttons[0].fire('click'); buttons[1].fire('click');
  let prevented = false;
  box.fire('keydown', { key: 'Escape', preventDefault() { prevented = true; } });
  box.fire('keydown', { key: 'a', preventDefault() {} });
  assert.deepEqual(calls, ['setup', 'skip', 'setup']);
  assert.ok(prevented);
});

for (const [name, page] of [['welcome.html', welcome], ['login.html', login]]) {
  test(`${name}: loads the shared words, writes none of its own, skips with confirm`, () => {
    assert.ok(page.includes('<script src="/ui-twofactor.js"></script>'));
    assert.match(page, /window\.hubTwoFactor/);
    assert.match(page, /TF\.TEXT\.skipForNow|TF\.TEXT\.recommended/);
    assert.match(page, /TF\.buildWarning\(document, \{ onSetup/);
    assert.match(page, /TF\.TEXT\.skipFailed/);
    assert.match(page, /'\/api\/security\/admin-2fa\/skip', \{ confirm: true \}/);
    assert.ok(!page.includes(tf.TEXT.skipAnyway), 'no hard-coded Skip anyway');
    assert.ok(!page.includes(tf.TEXT.skipFailed), 'no hard-coded failure text');
    assert.ok(!page.includes(tf.TEXT.offer), 'no hard-coded offer text');
    for (const line of tf.TEXT.warnBody) assert.ok(!page.includes(line), `warning sentence not in the page: ${line}`);
    assert.ok(!page.includes(tf.TEXT.warnTitle), 'no hard-coded warning title');
  });
}

test('welcome.html: reload only enrols while two-factor is required; skip continues like the recovery codes', () => {
  assert.match(welcome, /if \(!state\.totp && state\.admin2faRequired !== false\) return startTotp\(\);/);
  assert.match(welcome, /id="s-totp-skip"/);
  assert.match(welcome, /onSetup: backToTotp, onSkip: skipTotp/);
  assert.match(welcome, /box\.focusFirst\(\)/);
  assert.match(welcome, /if \(res\.status !== 200\) return say\('totp-skip-msg', TF\.TEXT\.skipFailed, 'warn'\);/);
  assert.equal((welcome.match(/innerHTML\s*=/g) || []).length, 2, 'innerHTML stays at the spinner and the QR');
});

test('login.html: an admin invitee is offered two-factor; skip goes on to the destination', () => {
  assert.match(login, /if \(res\.body\.needsTotpEnrol \|\| res\.body\.offerTotpEnrol\) \{ tfAlreadyOptional = res\.body\.needsTotpEnrol !== true; showTwoFactorOffer\(\); return; \}/, 'every new admin without two-factor is offered it, also once it is optional');
  assert.match(login, /buildWarning\(document, \{ onSetup: goSetUp, onSkip: skipTwoFactor, alreadyOptional: tfAlreadyOptional \}\)/);
  assert.match(login, /if \(tfAlreadyOptional\) \{ location\.href = destination\(\); return; \}/, 'nothing to change when it is already optional');
  assert.ok(!login.includes("needsTotpEnrol ? '/?security=1'"));
  assert.match(login, /function goSetUp\(\) \{ location\.href = '\/\?security=1'; \}/);
  assert.match(login, /if \(res\.status === 200\) \{ location\.href = destination\(\); return; \}/);
  assert.match(login, /id="f-invite"/);
  assert.match(login, /box\.focusFirst\(\)/);
  assert.equal((login.match(/innerHTML\s*=/g) || []).length, 0);
});

test('buildWarning alreadyOptional leaves out only the line that skipping makes it optional', () => {
  const box = tf.buildWarning(fakeDoc, { alreadyOptional: true });
  const lines = box.all('p').map(p => p.textContent);
  assert.equal(lines.length, 4);
  assert.ok(!lines.some(l => /optional for every admin/.test(l)));
  assert.deepEqual(lines, tf.TEXT.warnBody.filter((_, i) => i !== 2));
  assert.deepEqual(tf.buildWarning(fakeDoc, {}).all('p').map(p => p.textContent), tf.TEXT.warnBody, 'the default keeps every line');
});

test('the Security box says "Required for admins." only while two-factor is required (desktop and phone)', () => {
  const app = read('app.js'); const mobile = read('mobile.js');
  assert.ok(app.includes("${me.isAdmin && me.admin2faRequired !== false ? 'Required for admins.' : 'Adds a 6-digit code from an authenticator app at sign-in.'}"));
  assert.ok(mobile.includes("${hubMe.isAdmin && hubMe.admin2faRequired !== false ? 'Required for admins.' : 'Adds a 6-digit code from an authenticator app at sign-in.'}"));
  assert.ok(!/\$\{(me|hubMe)\.isAdmin \? 'Required for admins\.'/.test(app + mobile));
});
