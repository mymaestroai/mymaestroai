'use strict';
// A new install starts with the self-check off (an opt-in in Settings). An install from before has nothing stored and keeps the
// default (on), so the seeding only ever writes when no selfCheck value is stored, and never throws.
// Called from the first-run seeding in lib/agents.js; getSetting/updateSettings can be injected for tests.
function seedNewInstall({ getSetting, updateSettings, log = (m) => console.warn(m) } = {}) {
  try {
    const settings = (getSetting && updateSettings) ? null : require('../settings');
    const get = getSetting || settings.getSetting;
    const update = updateSettings || settings.updateSettings;
    const stored = get('selfCheck');
    if (stored !== undefined && stored !== null) return false;   // a stored value is never overwritten
    update({ selfCheck: { enabled: false } });
    return true;
  } catch (e) {
    try { log(`[selfcheck] could not record the new-install setting (${e && e.message})`); } catch { /* best effort */ }
    return false;
  }
}

module.exports = { seedNewInstall };
