'use strict';
// The desktop Security dialog and the phone Security sheet offer "Skip for now" to an admin while two-factor is required, with the
// one warning from lib/ui-twofactor.js; both pages show the reminder bar when /api/me says twoFactorReminder. Source-level, offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const app = read('app.js');
const mobile = read('mobile.js');
const index = read('index.html');
const mobileHtml = read('mobile.html');
const TF = require('../lib/ui-twofactor.js');

// The source of one top-level-ish function (balanced braces from its head).
function fnSource(src, name) {
  const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
  assert.ok(m, `${name} exists`);
  let i = src.indexOf('{', m.index), depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(m.index, j + 1);
  }
  throw new Error(`${name} not closed`);
}
const load = (src, name) => vm.runInNewContext(`(${fnSource(src, name)})`);

test('both pages load /ui-twofactor.js', () => {
  assert.match(index, /<script src="\/ui-twofactor\.js"><\/script>/);
  assert.match(mobileHtml, /<script src="\/ui-twofactor\.js"><\/script>/);
  assert.ok(index.indexOf('/ui-twofactor.js') < index.indexOf('<script src="app.js">'), 'before app.js');
  assert.ok(mobileHtml.indexOf('/ui-twofactor.js') < mobileHtml.indexOf('<script src="mobile.js">'), 'before mobile.js');
});

test('the skip and reminder words come from hubTwoFactor.TEXT, none is written in app.js or mobile.js', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mobile]]) {
    assert.ok(src.includes('window.hubTwoFactor'), `${name} reads window.hubTwoFactor`);
    for (const k of ['recommended', 'skipForNow', 'skipFailed', 'remindText', 'remindSetUp', 'remindLater', 'remindLaterLabel']) {
      assert.ok(src.includes(`TEXT.${k}`), `${name} uses TEXT.${k}`);
    }
    assert.ok(src.includes('buildWarning(document'), `${name} builds the warning with buildWarning`);
    for (const line of TF.TEXT.warnBody) assert.ok(!src.includes(line), `${name} does not write: ${line}`);
    for (const k of ['skipAnyway', 'warnTitle', 'skipFailed', 'remindText', 'remindSetUp', 'remindLaterLabel', 'skipForNow', 'recommended']) {
      assert.ok(!src.includes(`'${TF.TEXT[k]}'`) && !src.includes(`"${TF.TEXT[k]}"`) && !src.includes(`>${TF.TEXT[k]}<`), `${name} does not write ${k}`);
    }
    assert.ok(!src.includes('Skip anyway'), `${name} has no "Skip anyway"`);
  }
});

test('both pages post the skip with confirm:true and the dismiss', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mobile]]) {
    assert.match(src, /'\/api\/security\/admin-2fa\/skip', \{ method: 'POST'/, `${name} skip`);
    assert.match(src, /const payload = \{ confirm: true \};/, `${name} skip sends confirm:true`);
    assert.ok(src.includes('/api/security/2fa-reminder/dismiss'), `${name} dismiss`);
    assert.match(src, /later\.setAttribute\('aria-label', tf\.TEXT\.remindLaterLabel\)/, `${name} Not now label`);
  }
});

test('the Skip button is only for an admin without two-factor while it is required', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mobile]]) {
    const offered = load(src, 'twoFactorSkipOffered');
    const user = (totp) => ({ totpEnabled: totp });
    assert.strictEqual(offered({ isAdmin: true, user: user(false) }), true, name);
    assert.strictEqual(offered({ isAdmin: true, user: user(false), admin2faRequired: true }), true, name);
    assert.strictEqual(offered({ isAdmin: true, user: user(false), admin2faRequired: false }), false, `${name}: not required any more`);
    assert.strictEqual(offered({ isAdmin: true, user: user(true) }), false, `${name}: already has two-factor`);
    assert.strictEqual(offered({ isAdmin: false, user: user(false) }), false, `${name}: a member`);
    assert.strictEqual(offered(null), false);
    // paintTwoFactor only adds it through that decision
    assert.match(fnSource(src, 'paintTwoFactor'), /twoFactorSkipOffered\(/, name);
  }
});

test('the reminder shows only when me.twoFactorReminder is true', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mobile]]) {
    const shows = load(src, 'twoFactorReminderShows');
    assert.strictEqual(shows({ twoFactorReminder: true }), true, name);
    assert.strictEqual(shows({ twoFactorReminder: false }), false, name);
    assert.strictEqual(shows({ isAdmin: true, admin2faRequired: true }), false, name);
    assert.strictEqual(shows(null), false, name);
    assert.match(fnSource(src, 'paintTwoFactorReminder'), /twoFactorReminderShows\(/, name);
  }
});

