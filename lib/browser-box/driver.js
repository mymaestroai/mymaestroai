#!/usr/bin/env node
'use strict';
// The browser driver: runs INSIDE the sealed browser container (non-root, read-only root). JSON lines on stdin, JSON lines on stdout.
//   {id, cmd:'open', url} | {id, cmd:'click', target} | {id, cmd:'type', target, text, submit?} | {id, cmd:'scroll', direction}
//   {id, cmd:'back'} | {id, cmd:'screenshot'} | {id, cmd:'close'}
// Reply: {id, ok, url, title, text, textCut, screenshot, downloads:[{name,size}], error}
// Chromium is headless with a fresh profile in /tmp, all traffic through BROWSER_PROXY, no extensions. Nothing else is written to stdout.

const fs = require('fs');
const path = require('path');
const os = require('os');

const OUT = process.env.BROWSER_OUT || '/out';
const SHOTS = path.join(OUT, 'shots');
const DOWNLOADS = path.join(OUT, 'downloads');
const MAX_DOWNLOAD = 50 * 1024 * 1024;
const MAX_TEXT = 20000;
const MAX_SHOTS = 300;
const MAX_LINE = 200 * 1024;
const LOAD_TIMEOUT = 30000;
const ACTION_TIMEOUT = 10000;
const COMMAND_LIMIT = 60000;
const VIEWPORT = { width: 1280, height: 900 };

const send = (o) => { try { process.stdout.write(JSON.stringify(o) + '\n'); } catch { /* stdout closed */ } };
const msg = (e) => String((e && e.message) || e || 'failed').split('\n')[0].slice(0, 300);

let context = null, page = null, shotN = 0, shots = 0;
const downloads = [];   // [{name, size}]

/** Only http: and https: pages are opened. */
function checkUrl(u) {
  let p;
  try { p = new URL(String(u || '').trim()); } catch { return null; }
  return p.protocol === 'http:' || p.protocol === 'https:' ? p.href : null;
}

/** A wanted download name: basename only (no path parts), no unsafe characters, 100 chars. */
const cleanName = (n) => path.basename(String(n || 'download')).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 100) || 'download';

/**
 * Atomically reserve a download file name in dir: try the sanitised name, then base-1.ext,
 * base-2.ext ... up to 1000 tries. O_CREAT|O_EXCL makes the create either succeed alone or
 * fail with EEXIST, so two concurrent callers can never pick the same path. On success the
 * (empty) file exists and is reserved for this download; the caller writes into it and, on
 * failure, unlinks exactly this path. Returns the absolute path, or null if nothing fit.
 */
function reserveName(dir, wantedName) {
  const base = cleanName(wantedName);
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  for (let i = 0; i <= 1000; i++) {
    const file = path.join(dir, i === 0 ? base : `${stem}-${i}${ext}`);
    try {
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.closeSync(fd);
      return file;
    } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
  }
  return null;
}

/** A download is streamed to /out/downloads and stopped (the partial file deleted) when it passes the 50 MB cap. It is never opened. */
async function takeDownload(d) {
  const file = reserveName(DOWNLOADS, d.suggestedFilename());
  if (!file) return;   // no name could be reserved
  const name = path.basename(file);
  const drop = () => { try { fs.unlinkSync(file); } catch { /* not there */ } };   // only the file reserved above
  try {
    const rs = await d.createReadStream();
    if (!rs) { drop(); return; }
    await new Promise((resolve) => {
      const ws = fs.createWriteStream(file, { flags: 'a' });   // the file is already open-for-write and ours alone
      let size = 0, over = false;
      rs.on('data', (c) => { size += c.length; if (size > MAX_DOWNLOAD && !over) { over = true; rs.destroy(); ws.destroy(); } });
      const fail = () => { drop(); resolve(); };
      rs.on('error', fail);
      ws.on('error', fail);
      ws.on('close', () => { if (over) return fail(); downloads.push({ name, size }); resolve(); });
      rs.pipe(ws);
    });
  } catch { drop(); }
}

