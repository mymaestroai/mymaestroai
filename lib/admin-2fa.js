'use strict';
// "Require two-factor sign-in for admins" (hub setting requireAdmin2fa), in plain words:
//  - ON (the default, and whenever the stored value is anything but false): no admin can remove two-factor from their own account.
//  - OFF: an admin may remove two-factor from their own account with their password AND a current code, and then signs in
//    with a password alone (lib/auth login() asks for a code only when the account has two-factor).
//  - Opening the hub to the network (lib/bind-host) still needs an admin who has two-factor, whatever this setting says.
//  - Members are not affected.

const REQUIRED_MESSAGE = 'Two-factor sign-in is required for admins. To remove it, an admin first turns off "Require two-factor sign-in for admins" in Settings, Security.';

function requiredFrom(value) { return value !== false; }

// Skipping two-factor without the password: only within this long of the account being made (first-run setup, an accepted invite).
const SKIP_FRESH_MS = 60 * 60 * 1000;

function createAdmin2fa({ getSetting, updateSettings, auth, notify = () => {}, log = () => {} }) {
  const required = () => requiredFrom(getSetting('requireAdmin2fa', true));

  function setRequired({ actorId, isAdmin, want, password, code, ip } = {}) {
    if (typeof want !== 'boolean') return { ok: false, status: 400, error: 'Send required: true or false.' };
    const denied = { ok: false, status: 403, error: 'Only an admin can change this.' };
    if (!isAdmin) return denied;
    const u = auth.getUser(actorId);
    if (!u || u.role !== 'admin' || u.disabled) return denied;
    const cur = required();
    if (want === cur) return { ok: true, required: cur, changed: false };
    if (want === false) {
      const r = auth.login(u.login, String(password || ''), { ip });
      if (!r || !r.ok) return { ok: false, status: 403, error: (r && r.locked) ? r.error : 'That password is not right.' };
      if (r.needsTotp) {
        const t = auth.totpCheck(u.id, String(code || '').replace(/\s+/g, ''));
        if (t && t.locked) return { ok: false, status: 429, error: t.error };
        if (!t || !t.ok) return { ok: false, status: 403, error: 'That two-factor code is not right.' };
      }
    }
    // Turning the rule back on spends every outstanding passwordless skip (an admin without two-factor made within the hour who
    // has not skipped yet), so a browser left signed in cannot turn it off again without the password.
    if (want === true) {
      try {
        const at = Date.now();
        for (const a of (typeof auth.admins === 'function' ? auth.admins() : [])) {
          if (a && !(a.totp && a.totp.enabled) && !a.twoFactorSkippedAt) { try { auth.setTwoFactorSkipped(a.id, at); } catch { /* best effort; the rule still turns on */ } }
        }
      } catch { /* best effort */ }
    }
    updateSettings({ requireAdmin2fa: want });
    try { auth.audit(u.id, 'security.admin2fa', want ? 'required' : 'optional', ip || null); } catch {}
    try {
      Promise.resolve(notify({
        title: want ? 'Two-factor sign-in is required for admins again' : 'Two-factor sign-in is now optional for admins',
        body: `${u.name || u.login} changed this in Settings, Security.`,
        url: '/', tag: 'admin-2fa',
      })).catch(() => {});
    } catch {}
    try { log(`[security] two-factor for admins is now ${want ? 'required' : 'optional'} (changed by ${u.login})`); } catch {}
    return { ok: true, required: want, changed: true };
  }

  // An admin without two-factor chooses to skip it. At sign-up (an account made less than SKIP_FRESH_MS ago: first-run setup, an
  // accepted invite) no password is asked: it was typed a moment ago. Later (the Security screen, a session left signed in) the
  // password is asked, as for turning the rule off in Settings, so a signed-in browser alone cannot turn the rule off again.
  function skip({ actorId, isAdmin, ip, password, now = Date.now() } = {}) {
    const denied = { status: 403, body: { error: 'admin_only' } };
    if (!isAdmin) return denied;
    const u = auth.getUser(actorId);
    if (!u || u.role !== 'admin' || u.disabled) return denied;
    if (u.totp && u.totp.enabled) return { status: 409, body: { error: 'totp_on' } };
    if (!required()) return { status: 200, body: { ok: true, required: false, changed: false } };
    const made = Date.parse(u.createdAt || '');
    // once per account: a passwordless skip is spent when used (twoFactorSkippedAt), so a browser left signed in cannot repeat it
    // after an owner turns the rule back on
    const atSignUp = Number.isFinite(made) && now >= made && now - made <= SKIP_FRESH_MS && !u.twoFactorSkippedAt;
    if (!atSignUp) {
      if (typeof password !== 'string' || !password) return { status: 403, body: { error: 'password_required' } };
      const r = auth.login(u.login, password, { ip });
      if (!r || !r.ok) return (r && r.locked) ? { status: 429, body: { error: 'locked' } } : { status: 403, body: { error: 'password_wrong' } };
    }
    if (atSignUp) {   // spend the passwordless skip first; if that cannot be saved, nothing changes
      let m = null; try { m = auth.setTwoFactorSkipped(u.id, now); } catch { m = null; }
      if (!m || !m.ok) return { status: 500, body: { error: 'save_failed' } };
    }
    updateSettings({ requireAdmin2fa: false });
    try { auth.audit(u.id, 'security.admin2fa', atSignUp ? 'optional (skipped at sign-up)' : 'optional (skipped, password checked)', ip || null); } catch {}
    try {
      Promise.resolve(notify({
        title: 'Two-factor sign-in is now optional for admins',
        body: atSignUp ? `${u.name || u.login} skipped it at sign-up.` : `${u.name || u.login} skipped it (password checked).`,
        url: '/', tag: 'admin-2fa',
      })).catch(() => {});
    } catch {}
    try { log(`[security] two-factor for admins is now optional (skipped by ${u.login}${atSignUp ? ' at sign-up' : ', password checked'})`); } catch {}
    return { status: 200, body: { ok: true, required: false, changed: true } };
  }

  return { required, setRequired, skip };
}

// The reminder bar for an admin without two-factor: shown unless they said "Not now" less than REMIND_DAYS ago.
function reminderDue({ isAdmin, totpEnabled, remindedAt, now = Date.now(), days = require('./ui-twofactor').REMIND_DAYS } = {}) {
  if (!isAdmin || totpEnabled) return false;
  if (!remindedAt || typeof remindedAt !== 'number') return true;
  return now - remindedAt >= days * 86400000;
}

module.exports = { REQUIRED_MESSAGE, requiredFrom, createAdmin2fa, reminderDue, SKIP_FRESH_MS };
