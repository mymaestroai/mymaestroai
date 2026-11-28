'use strict';
// "Require two-factor sign-in for admins" (hub setting requireAdmin2fa), in plain words:
//  - ON (the default, and whenever the stored value is anything but false): no admin can remove two-factor from their own account.
//  - OFF: an admin may remove two-factor from their own account with their password AND a current code, and then signs in
//    with a password alone (lib/auth login() asks for a code only when the account has two-factor).
//  - Opening the hub to the network (lib/bind-host) still needs an admin who has two-factor, whatever this setting says.
//  - Members are not affected.

const REQUIRED_MESSAGE = 'Two-factor sign-in is required for admins. To remove it, an admin first turns off "Require two-factor sign-in for admins" in Settings, Security.';

function requiredFrom(value) { return value !== false; }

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

  // An admin without two-factor chooses to skip it at sign-up. No password or code: the account has no two-factor and the session is signed in.
  function skip({ actorId, isAdmin, ip } = {}) {
    const denied = { status: 403, body: { error: 'admin_only' } };
    if (!isAdmin) return denied;
    const u = auth.getUser(actorId);
    if (!u || u.role !== 'admin' || u.disabled) return denied;
    if (u.totp && u.totp.enabled) return { status: 409, body: { error: 'totp_on' } };
    if (!required()) return { status: 200, body: { ok: true, required: false, changed: false } };
    updateSettings({ requireAdmin2fa: false });
    try { auth.audit(u.id, 'security.admin2fa', 'optional (skipped at sign-up)', ip || null); } catch {}
    try {
      Promise.resolve(notify({
        title: 'Two-factor sign-in is now optional for admins',
        body: `${u.name || u.login} skipped it at sign-up.`,
        url: '/', tag: 'admin-2fa',
      })).catch(() => {});
    } catch {}
    try { log(`[security] two-factor for admins is now optional (skipped by ${u.login})`); } catch {}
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

module.exports = { REQUIRED_MESSAGE, requiredFrom, createAdmin2fa, reminderDue };