async function launch() {
  const { chromium } = require('playwright');
  const proxyUrl = process.env.BROWSER_PROXY || '';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-'));
  const args = [
    '--no-sandbox',   // the container is the sandbox (no capabilities, so Chromium's own user-namespace sandbox cannot start)
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-features=WebRtcHideLocalIpsWithMdns,NetworkPrediction,Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication',
    '--disable-extensions', '--disable-component-extensions-with-background-pages', '--disable-background-networking', '--disable-sync',
    '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disable-default-apps', '--disable-breakpad',
    '--proxy-bypass-list=<-loopback>',   // even localhost goes through the proxy (which refuses it)
  ];
  const opts = { headless: true, args, viewport: VIEWPORT, acceptDownloads: true, serviceWorkers: 'block', permissions: [], ignoreHTTPSErrors: false };
  if (proxyUrl) opts.proxy = { server: proxyUrl, bypass: '' };
  context = await chromium.launchPersistentContext(profile, opts);
  await context.addInitScript(() => { for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) { try { Object.defineProperty(window, k, { value: undefined, configurable: false }); } catch { /* keep */ } } });
  const adopt = (p) => { page = p; p.setDefaultTimeout(ACTION_TIMEOUT); p.on('download', (d) => { takeDownload(d); }); };
  context.on('page', adopt);
  const existing = context.pages();
  adopt(existing[0] || await context.newPage());
}

