'use strict';
// Save one picture into the calling agent's own Files folder: <files>/remote/<computer>/<yyyy-mm-dd>_<hhmmss>-<4 hex>.<jpg|png>.
// The agent can change its own Files folder at any moment (it may swap a folder for a link), so every step goes through open folder
// descriptors: folders are opened one at a time with O_NOFOLLOW through /proc/self/fd/<fd>/<part>, and the picture file is created
// through the computer folder's open descriptor (O_CREAT|O_EXCL, mode 0600), so a swap of any name on the way changes nothing.
// Without /proc/self/fd (not Linux) there is no safe plain-path fallback and saving is refused.
// SaveError messages are plain words an agent may read: they never contain a path or an OS error text.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_BYTES = 10 * 1024 * 1024;
const C = fs.constants;
const NOFOLLOW = C.O_NOFOLLOW || 0, DIRECTORY = C.O_DIRECTORY || 0;
const O_DIR = C.O_RDONLY | DIRECTORY | NOFOLLOW;
const O_FILE = C.O_WRONLY | C.O_CREAT | C.O_EXCL | NOFOLLOW;
const PROC_FD = '/proc/self/fd';
const HAVE_PROC_FD = (() => { try { return process.platform === 'linux' && fs.statSync(PROC_FD).isDirectory(); } catch { return false; } })();

const MSG_NO_FILES = 'This agent has no Files folder of its own, so a picture cannot be saved there.';
const MSG_LINUX = 'Saving a picture into the Files folder works only when My Maestro runs on Linux.';
const MSG_UNAVAILABLE = 'The Files folder of this agent is not available right now.';
const MSG_TOO_BIG = 'The picture is too big to save (over 10 MB).';
const MSG_NOT_PICTURE = 'That is not a JPEG or PNG picture, so it was not saved.';
const MSG_MOVED = 'The folder changed while the picture was being saved, so the picture was not kept.';
const pathOnWay = (part) => `A folder on the way (${part}) is a link or not a plain folder, so the picture was not saved.`;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class SaveError extends Error {
  constructor(message) { super(message); this.name = 'SaveError'; }
}

/** The OS error code only when it is plain (matching /^[A-Z0-9_]{1,20}$/), else 'error'; the message never carries the error text or a path. */
function saveFailed(e) {
  const code = e && typeof e.code === 'string' && /^[A-Z0-9_]{1,20}$/.test(e.code) ? e.code : 'error';
  return new SaveError(`The picture could not be saved (${code}).`);
}

