/**
 * ui-download-sheet.js — the sheet with Save and Share buttons for a file, on the phone page and in the full site's installed app.
 *
 * A tap on Download in an app installed on a phone's or tablet's home screen can replace the app's only window with the
 * file, with no Back. This sheet never navigates: it reads the file with the app's own session (or takes a File the page
 * already has), then Save puts it in Downloads through a temporary link (on an iPhone or iPad it opens the share list, for
 * "Save to Files"), and Share hands the share list the File only. The private address is never shared or put in a link.
 * The phone page (mobile.js) uses the sheet as it always did; the full site (index.html, tiger-team.html, recordings.html,
 * welcome.html) adds a document click listener (install) that takes over a download link only while the page runs as an
 * installed app on a touch device. In a browser tab or on a computer nothing is touched.
 *
 * Functions:
 *   init(env)                      { esc, toast, humanSize, $, guard, requestClose, device } from the page; each has a safe default
 *   open({ url, name, size, mime, approx, blocked })   the sheet for a file at an /api/ path (read when Save or Share is pressed)
 *   open({ blob, name })           the sheet for a file already in the page (the first press acts inside its own tap)
 *   openZip({ url, folder, bytes })  a folder's zip: up to 100 MiB the sheet (size "about N"), else blocked with DL_ZIP_TOO_BIG
 *   appMode(win)                   null, or { apple, device } when the page is the top window of an installed app on a touch device
 *   install(win)                   the click listeners for the full site (a download link, a link to a file under /api/)
 *   view(url, name)                a picture or PDF in a full-window viewer, only on an Apple device in app mode; true when handled
 *   dlIsApple(nav)                 an iPhone, iPod or iPad (an iPad may say Macintosh with touch points)
 *   dlFileType, dlStatusMessage, dlProgressText, dlNextStep, dlShareErrorStep, dlPreviewUrl, dlReadFile, dlShareFiles,
 *   dlCanShareFile, dlCanShareAny, dlSaveViaLink, dlSay, dlGoPaint, dlClose, openDownloadSheet, dlPress, dlStart, dlDeliver,
 *   dlSaveHere, dlCantShare, dlOnShareError     the sheet's own steps (the phone tests cut them out of this file by name)
 *   dlEnsureDialog, dlViewClose, dlApiPath, dlOnCaptureClick, dlOnLinkClick   the full site's dialogs and listeners
 *
 * Everything sits inside one function so no name reaches the page's shared global scope; in the browser the API is
 * window.hubDownloadSheet, from Node (tests) it is module.exports. A script tag with the attribute data-install installs
 * the full-site listeners by itself; mobile.html has no such attribute.
 */