async function pageText() {
  let t = '';
  try { t = await page.evaluate(() => (document.body && document.body.innerText) || ''); } catch { return { text: '', cut: false }; }
  t = t.replace(/[ \t\f\v ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > MAX_TEXT) return { text: t.slice(0, MAX_TEXT) + '\n[cut: the page text continues]', cut: true };
  return { text: t, cut: false };
}

async function shot() {
  if (shots >= MAX_SHOTS) return null;
  const name = `${++shotN}.png`;
  try { await page.screenshot({ path: path.join(SHOTS, name), type: 'png', timeout: 15000 }); shots++; return name; } catch { return null; }
}

async function settle() {
  try { await page.waitForLoadState('domcontentloaded', { timeout: 5000 }); } catch { /* still loading */ }
  try { await page.waitForLoadState('load', { timeout: 3000 }); } catch { /* fine */ }
  await new Promise((r) => setTimeout(r, 300));
}

const cssLike = (t) => /^[#.[]/.test(t) || /[>[\]#]/.test(t) || /^(css|xpath)=/.test(t) || /^[a-z][a-z0-9-]*(\.[\w-]+)+$/i.test(t);

/** Visible text or CSS selector -> a locator that matches something, or null. */
async function find(target, kind) {
  const t = String(target || '').trim();
  if (!t) return null;
  const text = (exact) => page.getByText(t, { exact }).first();
  const cands = [];
  const css = () => { try { return page.locator(t).first(); } catch { return null; } };
  if (kind === 'type') {
    if (cssLike(t)) cands.push(css);
    cands.push(() => page.getByLabel(t, { exact: false }).first(), () => page.getByPlaceholder(t, { exact: false }).first(), () => page.getByRole('textbox', { name: t }).first(), () => page.getByRole('searchbox', { name: t }).first(), () => page.getByRole('combobox', { name: t }).first());
    if (!cssLike(t)) cands.push(css);
  } else {
    if (cssLike(t)) cands.push(css);
    cands.push(() => page.getByRole('button', { name: t, exact: true }).first(), () => page.getByRole('link', { name: t, exact: true }).first(), () => text(true), () => page.getByRole('button', { name: t }).first(), () => page.getByRole('link', { name: t }).first(), () => text(false));
    if (!cssLike(t)) cands.push(css);
  }
  for (const c of cands) {
    try { const l = c(); if (l && (await l.count()) > 0) return l; } catch { /* next */ }
  }
  return null;
}

const HANDLERS = {
  async open(c) {
    const url = checkUrl(c.url);
    if (!url) throw new Error('Only http and https addresses can be opened.');
    try { await page.goto(url, { timeout: LOAD_TIMEOUT, waitUntil: 'load' }); }
    catch (e) { if (!/Download is starting/i.test(msg(e))) throw e; await new Promise((r) => setTimeout(r, 1500)); }
  },
  async click(c) {
    const l = await find(c.target, 'click');
    if (!l) throw new Error('Nothing on the page matches "' + String(c.target || '').slice(0, 80) + '".');
    await l.click({ timeout: ACTION_TIMEOUT });
    await settle();
  },
  async type(c) {
    const l = await find(c.target, 'type');
    if (!l) throw new Error('No field on the page matches "' + String(c.target || '').slice(0, 80) + '".');
    await l.fill(String(c.text == null ? '' : c.text), { timeout: ACTION_TIMEOUT });
    if (c.submit) { await l.press('Enter', { timeout: ACTION_TIMEOUT }); await settle(); }
  },
  async scroll(c) {
    const dir = c.direction === 'up' ? -1 : 1;
    await page.evaluate((d) => window.scrollBy(0, d * Math.round(window.innerHeight * 0.8)), dir);
    await new Promise((r) => setTimeout(r, 200));
  },
  async back() {
    const r = await page.goBack({ timeout: LOAD_TIMEOUT, waitUntil: 'load' });
    if (!r) throw new Error('There is no earlier page.');
  },
  async screenshot() { /* the shot is taken for every reply below */ },
};

async function handle(c) {
  const id = c && c.id !== undefined ? c.id : null;
  const cmd = c && c.cmd;
  if (cmd === 'close') {
    try { if (context) await context.close(); } catch { /* going away */ }
    send({ id, ok: true, url: '', title: '', text: '', screenshot: null, downloads: downloads.slice(), error: null });
    process.exit(0);
  }
  const reply = { id, ok: false, url: '', title: '', text: '', textCut: false, screenshot: null, downloads: [], error: null };
  try {
    if (!HANDLERS[cmd]) throw new Error('Unknown command.');
    if (!page) await launch();
    await Promise.race([HANDLERS[cmd](c), new Promise((_, rej) => setTimeout(() => rej(new Error('That took too long.')), COMMAND_LIMIT).unref())]);
    reply.ok = true;
  } catch (e) { reply.error = msg(e); }
  try {
    if (page) {
      reply.url = page.url(); reply.title = await page.title().catch(() => '');
      const t = await pageText(); reply.text = t.text; reply.textCut = t.cut;
      if (cmd !== 'open' || reply.ok || reply.url !== 'about:blank') reply.screenshot = await shot();
    }
  } catch { /* the reply still goes out */ }
  reply.downloads = downloads.slice();
  send(reply);
}

function main() {
  fs.mkdirSync(SHOTS, { recursive: true }); fs.mkdirSync(DOWNLOADS, { recursive: true });
  try { for (const f of fs.readdirSync(SHOTS)) { const n = parseInt(f, 10); if (n > shotN) shotN = n; } } catch { /* empty */ }
  let buf = '', chain = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    if (buf.length > MAX_LINE && !buf.includes('\n')) { buf = ''; send({ id: null, ok: false, error: 'That command is too long.' }); return; }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let c = null;
      try { c = JSON.parse(line); } catch { send({ id: null, ok: false, error: 'That was not valid JSON.' }); continue; }
      chain = chain.then(() => handle(c)).catch(() => {});
    }
  });
  process.stdin.on('end', () => { chain.then(async () => { try { if (context) await context.close(); } catch { /* gone */ } process.exit(0); }); });
}

if (require.main === module) main();
module.exports = { checkUrl, reserveName };