const closeQuiet = (fd) => { if (fd >= 0) { try { fs.closeSync(fd); } catch { /* already closed */ } } };
const pad = (n) => String(n).padStart(2, '0');
const stamp = (t) => `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}_${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;

/** A plain folder name for a computer: every run of characters outside [A-Za-z0-9_-] becomes one '-', leading and trailing '-' removed, at most 60 characters. */
function folderName(computer) {
  const n = String(computer == null ? '' : computer)
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+/, '').replace(/-+$/, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return n || 'computer';
}

/** Returns `files` when it is a usable Files folder (an existing, non-link, owned folder), else throws SaveError. Creates nothing. */
function checkFiles(files, { proc = HAVE_PROC_FD, uid = process.getuid ? process.getuid() : null } = {}) {
  if (typeof files !== 'string' || files === '' || !path.isAbsolute(files) || /[\0\r\n]/.test(files)) throw new SaveError(MSG_NO_FILES);
  if (!proc) throw new SaveError(MSG_LINUX);
  let st;
  try { st = fs.lstatSync(files); } catch { throw new SaveError(MSG_UNAVAILABLE); }
  if (st.isSymbolicLink() || !st.isDirectory() || (uid !== null && st.uid !== uid)) throw new SaveError(MSG_UNAVAILABLE);
  return files;
}

/** Empties the file that was just made, through its own open descriptor. Nothing is ever removed by name: in a folder the agent can change, the name may be
 *  another file by then. An empty file may stay behind; it is the agent's own folder. */
function emptyFile(fd) { try { fs.ftruncateSync(fd, 0); } catch { /* it stays as it is */ } }

/** Does <root>/<parts...>/<name>, walked again from the top without following a link, lead to the very file that was written (same dev and ino)? */
function leadsTo(root, parts, name, opened, u) {
  let fd = -1;
  try {
    fd = fs.openSync(root, O_DIR);
    for (const part of parts) {
      const next = fs.openSync(`${PROC_FD}/${fd}/${part}`, O_DIR);
      closeQuiet(fd); fd = next;
      if (u !== null && fs.fstatSync(fd).uid !== u) return false;
    }
    const st = fs.lstatSync(`${PROC_FD}/${fd}/${name}`);
    return st.isFile() && st.dev === opened.dev && st.ino === opened.ino;
  } catch { return false; } finally { closeQuiet(fd); }
}

/**
 * Saves one picture as <files>/remote/<computer>/<time>-<4 hex>.<jpg|png> -> { path, relative, bytes, type }.
 * Everything about the picture is checked before anything is created; folders and the file are reached only through open
 * descriptors. `beforeOpen({ stage: 'root'|'dir'|'file', path })` is a test seam called right before each open. Throws SaveError.
 */
function savePicture({ files, computer, picture, now = Date.now, proc = HAVE_PROC_FD, uid = process.getuid ? process.getuid() : null, beforeOpen = null, maxBytes = MAX_BYTES } = {}) {
  const p = proc;
  const u = uid;
  const root = checkFiles(files, { proc: p, uid: u });
  if (!Buffer.isBuffer(picture) || picture.length === 0) throw new SaveError(MSG_NOT_PICTURE);
  if (picture.length > maxBytes) throw new SaveError(MSG_TOO_BIG);
  const isJpeg = picture.length >= 3 && JPEG_MAGIC.equals(picture.subarray(0, 3));
  const isPng = picture.length >= 8 && PNG_MAGIC.equals(picture.subarray(0, 8));
  if (!isJpeg && !isPng) throw new SaveError(MSG_NOT_PICTURE);
  const ext = isJpeg ? 'jpg' : 'png';
  const comp = folderName(computer);
  const seam = typeof beforeOpen === 'function' ? beforeOpen : null;
  let rfd = -1, cfd = -1, ffd = -1;
  try {
    if (seam) seam({ stage: 'root', path: root });
    rfd = fs.openSync(root, O_DIR);
    const rst = fs.fstatSync(rfd);
    if (!rst.isDirectory() || (u !== null && rst.uid !== u)) throw new SaveError(MSG_UNAVAILABLE);
    // 'remote' is opened through the Files folder's descriptor; the computer folder through the 'remote' descriptor.
    // Each parent descriptor is closed once its child is open, so the number of open descriptors never grows.
    const parts = ['remote', comp];
    let parent = rfd, abs = root;
    for (const part of parts) {
      const via = `${PROC_FD}/${parent}/${part}`, next = path.join(abs, part);
      try { fs.mkdirSync(via, 0o700); } catch (e) { if (!e || e.code !== 'EEXIST') throw saveFailed(e); }
      if (seam) seam({ stage: 'dir', path: next });
      let dfd;
      try { dfd = fs.openSync(via, O_DIR); } catch { throw new SaveError(pathOnWay(part)); }
      try {
        const st = fs.fstatSync(dfd);
        if (!st.isDirectory() || (u !== null && st.uid !== u)) throw new SaveError(pathOnWay(part));
      } catch { closeQuiet(dfd); throw new SaveError(pathOnWay(part)); }
      if (parent !== rfd) closeQuiet(parent);   // the descriptor of the folder we came from is no longer needed
      parent = dfd; cfd = dfd; abs = next;
    }
    // The computer folder is open (cfd); the file is made new through its descriptor, never replacing anything.
    const t = new Date(now());
    let opened = null, name = null;
    for (let tries = 1; tries <= 5; tries++) {
      name = `${stamp(t)}-${crypto.randomBytes(2).toString('hex')}.${ext}`;
      if (seam) seam({ stage: 'file', path: path.join(abs, name) });
      try {
        ffd = fs.openSync(`${PROC_FD}/${cfd}/${name}`, O_FILE, 0o600);
        try { fs.fchmodSync(ffd, 0o600); } catch { /* the mode asked for at create stays */ }
        opened = fs.fstatSync(ffd);
        let off = 0;
        while (off < picture.length) {
          const n = fs.writeSync(ffd, picture, off, picture.length - off);
          if (!n || n < 0) throw new Error('short write');
          off += n;
        }
        fs.fsyncSync(ffd);
        break;
      } catch (e) {
        const isExist = e && e.code === 'EEXIST';
        if (ffd >= 0) {
          if (!isExist) emptyFile(ffd);
          closeQuiet(ffd); ffd = -1;
        }
        if (isExist && tries < 5) continue;   // the name is taken: try a new random part, never replacing anything
        throw saveFailed(e);
      }
    }
    // A folder moved or swapped meanwhile: the path would name something else, so the file just written is emptied and the caller is told.
    if (!leadsTo(root, parts, name, opened, u)) { emptyFile(ffd); throw new SaveError(MSG_MOVED); }
    const file = path.join(abs, name);
    return { path: file, relative: path.posix.join('remote', comp, name), bytes: picture.length, type: isJpeg ? 'image/jpeg' : 'image/png' };
  } catch (e) {
    if (e instanceof SaveError) throw e;
    throw saveFailed(e);
  } finally {
    closeQuiet(ffd); closeQuiet(cfd); closeQuiet(rfd);
  }
}

module.exports = { savePicture, checkFiles, folderName, SaveError, MAX_BYTES };
