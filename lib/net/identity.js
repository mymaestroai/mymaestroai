'use strict';
// Who this install is: the id in <dataDir>/install-id (same file and format as lib/sandbox.js), a hash of the
// real path of the data folder (a copy of the folder to another place has the same id but another home), and a hash of
// the machine id kept OUTSIDE the data folder (/etc/machine-id), so a folder restored on another machine at the same path
// does not look like the same install. Without a system machine id a random one is kept in the user's home folder
// (~/.config/mymaestro/machine-id), also outside the data folder; with none at all the machine is 'none' (fails closed).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const INSTALL_ID = /^[0-9a-f]{32}$/;
const MACHINE_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id'];
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const readInstallId = (file) => { try { const s = fs.readFileSync(file, 'utf8').trim(); return INSTALL_ID.test(s) ? s : null; } catch { return null; } };

// only a real machine id counts: 32 hex digits, not all zero (generic images ship placeholders such as 'uninitialized')
const readMachine = (f) => { try { const s = fs.readFileSync(f, 'utf8').trim(); return /^[0-9a-f]{32}$/i.test(s) && !/^0+$/.test(s) ? s : null; } catch { return null; } };   // hashed as written

/** The machine hash: the system files in order, then a per-user file OUTSIDE the data folder (made once, 'wx', 0600 in a 0700 folder). 'none' if nothing works. */
function machineFrom(files, homeFile) {
  for (const f of files) { const s = readMachine(f); if (s) return sha256(s); }
  if (typeof homeFile === 'string' && homeFile) {
    let s = readMachine(homeFile);
    if (!s) {
      try {
        fs.mkdirSync(path.dirname(homeFile), { recursive: true, mode: 0o700 });
        try { fs.writeFileSync(homeFile, `${crypto.randomBytes(16).toString('hex')}\n`, { flag: 'wx', mode: 0o600 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        s = readMachine(homeFile);
      } catch { s = null; }
    }
    if (s) return sha256(s);
  }
  return 'none';
}

function createIdentity({ dataDir, machineIdFiles = MACHINE_FILES, homeMachineFile } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('identity: dataDir is required');
  const machineFiles = Array.isArray(machineIdFiles) ? machineIdFiles : MACHINE_FILES;
  const homeFile = homeMachineFile === undefined ? path.join(os.homedir(), '.config', 'mymaestro', 'machine-id') : homeMachineFile;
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
      return { install: id, home: sha256(fs.realpathSync(dataDir)), machine: machineFrom(machineFiles, homeFile) };
    } catch (e) {
      throw Object.assign(new Error(`The install id could not be read or made (${String((e && e.message) || e).split('\n')[0].replace(/\/[^\s)]*/g, '<path>')}).`), { code: 'EINSTALLID' });
    }
  }
  return { current };
}

module.exports = { createIdentity };
