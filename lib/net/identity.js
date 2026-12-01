'use strict';
// Who this install is: the id in <dataDir>/install-id (same file and format as lib/sandbox.js), a hash of the
// real path of the data folder (a copy of the folder to another place has the same id but another home), and a hash of
// the machine id kept OUTSIDE the data folder (/etc/machine-id), so a folder restored on another machine at the same path
// does not look like the same install.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const INSTALL_ID = /^[0-9a-f]{32}$/;
const MACHINE_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id'];
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const readInstallId = (file) => { try { const s = fs.readFileSync(file, 'utf8').trim(); return INSTALL_ID.test(s) ? s : null; } catch { return null; } };

/** sha256 hex of the first readable, non-empty machine id file (trimmed); 'none' when there is none. */
function machineOf(files) {
  for (const f of files) {
    try {
      const s = fs.readFileSync(f, 'utf8').trim();
      if (s) return sha256(s);
    } catch { /* next */ }
  }
  return 'none';
}

function createIdentity({ dataDir, machineIdFiles = MACHINE_FILES } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('identity: dataDir is required');
  const machineFiles = Array.isArray(machineIdFiles) ? machineIdFiles : MACHINE_FILES;
  function current() {
    const file = path.join(dataDir, 'install-id');
    try {
      let id = readInstallId(file);
      if (!id) {
        fs.mkdirSync(dataDir, { recursive: true });
        const made = crypto.randomBytes(16).toString('hex');
        // 'wx': two starts at once keep the first id; a damaged file is never overwritten
        try { fs.writeFileSync(file, `${made}\n`, { flag: 'wx', mode: 0o600 }); id = made; }
        catch (e) { if (e.code !== 'EEXIST') throw e; id = readInstallId(file); }
        if (!id) throw new Error('install-id does not hold an install id');
      }
      return { install: id, home: sha256(fs.realpathSync(dataDir)), machine: machineOf(machineFiles) };
    } catch (e) {
      throw Object.assign(new Error(`The install id could not be read or made (${String((e && e.message) || e).split('\n')[0].replace(/\/[^\s)]*/g, '<path>')}).`), { code: 'EINSTALLID' });
    }
  }
  return { current };
}

module.exports = { createIdentity };