(function () {
'use strict';

const DL_MAX_BYTES = 100 * 1024 * 1024;
const DL_TIMEOUT_MS = 120000;
const DL_TOO_BIG = 'This file is larger than 100 MB. Open your Maestro on a computer to download it.';
const DL_ZIP_TOO_BIG = 'This folder is larger than 100 MB. Download it as a zip on a computer.';
const DL_FAILED = "The download didn't finish. Try again.";
const DL_CANT_SHARE = "This phone can't share this kind of file. You can save it instead.";
const DL_SHARE_FAILED = "The share list didn't open. Try again.";
const DL_FILES_HINT = 'choose "Save to Files" in the list that opens.';
const DL_USE_BROWSER = "This app can't save this file here. Open your Maestro in Safari to download it.";
const DL_VIEW_PDF_NOTE = 'If you only see the first page, use Save or share.';
const DL_PHONE_MAX_SHORT_SIDE = 600;

// What the page gives us (init); each has a default so the sheet also works alone.
function dlDefaultEsc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function dlDefaultHumanSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}
function dlDefaultToast(text) {
  try { alert(text); } catch { /* no alert here */ }
}
function dlDefaultById(id) {
  return document.getElementById(id);
}
// No guard: the dialog's own cancel event (Escape, Back on some browsers) and the Close button call dlClose.
function dlNoGuard() {
  return {
    open(sh, o) { sh.oncancel = (e) => { if (e && e.preventDefault) e.preventDefault(); if (o && o.close) o.close(); }; },
    closed() { /* nothing to undo */ },
  };
}
function dlDefaultRequestClose() {
  dlClose();
}
let esc = dlDefaultEsc;
let toast = dlDefaultToast;
let humanSize = dlDefaultHumanSize;
let $ = dlDefaultById;
let dialogGuard = dlNoGuard();
let dialogRequestClose = dlDefaultRequestClose;
const dlConfig = { device: 'phone', auto: false };
let dlSaving = false;   // true while Save's own temporary link is clicked: the full site's listener leaves it alone

function init(env) {
  const e = env || {};
  if (typeof e.esc === 'function') esc = e.esc;
  if (typeof e.toast === 'function') toast = e.toast;
  if (typeof e.humanSize === 'function') humanSize = e.humanSize;
  if (typeof e.$ === 'function') $ = e.$;
  if (e.guard && typeof e.guard.open === 'function' && typeof e.guard.closed === 'function') dialogGuard = e.guard;
  if (typeof e.requestClose === 'function') dialogRequestClose = e.requestClose;
  if (e.device) dlConfig.device = e.device === 'tablet' ? 'tablet' : 'phone';
}

// The File's type without MIME parameters ("text/plain; charset=utf-8" -> "text/plain"): iOS canShare refuses a type with parameters.
function dlFileType(mime, blobType) {
  const t = String(mime || blobType || '').split(';')[0].trim();
  return t || 'application/octet-stream';
}
function dlStatusMessage(status) {
  if (status === 401) return 'Sign in again, then try once more.';
  if (status === 403) return "You can't open this file.";
  if (status === 404) return 'The file is no longer there.';
  return DL_FAILED;
}
function dlProgressText(done, total) {
  return total > 0 ? `Preparing… ${humanSize(done)} of ${humanSize(total)}` : `Preparing… ${humanSize(done)}`;
}
// An iPhone, iPod or iPad; an iPad may report itself as a Mac, but no Mac has a touch screen.
function dlIsApple(nav) {
  const ua = String((nav && nav.userAgent) || '');
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && Number(nav.maxTouchPoints) > 1);
}
// "This phone can't share..." with the device's word.
function dlCantShareText() {
  return dlConfig.device === 'tablet' ? DL_CANT_SHARE.replace('This phone', 'This tablet') : DL_CANT_SHARE;
}
// What a press does with the fetched file: 'share' (the share sheet), 'link' (save through a link) or 'cant' (Share, but this
// file cannot be shared here).
function dlNextStep({ action, apple, canShareFiles } = {}) {
  if (action === 'share') return canShareFiles ? 'share' : 'cant';
  return apple && canShareFiles ? 'share' : 'link';
}
// After navigator.share threw: 'close' (the person cancelled: not an error), 'tap' (the tap went stale while the file was
// prepared: ask for a fresh one), 'cant' (a fresh tap was refused too: this kind of file is not allowed) or 'failed'.
function dlShareErrorStep(errorName, freshTap) {
  if (errorName === 'AbortError') return 'close';
  if (errorName === 'NotAllowedError') return freshTap ? 'cant' : 'tap';
  return 'failed';
}
// The kind of a file name: 'image', 'pdf' or something else.
function dlKindOf(name) {
  const fc = typeof window !== 'undefined' ? window.hubFileCard : null;
  if (fc && typeof fc.kindOf === 'function') return fc.kindOf(name);
  const n = String(name || '');
  if (/\.(png|jpe?g|gif|webp|bmp|svg|avif|heic)$/i.test(n)) return 'image';
  if (/\.pdf$/i.test(n)) return 'pdf';
  return 'other';
}
// The inline (preview) address of a download URL, only for pictures and PDFs; the hub serves no inline form of an svg.
function dlPreviewUrl(url, name) {
  const kind = dlKindOf(name);
  if (kind !== 'image' && kind !== 'pdf') return '';
  if (/\.svg$/i.test(String(name || ''))) return '';
  return typeof url === 'string' && url.startsWith('/api/files/download?') ? `${url}&inline=1` : '';
}
// Reads the whole file into a Blob: own session (same-origin cookies), no redirects, no cache, abortable, with a 120 s limit,
// progress, and a 100 MiB ceiling checked on Content-Length first and again while reading. Failures throw an Error whose
// userMessage is the plain sentence to show; a close by the person throws a quiet AbortError.
async function dlReadFile(url, { ctl, fetchFn, onProgress, maxBytes } = {}) {
  const doFetch = fetchFn || ((u, init) => fetch(u, init));
  const max = maxBytes || DL_MAX_BYTES;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, DL_TIMEOUT_MS);
  const fail = (message, extra) => Object.assign(new Error(message), { userMessage: message }, extra || {});
  try {
    const r = await doFetch(url, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: ctl.signal });
    if (!r.ok) throw fail(dlStatusMessage(r.status));
    const hdr = (n) => (r.headers && typeof r.headers.get === 'function' ? r.headers.get(n) : null);
    const len = Number(hdr('content-length'));
    const total = isFinite(len) && len > 0 ? len : 0;
    if (total > max) { try { ctl.abort(); } catch { /* already over */ } throw fail(DL_TOO_BIG, { tooBig: true }); }
    const chunks = [];
    let got = 0;
    if (r.body && typeof r.body.getReader === 'function') {
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.byteLength;
        if (got > max) { try { await reader.cancel(); } catch { /* nothing to cancel */ } try { ctl.abort(); } catch { /* already over */ } throw fail(DL_TOO_BIG, { tooBig: true }); }
        chunks.push(value);
        if (onProgress) onProgress(got, total);
      }
    } else {
      const b = await r.blob();
      if (b.size > max) throw fail(DL_TOO_BIG, { tooBig: true });
      chunks.push(b); got = b.size;
    }
    if (total && got !== total && !hdr('content-encoding')) throw fail(DL_FAILED);   // cut short
    return { blob: new Blob(chunks, { type: hdr('content-type') || '' }), size: got, total };
  } catch (e) {
    if (e && e.userMessage) throw e;
    if (ctl.signal.aborted && !timedOut) throw Object.assign(new Error('closed'), { name: 'AbortError', quiet: true });
    throw fail(DL_FAILED);
  } finally {
    clearTimeout(timer);
  }
}
// Called inside the tap itself (no await before it), with the file only: never a url or a text.
function dlShareFiles(nav, file) {
  try { return Promise.resolve(nav.share({ files: [file] })); } catch (e) { return Promise.reject(e); }
}
function dlCanShareFile(nav, file) {
  try { return !!(nav.canShare && nav.canShare({ files: [file] }) && nav.share); } catch { return false; }
}
// Before the fetch: can this browser share files at all? With a type we know, this file's; else a plain text file, which every
// browser that shares files takes (an unknown type would be refused, and hide Share for a file that can be shared).
function dlCanShareAny(nav, name, mime) {
  try { return dlCanShareFile(nav, mime ? new File([], name, { type: dlFileType(mime) }) : new File([], 'file.txt', { type: 'text/plain' })); } catch { return false; }
}
// Save on the phone itself: the blob's own object URL through a temporary link, revoked after a minute.
function dlSaveViaLink(file, env) {
  const doc = (env && env.document) || document, U = (env && env.URL) || URL, later = (env && env.setTimeout) || setTimeout;
  const href = U.createObjectURL(file);
  const a = doc.createElement('a');
  a.href = href; a.download = file.name; a.rel = 'noopener';
  doc.body.appendChild(a);
  dlSaving = true;
  try { a.click(); } finally { dlSaving = false; a.remove(); }
  later(() => U.revokeObjectURL(href), 60000);
}
const dlState = { ctl: null, file: null, tap: '', busy: false, url: '', name: '', size: 0, mime: '', approx: false, blocked: '' };
function dlSay(text, kind) {
  const el = $('dl-msg');
  if (el) { el.textContent = text || ''; el.className = 'dl-msg' + (kind ? ' ' + kind : ''); }
}
function dlGoPaint() {
  const off = !!dlState.busy || !!dlState.blocked;
  const b = $('dl-go'), sh = $('dl-share');
  if (b) { b.disabled = off; b.textContent = dlState.tap === 'save' ? 'Tap to save' : `Save to this ${dlConfig.device}`; }
  if (sh) { sh.disabled = off; sh.textContent = dlState.tap === 'share' ? 'Tap to share' : 'Share'; }
}
function dlClose() {
  if (dlState.ctl) { try { dlState.ctl.abort(); } catch { /* already over */ } dlState.ctl = null; }   // closing stops the fetch
  const sh = $('dl-sheet');
  if (sh) { if (sh.open) sh.close(); dialogGuard.closed(sh); }
  dlState.file = null; dlState.tap = ''; dlState.busy = false;
}
// A path of this server's own API: "/api/..." (never a full address, never "//host").
function dlIsApiPath(u) {
  return typeof u === 'string' && u.startsWith('/api/') && !u.includes('\\');
}
// Full site only: the device word follows the screen as it is now (a foldable changes).
function dlRefreshDevice() {
  if (!dlConfig.auto) return;
  try { const m = appMode(window); if (m) dlConfig.device = m.device; } catch { /* keep the word */ }
}
function openDownloadSheet(o) {
  dlRefreshDevice();
  const blob = o && o.blob && typeof o.blob.size === 'number' ? o.blob : null;
  const url = !blob && o && dlIsApiPath(o.url) ? o.url : '';
  const sh = dlEnsureDialog();
  if ((!url && !blob) || !sh) { toast('That file cannot be downloaded'); return; }
  if (dlState.ctl) { try { dlState.ctl.abort(); } catch { /* already over */ } }
  Object.assign(dlState, { ctl: null, file: null, tap: '', busy: false, url, name: String(o.name || 'file'), size: blob ? blob.size : Number(o.size) || 0, mime: String(o.mime || ''), approx: !!o.approx, blocked: typeof o.blocked === 'string' ? o.blocked : '' });
  // A file the page already has: the sheet opens with the File ready, so the first press acts inside its own tap.
  if (blob) dlState.file = new File([blob], dlState.name, { type: dlFileType(dlState.mime, blob.type) });
  const preview = dlPreviewUrl(url, dlState.name);
  const canShare = dlState.file ? dlCanShareFile(navigator, dlState.file) : dlCanShareAny(navigator, dlState.name, dlState.mime);
  sh.setAttribute('role', 'dialog');
  sh.setAttribute('aria-modal', 'true');
  sh.setAttribute('aria-labelledby', 'dl-title');
  sh.setAttribute('aria-describedby', 'dl-msg');
  sh.innerHTML = `<h3 id="dl-title">${esc(dlState.name)}</h3>
    <div class="dl-size">${dlState.size ? esc((dlState.approx ? 'about ' : '') + humanSize(dlState.size)) : ''}</div>
    <div class="dl-msg" id="dl-msg" role="status" aria-live="polite"></div>
    <div class="dl-btns">
      <button type="button" class="go" id="dl-go">Save to this ${dlConfig.device}</button>
      ${canShare ? '<button type="button" id="dl-share">Share</button>' : ''}
      ${preview ? '<button type="button" id="dl-preview">Preview</button>' : ''}
      <button type="button" id="dl-close">Close</button>
    </div>`;
  $('dl-go').addEventListener('click', () => dlPress('save'));
  if (canShare) $('dl-share').addEventListener('click', () => dlPress('share'));
  if (preview) $('dl-preview').addEventListener('click', () => dlPreview(preview, dlState.name));
  $('dl-close').addEventListener('click', () => dialogRequestClose(sh, 'close'));
  if (!sh.open) sh.showModal();
  dialogGuard.open(sh, { close: dlClose });   // Back, Escape and Close all come here
  if (dlState.blocked) { dlSay(dlState.blocked, 'err'); dlGoPaint(); }   // e.g. a folder too big for the phone: the message, no Save, no Share
  else if (canShare && dlIsApple(navigator)) dlSay(`To save, ${DL_FILES_HINT}`);
  $('dl-go').focus();
}
// The sheet's Preview: the full-site viewer where it applies (an iPad app), else a new window (what the phone page always did).
function dlPreview(preview, name) {
  let handled = false;
  try { handled = view(preview, name) === true; } catch { handled = false; }
  if (!handled) window.open(preview, '_blank', 'noopener');
}
// Save or Share was pressed. A file already fetched in this sheet is used right here, in the click handler, before anything is
// awaited (navigator.share needs a fresh tap); else it is fetched first.
function dlPress(action) {
  if (dlState.busy || dlState.blocked) return;
  if (dlState.file) dlDeliver(action, dlState.file, true); else dlStart(action);
}
async function dlStart(action) {
  if (dlState.busy || dlState.blocked) return;
  dlState.busy = true; dlGoPaint();
  const sizeHint = dlState.approx ? 0 : dlState.size;   // a compressed zip's size is only a guess: no "of N"
  dlSay(dlProgressText(0, sizeHint));
  const ctl = new AbortController();
  dlState.ctl = ctl;
  let file;
  try {
    const got = await dlReadFile(dlState.url, { ctl, onProgress: (done, total) => dlSay(dlProgressText(done, total || sizeHint)) });
    if (dlState.ctl !== ctl) return;   // the sheet was closed or reopened meanwhile
    file = new File([got.blob], dlState.name, { type: dlFileType(dlState.mime, got.blob.type) });
  } catch (e) {
    if (dlState.ctl !== ctl) return;
    dlState.ctl = null; dlState.busy = false; dlGoPaint();
    if (e && e.quiet) { dlClose(); return; }
    dlSay((e && e.userMessage) || DL_FAILED, 'err');
    return;
  }
  dlState.ctl = null;
  dlState.file = file;
  dlDeliver(action, file, false);
}
function dlDeliver(action, file, freshTap) {
  const step = dlNextStep({ action, apple: dlIsApple(navigator), canShareFiles: dlCanShareFile(navigator, file) });
  dlState.tap = '';
  if (step === 'share') {
    const p = dlShareFiles(navigator, file);
    dlState.busy = true; dlGoPaint();
    dlSay(action === 'save' ? `To save, ${DL_FILES_HINT}` : 'Opening the share list…');
    // a late answer for a sheet that was closed or reopened for another file changes nothing
    p.then(() => { if (dlState.file === file) dlClose(); }, (e) => { if (dlState.file === file) dlOnShareError(e, action, freshTap); });
    return;
  }
  dlState.busy = false; dlGoPaint();
  if (step === 'cant') dlCantShare(); else dlSaveHere(file);
}
function dlSaveHere(file) {
  // The full site's app on an iPhone or iPad: a link would put the file in the app's only window, with no way back.
  if (dlConfig.auto && dlIsApple(navigator)) { dlSay(DL_USE_BROWSER, 'err'); return; }
  try { dlSaveViaLink(file); } catch { dlSay(DL_FAILED, 'err'); return; }
  dlSay('Saved. Look in the Downloads folder.', 'ok');
}
function dlCantShare() {
  const sh = $('dl-share');
  if (sh) sh.hidden = true;
  dlSay(dlCantShareText(), 'err');
}
function dlOnShareError(e, action, freshTap) {
  const step = dlShareErrorStep(e && e.name, freshTap);
  if (step === 'close') { dlClose(); return; }   // the person cancelled the share sheet
  dlState.busy = false;
  if (step === 'tap') {   // the first tap went stale while preparing: the same button again, for the same action
    dlState.tap = action; dlGoPaint();
    dlSay(action === 'save' ? `Ready. Tap to save, then ${DL_FILES_HINT}` : 'Ready. Tap to share.');
    return;
  }
  dlGoPaint();
  if (step === 'cant') { if (action === 'save') dlSaveHere(dlState.file); else dlCantShare(); return; }
  dlSay(action === 'save' ? DL_FAILED : DL_SHARE_FAILED, 'err');
}
// A folder's zip: up to 100 MiB the sheet on the zip URL ("about N": the zip is compressed), else the too-big line on the sheet.
function openZip(o) {
  const url = o && o.url, name = `${(o && o.folder) || 'files'}.zip`, bytes = Number(o && o.bytes) || 0;
  if (bytes <= DL_MAX_BYTES) openDownloadSheet({ url, name, size: bytes, mime: 'application/zip', approx: true });
  else openDownloadSheet({ url, name, size: 0, mime: 'application/zip', blocked: DL_ZIP_TOO_BIG });
}

