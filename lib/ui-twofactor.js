/**
 * ui-twofactor.js — the words and the one warning for skipping two-factor sign-in, shared by every page that offers it
 * (welcome.html first-run setup, login.html admin invite, the desktop Security dialog, the phone Security sheet, and the
 * reminder bar on both), so every screen says exactly the same thing.
 *
 *   TEXT                      every string the screens show (see below); pages never write their own variant
 *   buildWarning(doc, { onSetup, onSkip })
 *                             -> an element (role="alertdialog", aria-labelledby/-describedby) holding the warning: title, the
 *                                paragraphs, "Set it up" (primary, focused first) and "Skip anyway". Built with textContent only
 *                                (never innerHTML). onSetup() / onSkip(password) are called on the buttons; Escape counts as "Set it
 *                                up". box.askPassword(why) shows a password field (an account older than an hour skips with its
 *                                password); onSkip then gets what was typed.
 *   skipOutcome(status, body) -> { kind: 'ok' | 'password' (with why) | 'failed' }: what a page does with the skip answer
 *   REMIND_DAYS               30: a dismissed reminder comes back after this many days (the server decides; see /api/me)
 *
 * Public (served before sign-in): login.html and welcome.html load it (lib/static-files ALIASES, lib/access PUBLIC_EXACT).
 * Browser: window.hubTwoFactor. Node: module.exports (tests).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.hubTwoFactor = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const TEXT = Object.freeze({
    recommended: 'Recommended',
    offer: 'Two-factor asks for a 6-digit code from an authenticator app on your phone when you sign in.',
    setUp: 'Set it up',
    skipForNow: 'Skip for now',
    warnTitle: 'Skip two-factor?',
    warnBody: [
      'Two-factor means a stolen or guessed password is not enough to sign in.',
      'Without it, anyone who learns your password can sign in and control your agents, their keys and any money tools you connect.',
      'Skipping makes two-factor optional for every admin on this Maestro.',
      'Opening your Maestro to other devices on your network still needs an admin with two-factor.',
      'You can turn it on any time from Security in your account menu.',
    ],
    skipAnyway: 'Skip anyway',
    skipFailed: 'Two-factor could not be skipped. Try again, or set it up now.',
    passwordAsk: 'Type your password to skip two-factor.',
    passwordLabel: 'Password',
    passwordWrong: 'That password is not right.',
    passwordLocked: 'Too many tries. Wait a few minutes, then try again.',
    remindText: 'Your account has no two-factor sign-in yet.',
    remindSetUp: 'Set up two-factor',
    remindLater: 'Not now',
    remindLaterLabel: 'Not now: remind me in 30 days',
  });

  const REMIND_DAYS = 30;

  let seq = 0;
  const OPTIONAL_LINE = 2;   // TEXT.warnBody[2]: 'Skipping makes two-factor optional for every admin on this Maestro.'
  function buildWarning(doc, { onSetup, onSkip, alreadyOptional = false } = {}) {
    const id = `tf-warn-${++seq}`;
    const box = doc.createElement('div');
    box.className = 'tf-warning';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', `${id}-title`);
    box.setAttribute('aria-describedby', `${id}-body`);
    const h = doc.createElement('h2');
    h.id = `${id}-title`;
    h.textContent = TEXT.warnTitle;
    box.appendChild(h);
    const body = doc.createElement('div');
    body.id = `${id}-body`;
    // alreadyOptional: two-factor is already optional on this Maestro, so the line saying skipping makes it optional is left out
    TEXT.warnBody.forEach((line, i) => {
      if (alreadyOptional && i === OPTIONAL_LINE) return;
      const p = doc.createElement('p'); p.textContent = line; body.appendChild(p);
    });
    box.appendChild(body);
    const row = doc.createElement('div');
    row.className = 'tf-warning-buttons';
    const setup = doc.createElement('button');
    setup.type = 'button'; setup.className = 'primary tf-setup'; setup.textContent = TEXT.setUp;
    const skip = doc.createElement('button');
    skip.type = 'button'; skip.className = 'secondary tf-skip'; skip.textContent = TEXT.skipAnyway;
    // The password step, shown only when the hub asks for it (askPassword): an account older than an hour skips with its password.
    const pwWrap = doc.createElement('div');
    pwWrap.className = 'tf-password';
    pwWrap.hidden = true;
    const pwMsg = doc.createElement('div');
    pwMsg.id = `${id}-pw-msg`;
    pwMsg.setAttribute('aria-live', 'polite');
    const pwLabel = doc.createElement('label');
    pwLabel.textContent = TEXT.passwordLabel;
    const pw = doc.createElement('input');
    pw.type = 'password'; pw.id = `${id}-pw`; pw.autocomplete = 'current-password';
    pw.setAttribute('data-eye', '');   // a typed password: the pages' password-eye.js adds its show/hide eye (it watches for new inputs)
    pwLabel.setAttribute('for', pw.id);
    pwWrap.appendChild(pwMsg); pwWrap.appendChild(pwLabel); pwWrap.appendChild(pw);
    const skipNow = () => { if (typeof onSkip === 'function') onSkip(pwWrap.hidden ? undefined : String(pw.value || '')); };
    setup.addEventListener('click', () => { if (typeof onSetup === 'function') onSetup(); });
    skip.addEventListener('click', skipNow);
    pw.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') { e.preventDefault(); skipNow(); } });
    box.addEventListener('keydown', (e) => { if (e && e.key === 'Escape') { e.preventDefault(); if (typeof onSetup === 'function') onSetup(); } });
    row.appendChild(setup); row.appendChild(skip);
    try {   // the recommendation line (words: hubRecommend.DEFAULTS.twoFactorSkip) and the mark on its button; nothing without hubRecommend
      const R = typeof hubRecommend !== 'undefined' ? hubRecommend : (typeof window !== 'undefined' ? window.hubRecommend : null);
      const w = R && R.DEFAULTS && R.DEFAULTS.twoFactorSkip;
      const btns = { go: skip, keep: setup };
      if (w && btns[w.choice]) {
        skip.setAttribute('data-label', 'go'); setup.setAttribute('data-label', 'keep');
        const rec = { choice: w.choice, label: btns[w.choice].textContent, why: w.why };
        box.appendChild(R.el(rec, doc));
        R.mark([setup, skip], rec);
      }
    } catch { /* the warning works without the line */ }
    box.appendChild(pwWrap);
    box.appendChild(row);
    box.focusFirst = () => { try { setup.focus(); } catch { /* not attached yet */ } };
    // The hub answered a skip with password_required / password_wrong / locked: show the password field with the right line.
    box.askPassword = (why) => {
      pwMsg.textContent = why === 'password_wrong' ? TEXT.passwordWrong : why === 'locked' ? TEXT.passwordLocked : TEXT.passwordAsk;
      pwWrap.hidden = false;
      if (why === 'password_wrong') pw.value = '';
      try { pw.focus(); } catch { /* not attached */ }
    };
    return box;
  }

  /** What a page does with the hub's answer to POST /api/security/admin-2fa/skip: 'ok', 'password' (call box.askPassword(why))
   *  with why = the error, or 'failed' (show TEXT.skipFailed). */
  function skipOutcome(status, body) {
    const err = body && body.error;
    if (status === 200 && body && body.ok) return { kind: 'ok' };
    if (err === 'password_required' || err === 'password_wrong' || err === 'locked') return { kind: 'password', why: err };
    return { kind: 'failed' };
  }

  return { TEXT, REMIND_DAYS, buildWarning, skipOutcome };
});