test('the reminder is built with textContent, never innerHTML', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mobile]]) {
    const f = fnSource(src, 'paintTwoFactorReminder');
    assert.ok(!f.includes('innerHTML'), name);
    assert.ok(f.includes('textContent = tf.TEXT.remindText'), name);
    assert.ok(f.includes("'mm-2fa-reminder'"), name);
  }
  assert.ok(!fnSource(app, 'twoFactorShowWarning').includes('innerHTML'));
  assert.ok(!fnSource(mobile, 'twoFactorShowWarning').includes('innerHTML'));
});

test('desktop: the bar is in the banner stack, set up opens the dialog and starts setup', () => {
  assert.match(fnSource(app, 'layoutBanners'), /'mm-2fa-reminder'/);
  assert.match(fnSource(app, 'paintTwoFactorReminder'), /openSecurityDialog\(\); beginTwoFactor\(\)/);
  assert.match(fnSource(app, 'loadMe'), /paintTwoFactorReminder\(\)/);
  assert.match(fnSource(app, 'skipTwoFactor'), /renderUserChip\(\)/);   // the account-menu note and lock follow admin2faRequired
  assert.ok(app.includes('if (t.security) openSecurityDialog();'), 'the /?security=1 deep link still opens the dialog');
});

test('phone: the bar sits by #review-banner, set up opens the sheet, the deep link still opens it', () => {
  const f = fnSource(mobile, 'paintTwoFactorReminder');
  assert.ok(f.includes("$('review-banner')"));
  assert.match(f, /openSecuritySheet\(\); beginTwoFactor\(\)/);
  assert.match(fnSource(mobile, 'loadMe'), /paintTwoFactorReminder\(\)/);
  assert.match(fnSource(mobile, 'skipTwoFactor'), /applyMultiUserNote\(\)/);
  assert.ok(mobile.includes("get('security') === '1') openSecuritySheet()"));
});

test('Simple mode does not hide the reminder bar on either page', () => {
  const rules = (html) => html.split('\n').filter((l) => /html\.mm-simple/.test(l) && /display:\s*none|visibility:\s*hidden/.test(l)).join('\n');
  for (const [name, html] of [['index.html', index], ['mobile.html', mobileHtml]]) {
    const hide = rules(html);
    assert.ok(!hide.includes('mm-2fa-reminder'), `${name}: no Simple rule hides it`);
    assert.ok(!hide.includes('tf-remind'), `${name}`);
    assert.ok(html.includes('#mm-2fa-reminder'), `${name}: it has its own style`);
  }
  // it is not a class Simple hides
  const bar = fnSource(app, 'paintTwoFactorReminder') + fnSource(mobile, 'paintTwoFactorReminder');
  assert.ok(!/system-notice|auto-notice|className = '[^']*notice/.test(bar));
  // the only rules that may hide it are scoped to an open Settings (html.mm-settings-open) or the phone settings frame
  // (html.mm-settings-only), where Settings already says the same thing; never Simple mode
  const hides = (index + mobileHtml).replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]*#mm-2fa-reminder[^{]*\{[^}]*(?:display:\s*none|visibility:\s*hidden)[^}]*\}/g) || [];
  assert.ok(hides.some((r) => /visibility:\s*hidden/.test(r)), 'Settings steps the bar aside with visibility:hidden');
  for (const rule of hides) {
    const selectors = rule.slice(0, rule.indexOf('{')).split(',').map(x => x.trim()).filter(Boolean);
    assert.ok(selectors.every(x => /^html\.mm-settings-(open|only) #mm-2fa-reminder$/.test(x)), `only a Settings-scoped rule hides the bar: ${rule.trim()}`);
  }
});

test('sw.js is bumped to hub-mobile-v151', () => {
  assert.match(read('sw.js'), /const VERSION = 'hub-mobile-v151';/);
});

test('app.js and mobile.js decide the skip with hubTwoFactor.skipOutcome, ask for the password and send it when given', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mobile]]) {
    assert.match(src, /tf\.skipOutcome\(status, data\)/, `${name}: uses skipOutcome`);
    assert.match(src, /outcome\.kind === 'password'[^\n]*askPassword\(outcome\.why\)/, `${name}: asks for the password`);
    assert.match(src, /typeof password === 'string'\) payload\.password = password/, `${name}: sends the password when given`);
    assert.match(src, /onSkip: \(password\) => skipTwoFactor\(password\)/, `${name}: passes the typed password on`);
  }
});

test('desktop and phone style the password field; the phone input is 16px so iOS does not zoom', () => {
  assert.match(index, /\.security-modal \.tf-password input \{[^}]*width: 100%/);
  assert.match(mobileHtml, /#security-sheet \.tf-password input \{[^}]*width: 100%[^}]*font-size: 16px/);
});

test('mobile.html: the reminder bar is one short line with both buttons on one row beneath it', () => {
  const bar = mobileHtml.match(/#mm-2fa-reminder \{[^}]*\}/)[0];
  assert.match(bar, /display: grid/);
  assert.match(bar, /grid-template-columns: 1fr 1fr/);
  assert.match(mobileHtml, /#mm-2fa-reminder \.tf-remind-text \{[^}]*grid-column: 1 \/ -1/);
});