// ── The full site: the dialogs, the app-mode check and the click listeners ──
const DL_CSS = [
  '#dl-sheet { margin: auto; width: min(94vw, 380px); max-width: 380px; padding: 18px; border: 1px solid var(--border-strong, var(--border, #333846)); border-radius: 12px; background: var(--bg-card, #14171f); color: var(--text, #f3f4f6); font: inherit; }',
  '#dl-sheet::backdrop { background: var(--overlay-bg, rgba(0, 0, 0, .6)); }',
  '#dl-sheet h3 { margin: 0 0 6px; font-size: 16px; overflow-wrap: anywhere; }',
  '#dl-sheet .dl-size { font-size: 13px; color: var(--text-dim, #9ca3af); margin-bottom: 8px; }',
  '#dl-sheet .dl-msg { min-height: 1.4em; font-size: 14px; color: var(--text-dim, #9ca3af); margin-bottom: 10px; white-space: pre-wrap; }',
  '#dl-sheet .dl-msg.err { color: var(--error, #ff4c4c); }',
  '#dl-sheet .dl-btns { display: flex; flex-direction: column; gap: 8px; }',
  '#dl-sheet .dl-btns button { min-height: 44px; padding: 0 16px; border: 0; border-radius: 8px; background: var(--border, #333846); color: var(--text, #f3f4f6); font: inherit; font-size: 16px; cursor: pointer; }',
  '#dl-sheet .dl-btns button[hidden] { display: none; }',
  '#dl-sheet .dl-btns button.go { background: var(--accent-fill, var(--accent, #2563eb)); color: var(--on-accent, #fff); font-weight: 600; }',
  '#dl-sheet .dl-btns button:disabled { opacity: .6; }',
  '#dl-view { position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; background: var(--bg-card, #14171f); color: var(--text, #f3f4f6); }',
  '#dl-view[open] { display: flex; flex-direction: column; }',
  '#dl-view .dlv-bar { display: flex; align-items: center; gap: 8px; padding: env(safe-area-inset-top) 10px 0 10px; border-bottom: 1px solid var(--border, #333846); }',
  '#dl-view .dlv-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 15px; }',
  '#dl-view .dlv-bar button { min-height: 44px; padding: 0 14px; border: 0; border-radius: 8px; background: var(--border, #333846); color: var(--text, #f3f4f6); font: inherit; font-size: 15px; cursor: pointer; }',
  '#dl-view .dlv-note { margin: 0; padding: 6px 12px; font-size: 13px; color: var(--text-dim, #9ca3af); }',
  '#dl-view .dlv-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }',
  '#dl-view img { flex: 1; min-height: 0; width: 100%; object-fit: contain; }',
  '#dl-view iframe { flex: 1; min-height: 0; width: 100%; border: 0; background: #fff; }',
].join('\n');
// The page has no dialog of its own (only mobile.html does): make it, with one <style> in the page's own colours.
function dlEnsureDialog() {
  let sh = $('dl-sheet');
  if (sh) return sh;
  try {
    if (typeof document === 'undefined' || !document.body) return null;
    dlEnsureStyle();
    sh = document.createElement('dialog');
    sh.id = 'dl-sheet';
    sh.setAttribute('data-no-dirty', '');
    document.body.appendChild(sh);
    return sh;
  } catch { return null; }
}
function dlEnsureStyle() {
  if ($('dl-sheet-style')) return;
  const st = document.createElement('style');
  st.id = 'dl-sheet-style';
  st.textContent = DL_CSS;
  (document.head || document.body).appendChild(st);
}
function dlEnsureViewDialog() {
  let dv = $('dl-view');
  if (dv) return dv;
  try {
    if (typeof document === 'undefined' || !document.body) return null;
    dlEnsureStyle();
    dv = document.createElement('dialog');
    dv.id = 'dl-view';
    dv.setAttribute('data-no-dirty', '');
    document.body.appendChild(dv);
    return dv;
  } catch { return null; }
}
// null, or { apple, device } when this page is the top window of an installed app on a touch device without a mouse as its
// main pointer. Asked at each click, never kept (a foldable changes).
function appMode(win) {
  try { if (!win || win.top !== win) return null; } catch { return null; }
  let standalone = false, coarse = false, touchPoints = 0, nav = null;
  try { standalone = win.matchMedia('(display-mode: standalone)').matches === true; } catch { /* not readable */ }
  if (!standalone) { try { standalone = win.matchMedia('(display-mode: fullscreen)').matches === true; } catch { /* not readable */ } }
  if (!standalone) { try { standalone = win.navigator.standalone === true; } catch { /* not readable */ } }
  if (!standalone) return null;
  try { nav = win.navigator; } catch { nav = null; }
  let apple = false;
  try { apple = dlIsApple(nav); } catch { apple = false; }
  if (!apple) {
    try { coarse = win.matchMedia('(pointer: coarse)').matches === true; } catch { coarse = false; }
    try { touchPoints = Number(nav.maxTouchPoints) || 0; } catch { touchPoints = 0; }
    if (!(touchPoints > 0 && coarse)) return null;
  }
  let device = 'tablet';
  try {
    const short = Math.min(Number(win.screen.width), Number(win.screen.height));
    if (short > 0 && short < DL_PHONE_MAX_SHORT_SIDE) device = 'phone';
  } catch { /* the screen is not readable: tablet */ }
  return { apple, device };
}
function dlClosest(target, selector) {
  try { return target && typeof target.closest === 'function' ? target.closest(selector) : null; } catch { return null; }
}
function dlModified(e) {
  return !!(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || (typeof e.button === 'number' && e.button > 0));
}
// The path (with the query) of an address on this origin under /api/, else ''.
function dlApiPath(href, win) {
  try {
    const u = new URL(String(href || ''), win.location.href);
    if (u.origin !== win.location.origin || !u.pathname.startsWith('/api/')) return '';
    return u.pathname + u.search;
  } catch { return ''; }
}
// A file name from an API path: the "path" query parameter's last segment when there is one, else the last path segment (decoded).
function dlNameFromPath(path) {
  try {
    const u = new URL(String(path), 'http://x.invalid');
    const src = u.searchParams.get('path') || u.pathname;
    const seg = src.split('/').filter(Boolean).pop() || '';
    if (u.searchParams.get('path')) return seg || 'file';
    try { return decodeURIComponent(seg) || 'file'; } catch { return seg || 'file'; }
  } catch { return 'file'; }
}
function dlHasInline(path) {
  try { return new URL(String(path), 'http://x.invalid').searchParams.get('inline') === '1'; } catch { return false; }
}
function dlWithoutInline(path) {
  try { const u = new URL(String(path), 'http://x.invalid'); u.searchParams.delete('inline'); return u.pathname + u.search; } catch { return path; }
}
function dlWithInline(path) {
  if (!String(path).startsWith('/api/files/download?') || dlHasInline(path)) return path;
  return `${path}&inline=1`;
}
function dlOpenAsApp(mode, o) {
  dlConfig.device = mode.device;
  open(o);
}
// Capture phase: a download link ("a[download]") to this server's /api/ or a blob: address, in app mode.
function dlOnCaptureClick(win, e) {
  if (!e || dlSaving || dlModified(e)) return;
  const a = dlClosest(e.target, 'a[download]');
  if (!a) return;
  const mode = appMode(win);
  if (!mode) return;
  const href = String(a.getAttribute('href') || '');
  const size = Number(a.getAttribute('data-size')) || 0, mime = a.getAttribute('data-mime') || '';
  const given = String(a.getAttribute('download') || '').trim();
  if (/^blob:/i.test(href)) {
    e.preventDefault();
    // read at once: the page may revoke the address right after this click
    let pending;
    try { pending = Promise.resolve(win.fetch(href)).then((r) => r.blob()); } catch (err) { pending = Promise.reject(err); }
    pending.then((blob) => dlOpenAsApp(mode, { blob, name: given || 'file', mime }), () => toast('That file cannot be downloaded'));
    return;
  }
  const path = dlApiPath(href, win);
  if (!path) return;
  e.preventDefault();
  dlOpenAsApp(mode, { url: path, name: given || dlNameFromPath(path), size, mime });
}
// Bubble phase: a plain link to a file under /api/ (such an address is never a page).
function dlOnLinkClick(win, e) {
  if (!e || e.defaultPrevented || dlSaving || dlModified(e)) return;
  const a = dlClosest(e.target, 'a[href]');
  if (!a || (typeof a.hasAttribute === 'function' && a.hasAttribute('download'))) return;
  const path = dlApiPath(a.getAttribute('href'), win);
  if (!path) return;
  const mode = appMode(win);
  if (!mode) return;
  const name = dlNameFromPath(path);
  if (dlHasInline(path) || dlKindOf(name) === 'image') {
    if (!mode.apple) return;   // a new tab there has its own Back
    e.preventDefault();
    dlConfig.device = mode.device;
    if (!view(path, name)) open({ url: dlWithoutInline(path), name });
    return;
  }
  e.preventDefault();
  dlOpenAsApp(mode, { url: path, name });
}
function install(win) {
  if (!win || !win.document || win.__hubDownloadSheetInstalled) return;
  win.__hubDownloadSheetInstalled = true;
  dlConfig.auto = true;
  win.document.addEventListener('click', (e) => dlOnCaptureClick(win, e), true);
  win.document.addEventListener('click', (e) => dlOnLinkClick(win, e), false);
}
function dlViewClose() {
  const dv = $('dl-view');
  if (!dv) return;
  try { if (dv.open) dv.close(); } catch { /* already closed */ }
  dv.innerHTML = '';
  dialogGuard.closed(dv);
}
// A picture or a PDF in a full-window viewer: only on an Apple device in app mode (window.open there may move the only window).
function view(url, name) {
  if (!dlConfig.auto) return false;
  let mode = null;
  try { mode = appMode(window); } catch { mode = null; }
  if (!mode || !mode.apple) return false;
  const path = dlApiPath(url, window);
  const label = String(name || '') || dlNameFromPath(path);
  const kind = dlKindOf(label);
  if (!path || (kind !== 'image' && kind !== 'pdf')) return false;
  const dv = dlEnsureViewDialog();
  if (!dv) return false;
  const src = dlWithInline(path);
  dlConfig.device = mode.device;
  dv.setAttribute('role', 'dialog');
  dv.setAttribute('aria-modal', 'true');
  dv.setAttribute('aria-label', label);
  dv.innerHTML = `<div class="dlv-bar"><span class="dlv-name">${esc(label)}</span><button type="button" id="dlv-save">Save or share</button><button type="button" id="dlv-close">Close</button></div>
    <div class="dlv-body">${kind === 'pdf' ? `<p class="dlv-note">${esc(DL_VIEW_PDF_NOTE)}</p><iframe id="dlv-frame" title="${esc(label)}" src="${esc(src)}"></iframe>` : `<img id="dlv-img" alt="${esc(label)}" src="${esc(src)}">`}</div>`;
  $('dlv-close').addEventListener('click', dlViewClose);
  $('dlv-save').addEventListener('click', () => { dlViewClose(); open({ url: dlWithoutInline(path), name: label }); });
  if (!dv.open) dv.showModal();
  dialogGuard.open(dv, { close: dlViewClose });   // the dialog's own cancel event returns to the app
  return true;
}
// The public way in (the dialog is made by openDownloadSheet when the page has none).
function open(o) {
  return openDownloadSheet(o);
}

const api = { DL_MAX_BYTES, DL_TIMEOUT_MS, DL_TOO_BIG, DL_ZIP_TOO_BIG, DL_FAILED, DL_CANT_SHARE, DL_SHARE_FAILED, DL_FILES_HINT, DL_USE_BROWSER, DL_VIEW_PDF_NOTE,
  init, open, openZip, appMode, install, view,
  dlFileType, dlStatusMessage, dlProgressText, dlIsApple, dlNextStep, dlShareErrorStep, dlPreviewUrl, dlReadFile, dlShareFiles, dlCanShareFile,
  dlCanShareAny, dlSaveViaLink, dlClose, openDownloadSheet, dlPress, dlApiPath, dlNameFromPath, dlState };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.hubDownloadSheet = api;
  try {
    const me = document.currentScript;
    if (me && typeof me.hasAttribute === 'function' && me.hasAttribute('data-install')) install(window);
  } catch { /* the listeners are optional: the page runs without them */ }
}
})();
