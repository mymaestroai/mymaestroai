/**
 * ui-twofactor.js — the words and the one warning for skipping two-factor sign-in, shared by every page that offers it
 * (welcome.html first-run setup, login.html admin invite, the desktop Security dialog, the phone Security sheet, and the
 * reminder bar on both), so every screen says exactly the same thing.
 *
 *   TEXT                      every string the screens show (see below); pages never write their own variant
 *   buildWarning(doc, { onSetup, onSkip })
 *                             -> an element (role="alertdialog", aria-labelledby/-describedby) holding the warning: title, the
 *                                paragraphs, "Set it up" (primary, focused first) and "Skip anyway". Built with textContent only
 *                                (never innerHTML). onSetup() / onSkip() are called on the buttons; Escape counts as "Set it up".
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
      'You can turn it on any time in Settings, Security.',
    ],
    skipAnyway: 'Skip anyway',
    skipFailed: 'Two-factor could not be skipped. Try again, or set it up now.',
    remindText: 'Your account has no two-factor sign-in. It takes a minute and protects your agents, their keys and your money tools.',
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
    setup.addEventListener('click', () => { if (typeof onSetup === 'function') onSetup(); });
    skip.addEventListener('click', () => { if (typeof onSkip === 'function') onSkip(); });
    box.addEventListener('keydown', (e) => { if (e && e.key === 'Escape') { e.preventDefault(); if (typeof onSetup === 'function') onSetup(); } });
    row.appendChild(setup); row.appendChild(skip);
    box.appendChild(row);
    box.focusFirst = () => { try { setup.focus(); } catch { /* not attached yet */ } };
    return box;
  }

  return { TEXT, REMIND_DAYS, buildWarning };
});
