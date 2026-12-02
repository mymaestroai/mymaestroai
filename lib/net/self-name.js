'use strict';
// The name this install gives itself when it pairs with another Maestro (sent in the sealed 'names' message).
// Setting: top-level settings key `netSelfName` (string). Empty or missing: the default, "<first admin's first name>'s Maestro".

const KEY = 'netSelfName';
const MAX = 80;
const FALLBACK = 'My Maestro';

function nameErr(msg) { return Object.assign(new Error(msg || 'That name cannot be used.'), { code: 'invalid_name' }); }
function cleanOrNull(v) { try { return require('./pairing').cleanName(v, { strip: false }) || null; } catch { return null; } }
const stamp = (u) => { const v = u && (u.createdAt !== undefined ? u.createdAt : u.created); const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) ? n : Infinity; };

/** defaultName({ users }): the earliest-created admin's first name + "'s Maestro"; 'My Maestro' when there is none or no usable name. */
function defaultName({ users } = {}) {
  const admins = (Array.isArray(users) ? users : []).filter((u) => u && u.role === 'admin' && !(u.kind === 'link'));
  admins.sort((a, b) => stamp(a) - stamp(b));
  const first = admins[0];
  const word = first && typeof first.name === 'string' ? first.name.trim().split(/\s+/)[0] : '';
  const clean = word ? cleanOrNull(word) : null;
  return clean ? `${clean}'s Maestro` : FALLBACK;
}

function realUsers() { try { return require('../auth').listUsers(); } catch { return []; } }
function rawSetting() {
  let v;
  try { v = require('../settings').getSetting(KEY, ''); } catch { v = ''; }
  return typeof v === 'string' ? cleanOrNull(v) || '' : '';
}
/** currentName(): the cleaned setting when it is not empty, else the default. */
function currentName() { return rawSetting() || defaultName({ users: realUsers() }); }

/** setName(value): '' or null clears (back to the default); else 1..80 characters after cleaning, or an Error with code 'invalid_name'. */
function setName(value) {
  const settings = require('../settings');
  if (value === '' || value === null || value === undefined) { settings.updateSettings({ [KEY]: '' }); return ''; }
  if (typeof value !== 'string') throw nameErr();
  let s;
  try { s = require('./pairing').cleanName(value); } catch { throw nameErr(); }
  if (!s) { settings.updateSettings({ [KEY]: '' }); return ''; }
  if (s.length > MAX) throw nameErr();
  settings.updateSettings({ [KEY]: s });
  return s;
}

module.exports = { defaultName, currentName, setName, realUsers, rawSetting, KEY, MAX };
