'use strict';
// Remote computers, the elements tool: the REAL PowerShell script of lib/uia.js (uiaScript) is RUN against a simulated Microsoft UI Automation tree
// (test/fixtures/uia-sim.ps1.js) in PowerShell 7 on Linux inside Docker, and what it prints is read by uia.parseUia and written by uia.formatElements, so
// the assertions are on what the agent sees. Runs only when MM_PWSH_IMAGE names a PowerShell image (for example mcr.microsoft.com/powershell:latest);
// otherwise every test is skipped. All scenarios run in ONE container (the simulator's C# is compiled once). The script is passed as a read-only mounted
// file of a temp directory; the container has no network; nothing is written outside os.tmpdir().
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const uia = require('../modules/remote-computers/lib/uia');
const sim = require('./fixtures/uia-sim.ps1.js');

const IMAGE = process.env.MM_PWSH_IMAGE;
const SKIP = IMAGE ? false : 'set MM_PWSH_IMAGE to a PowerShell image to run the script itself';
const SHOT = { width: 1920, height: 1080, screenWidth: 1920, screenHeight: 1080 };
const clean = (s, max) => String(s == null ? '' : s).slice(0, max);

// ---- the scenarios ----------------------------------------------------------------------------------------------------------------------------------
const items = [];
const add = (name, scenario, opts = {}) => items.push({ name, scenario, depth: 4, limit: 60, exact: true, ...opts });
const base = (o) => sim.scenario([sim.browserWindow(o)]);
const { pane, pageControls, docNode } = sim;

add('A', base());
add('A2', base(), { exact: false });
add('B', base({ empty: { nextSiblingThrows: 1 } }));
add('C', base({ empty: { nextSiblingThrows: 2 } }));
add('D', base({ empty: { nextSiblingNull: 1 } }));
add('E', base({ empty: { nextSiblingNull: 9999 } }));
add('F', base({ real: { offscreenReads: 3 } }));
add('G1', base({ real: { handleThrows: 1 } }));          // the real Document's own handle read throws once
add('G2', base({ legacy: { handleThrows: 1 } }));        // the element above the page that carries a window handle (501) throws once
add('G3', base({ window: { handleThrows: 1 } }));        // the browser window's own handle read throws once
add('H', base({ real: { childrenAfterMs: 800 } }));
add('I', base({ real: false }));
add('J', base({ real: { controls: pageControls('text') } }));
add('K', base({ real: { controls: pageControls('links', 60) } }), { limit: 10 });
add('L4', base({ real: { controls: pageControls('list'), groups: 0 } }));
add('L8', base({ real: { controls: pageControls('list'), groups: 0 } }), { depth: 8 });

const notepad = { type: 'Window', name: 'Untitled - Notepad', className: 'Notepad', framework: 'Win32', handle: 700, x: 100, y: 100, w: 800, h: 600, tag: 'np',
  children: [pane([{ type: 'Edit', name: 'Text Editor', value: 'hello', x: 100, y: 140, w: 800, h: 520 }, { type: 'Button', name: 'Save', x: 120, y: 110, w: 60, h: 24 },
    { type: 'Button', name: 'Open', x: 200, y: 110, w: 60, h: 24 }, { type: 'Button', name: 'Close', x: 840, y: 100, w: 50, h: 24 }])] };
add('M', sim.scenario([notepad], 700));

const demo = { type: 'Window', name: 'Demo App', className: 'Demo', framework: 'Win32', handle: 800, x: 100, y: 100, w: 1000, h: 700, tag: 'demo',
  children: [pane([{ type: 'Document', name: 'Web view', value: '', framework: 'Chrome', childrenAfterMs: 700, tag: 'wv',
    children: sim.nest([{ type: 'Edit', name: 'Search', value: '', x: 150, y: 160, w: 400, h: 30 }, { type: 'Button', name: 'Go', x: 570, y: 160, w: 60, h: 30 }], 3) }])] };
add('N', sim.scenario([demo], 800));

const other = { type: 'Window', name: 'Other Page - Chrome', className: 'Chrome_WidgetWin_1', framework: 'Win32', handle: 600, z: 5, x: 0, y: 0, w: 1600, h: 860, tag: 'other',
  children: [pane([{ type: 'Document', name: 'Other Page', value: 'https://example.org/other', framework: 'Chrome', x: 0, y: 72, w: 1600, h: 788,
    children: [{ type: 'Edit', name: 'Other field', value: '', x: 200, y: 150, w: 400, h: 30 }, { type: 'Button', name: 'Other button', x: 620, y: 150, w: 60, h: 30 }] }])] };
add('O', sim.scenario([sim.browserWindow({ real: false }), other], 500));

const popup = { type: 'Window', name: '', className: 'Chrome_WidgetWin_1', framework: 'Win32', handle: 510, z: 3, x: 600, y: 300, w: 400, h: 200, tag: 'popup',
  children: [pane([{ type: 'Button', name: 'Close', x: 610, y: 310, w: 60, h: 24 }, { type: 'Edit', name: 'Account name', value: '', x: 620, y: 360, w: 300, h: 30 }])] };
add('P', sim.scenario([sim.browserWindow(), popup], 510));

const left = { x: 0, y: 72, w: 800, h: 788 }, right = { x: 800, y: 72, w: 800, h: 788 };
add('Q', base({ real: [
  docNode({ rect: left, tag: 'realDoc' }),
  docNode({ name: 'Second Page', value: 'https://example.org/second', rect: right, tag: 'secondDoc', groups: 5, controls: [
    { type: 'Edit', name: 'Filter', value: '', x: 900, y: 150, w: 400, h: 30 }, { type: 'Button', name: 'Open', x: 1320, y: 150, w: 60, h: 30 },
    { type: 'Hyperlink', name: 'Second link', x: 900, y: 220, w: 200, h: 24 }] })] }));
add('R', base(), { depth: 8, limit: 150 });
const noEmpty = (sc) => { sim.find(sc.root, 'branchE').children = []; return sc; };
const hidden = () => docNode({ name: 'Hidden page', value: 'https://example.org/hidden', tag: 'hiddenDoc', offscreen: true, groups: 2, controls: [{ type: 'Edit', name: 'Hidden field', value: 'hidden text', x: 200, y: 300, w: 400, h: 30 }] });
add('S', noEmpty(base({ legacy: { childrenAfterMs: 600 } })));
add('T', base({ real: [hidden(), docNode({ childrenAfterMs: 800 })] }));
add('U', noEmpty(base({ real: [hidden()] })));
add('V', noEmpty(base({ real: false })));
add('Y', base({ window: { handleThrows: 50 } }));   // the window's handle can never be read: the page search cannot start
add('W', noEmpty(base({ real: [hidden(), docNode()], legacy: {} })));
{ // the hidden Document is there at once; the visible one itself appears only after 600 ms, in a branch of its own
  const sc = items[items.length - 1].scenario, late = sim.find(sc.root, 'realDoc'), holder = sim.find(sc.root, 'branchE');
  const drop = (n) => { n.children = (n.children || []).filter((c) => c !== late); n.children.forEach(drop); };
  drop(sc.root);
  holder.z = 3; holder.childrenAfterMs = 600; holder.children = [late];
}
const signIn = { type: 'Window', name: 'Sign in - Google Chrome', className: 'Chrome_WidgetWin_1', framework: 'Win32', handle: 510, z: 3, x: 600, y: 300, w: 480, h: 280, tag: 'signin',
  children: [pane([docNode({ name: 'Sign in', rect: { x: 600, y: 340, w: 480, h: 240 }, controls: [{ type: 'Edit', name: 'Account name', value: '', x: 620, y: 360, w: 300, h: 30 }] })], { childrenAfterMs: 600 })] };
add('X', sim.scenario([sim.browserWindow(), signIn], 510));
add('X2', sim.scenario([sim.browserWindow(), { ...signIn, name: '' }], 510));

// ---- the one container run --------------------------------------------------------------------------------------------------------------------------
let memo = null;
function runAll() {
  if (memo) return memo;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-uia-run-'));
  const file = path.join(dir, 'sim.ps1');
  fs.writeFileSync(file, sim.simBatch(items), 'utf8');
  fs.chmodSync(dir, 0o755); fs.chmodSync(file, 0o644);
  const r = spawnSync('docker', ['run', '--rm', '-i', '--network', 'none', '-v', `${file}:/sim/sim.ps1:ro`, IMAGE, 'pwsh', '-NoProfile', '-NonInteractive', '-File', '/sim/sim.ps1'],
    { encoding: 'utf8', input: '', maxBuffer: 256 * 1024 * 1024, timeout: 570000 });
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the temp directory stays */ }
  const out = String(r.stdout || '');
  const parts = sim.splitOutput(out);
  memo = { parts, out, err: String(r.stderr || ''), status: r.status, error: r.error, results: {} };
  for (const it of items) {
    const p = parts[it.name];
    if (!p) continue;
    const parsed = uia.parseUia(p.stdout, SHOT);
    const fmt = uia.formatElements(parsed, SHOT, clean);
    memo.results[it.name] = { name: it.name, raw: p.stdout, parsed, fmt, text: fmt.text, lines: fmt.text.split('\n'), count: p.count, simError: p.error, ended: p.ended };
  }
  return memo;
}
function get(name) {
  const m = runAll();
  assert.ok(m.parts.SELF || Object.keys(m.parts).length, `the container gave no scenario output (status ${m.status}, ${m.error || ''}): ${(m.out + m.err).slice(0, 1500)}`);
  const r = m.results[name];
  assert.ok(r, `no output for scenario ${name}: ${(m.out + m.err).slice(0, 1500)}`);
  return r;
}

// ---- checks ---------------------------------------------------------------------------------------------------------------------------------------------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineRe = (type, name) => new RegExp(`^\\d+\\. ${type} "${esc(name)}"`);
const where = (r, type, name) => { const re = lineRe(type, name); return r.lines.map((l, i) => (re.test(l) ? i : -1)).filter((i) => i >= 0); };
const excerpt = (r) => `\n--- what the agent sees (${r.name}), first 45 lines:\n${r.lines.slice(0, 45).join('\n')}\n--- page ms ${JSON.stringify(r.parsed.ms)}; simulator counts ${JSON.stringify(r.count)}; error ${r.simError}`;
const ok = (r, cond, msg) => assert.ok(cond, msg + excerpt(r));
const once = (r, type, name) => { const w = where(r, type, name); ok(r, w.length === 1, `${type} "${name}" must be listed exactly once, found ${w.length}`); return w[0]; };
const never = (r, type, name) => ok(r, where(r, type, name).length === 0, `${type} "${name}" must not be listed`);
const PAGE_CONTROLS = [['Edit', 'Search'], ['Button', 'Go'], ['Edit', 'Password'], ['Hyperlink', 'History'], ['ListItem', 'Tools and more'], ['Hyperlink', 'Tools'], ['ListItem', 'Plain item']];
const STRICT_PAGE = (r) => { for (const [t, n] of PAGE_CONTROLS) once(r, t, n); once(r, 'Document', 'Woodworking - Wikipedia'); never(r, 'ListItem', 'History'); never(r, 'Document', ''); };
// no control twice: by runtime id when the answer has it, else by type, name and box of named controls
function noDuplicates(r) {
  const seen = new Map();
  for (const w of r.parsed.windows) for (const e of w.elements) {
    const key = e.rid ? `rid ${e.rid}` : e.name ? `${e.type}|${e.name}|${e.x},${e.y},${e.w},${e.h}` : null;
    if (!key) continue;
    ok(r, !seen.has(key), `control listed twice: ${key} (${e.type} "${e.name}")`);
    seen.set(key, true);
  }
}
const basics = (r) => {
  ok(r, r.simError === null || r.simError === undefined, `the script stopped with an error: ${r.simError}`);
  ok(r, r.parsed.ok, 'the script did not print its last line (MMUIAOK)');
  ok(r, r.ended, 'the scenario did not finish');
  ok(r, !r.text.includes('do-not-show') && !r.raw.includes('do-not-show'), 'the value of the password field is in the answer');
};
const t = (name, fn) => test(name, { skip: SKIP }, fn);
// MM_UIA_SUMMARY=1: one line per scenario (page ms, all ms, lines, the simulator's counters of injected faults) on stderr
if (process.env.MM_UIA_SUMMARY) {
  t('summary', () => {
    for (const it of items) {
      const r = get(it.name), c = r.count || {};
      process.stderr.write(`SUMMARY ${it.name} page=${r.parsed.ms && r.parsed.ms.page} all=${r.parsed.ms && r.parsed.ms.all} lines=${r.lines.length} pageEl=${(r.parsed.windows[0] || {}).page ? JSON.stringify(r.parsed.windows[0].page) : '-'} `
        + `injectedThrow=${c.injectedThrow || 0} injectedNull=${c.injectedNull || 0} pause=${c.pause || 0} fromPoint=${c.fromPoint || 0} first=${c.firstChild || 0} next=${c.nextSibling || 0}\n`);
      if (process.env.MM_UIA_SUMMARY === 'full') process.stderr.write(`TEXT ${it.name}\n${r.text}\n`);
    }
  });
}

// ---- the tests ------------------------------------------------------------------------------------------------------------------------------------------
t('the simulator keeps the walker semantics it is told to have (SELF checks)', () => {
  const m = runAll();
  const self = m.parts.SELF;
  assert.ok(self, `no SELF output: ${(m.out + m.err).slice(0, 1500)}`);
  const bad = self.lines.filter((l) => /^SELF FAIL/.test(l));
  assert.deepStrictEqual(bad, [], self.stdout);
  assert.ok(self.lines.filter((l) => /^SELF ok/.test(l)).length >= 12, self.stdout);
});

for (const name of ['A', 'A2']) {
  t(`A${name === 'A2' ? ' (not exact)' : ''}: a normal browser window: the page, then the window's own controls, every control once with a click point`, () => {
    const r = get(name);
    basics(r);
    STRICT_PAGE(r);
    const d = once(r, 'Document', 'Woodworking - Wikipedia'), e = once(r, 'Edit', 'Search'), b = once(r, 'Button', 'Go');
    ok(r, d < e && e < b, `order must be: the Document line, then Edit "Search", then Button "Go" (lines ${d}, ${e}, ${b})`);
    for (const [ty, n] of PAGE_CONTROLS) { const l = r.lines[where(r, ty, n)[0]]; ok(r, / click \d+,\d+/.test(l), `${ty} "${n}" has no click point: ${l}`); }
    once(r, 'Edit', 'Address and search bar');
    ok(r, r.text.includes(uia.PAGE_NOTE), 'the page note is missing');
    ok(r, !r.text.includes(uia.PAGE_EMPTY), 'the page-empty note must not be there');
    ok(r, r.parsed.ms && r.parsed.ms.page < 1500, `the page search took ${r.parsed.ms && r.parsed.ms.page} ms`);
    noDuplicates(r);
  });
}
const FAULTS = [['B', 'the empty Document\'s GetNextSibling throws once'], ['C', 'the empty Document\'s GetNextSibling throws twice'], ['D', 'the empty Document\'s GetNextSibling gives null once'],
  ['E', 'the empty Document\'s GetNextSibling always gives null (the page must be found by the point)'], ['F', 'the real Document says offscreen on its first 3 reads'],
  ['G1', 'the real Document\'s handle read throws once'], ['G2', 'the handle-carrying element above the page (501) throws once on its handle read'],
  ['G3', 'the browser window\'s own handle read throws once'], ['H', 'the real Document has its children only after 800 ms']];
for (const [name, what] of FAULTS) {
  t(`${name}: ${what}: the page's controls are listed`, () => {
    const r = get(name);
    basics(r);
    STRICT_PAGE(r);
    ok(r, r.text.includes(uia.PAGE_NOTE) && !r.text.includes(uia.PAGE_EMPTY), 'the page note is missing or the page-empty note is there');
    noDuplicates(r);
  });
}
t('I: no real Document: PAGE_EMPTY once, no page note, the window\'s own controls listed, page search at most 4600 ms', () => {
  const r = get('I');
  basics(r);
  ok(r, r.lines.filter((l) => l === uia.PAGE_EMPTY).length === 1, 'PAGE_EMPTY must be there exactly once');
  ok(r, !r.text.includes(uia.PAGE_NOTE), 'the page note must not be there');
  for (const n of ['Back', 'Reload', 'Minimize']) once(r, 'Button', n);
  once(r, 'Edit', 'Address and search bar');
  ok(r, r.parsed.ms && r.parsed.ms.page <= 4600, `the page search took ${r.parsed.ms && r.parsed.ms.page} ms`);
  noDuplicates(r);
});
t('J: a page with text only: PAGE_EMPTY, and its named Document line is listed', () => {
  const r = get('J');
  basics(r);
  ok(r, r.lines.filter((l) => l === uia.PAGE_EMPTY).length === 1, 'PAGE_EMPTY must be there exactly once');
  once(r, 'Document', 'Woodworking - Wikipedia');
  ok(r, !r.text.includes(uia.PAGE_NOTE), 'the page note must not be there');
  noDuplicates(r);
});
t('K: limit 10 with 60 links: at most 10 numbered lines, at least 4 of the window\'s own controls', () => {
  const r = get('K');
  basics(r);
  const els = r.parsed.windows.flatMap((w) => w.elements);
  const numbered = r.lines.filter((l) => /^\d+\. /.test(l));
  ok(r, numbered.length <= 10, `${numbered.length} numbered lines for limit 10`);
  const pageEl = (e) => (e.type === 'Document' && e.name === 'Woodworking - Wikipedia') || /^Link \d+$/.test(e.name) || ['Search', 'Go', 'Password', 'History', 'Tools', 'Tools and more', 'Plain item'].includes(e.name);
  const own = els.filter((e) => !pageEl(e));
  ok(r, own.length >= 4, `only ${own.length} of the window's own controls among ${els.length}`);
  ok(r, els.some(pageEl), 'no page control at all');
  noDuplicates(r);
});
for (const name of ['L4', 'L8']) {
  t(`L (${name === 'L8' ? 'depth 8' : 'depth 4'}): list items: a link wrapped by a same-named item is listed once, the item is not; other items are`, () => {
    const r = get(name);
    basics(r);
    once(r, 'Hyperlink', 'History'); never(r, 'ListItem', 'History');
    once(r, 'ListItem', 'Tools and more'); once(r, 'Hyperlink', 'Tools'); once(r, 'ListItem', 'Plain item');
    noDuplicates(r);
  });
}
t('M: an ordinary window: no page note, no MMUIAPAGE line, all controls once', () => {
  const r = get('M');
  basics(r);
  ok(r, !r.text.includes(uia.PAGE_NOTE) && !r.text.includes(uia.PAGE_EMPTY), 'a page note is there');
  ok(r, !/MMUIAPAGE/.test(r.raw), 'an MMUIAPAGE line is there');
  once(r, 'Window', 'Untitled - Notepad'); once(r, 'Edit', 'Text Editor');
  for (const n of ['Save', 'Open', 'Close']) once(r, 'Button', n);
  noDuplicates(r);
});
t('N: a web view in a non-browser window whose children come after 700 ms: its controls are listed', () => {
  const r = get('N');
  basics(r);
  once(r, 'Edit', 'Search'); once(r, 'Button', 'Go'); once(r, 'Document', 'Web view');
  noDuplicates(r);
});
t('O: a Document of ANOTHER window on top, the real one missing: none of its controls is listed', () => {
  const r = get('O');
  basics(r);
  never(r, 'Edit', 'Other field'); never(r, 'Button', 'Other button'); never(r, 'Document', 'Other Page');
  ok(r, !r.text.includes('Other'), 'something of the other window is in the answer');
  once(r, 'Edit', 'Address and search bar');
  noDuplicates(r);
});
t('P: a menu or bubble of the same class, without a title and without any Document: its controls and the note, page search at most 4600 ms', () => {
  const r = get('P');
  basics(r);
  ok(r, !r.text.includes(uia.PAGE_NOTE) && r.text.includes(uia.PAGE_EMPTY), 'the note that no page could be read is missing');
  once(r, 'Button', 'Close'); once(r, 'Edit', 'Account name');
  ok(r, r.parsed.ms && r.parsed.ms.page <= 4600, `the page search took ${r.parsed.ms && r.parsed.ms.page} ms`);
  noDuplicates(r);
});
t('Q: two real Documents side by side: both listed, nothing twice', () => {
  const r = get('Q');
  basics(r);
  once(r, 'Document', 'Woodworking - Wikipedia'); once(r, 'Document', 'Second Page');
  for (const [ty, n] of PAGE_CONTROLS) once(r, ty, n);
  once(r, 'Edit', 'Filter'); once(r, 'Button', 'Open'); once(r, 'Hyperlink', 'Second link');
  never(r, 'ListItem', 'History');
  noDuplicates(r);
});
t('R: depth 8, limit 150: no control appears twice', () => {
  const r = get('R');
  basics(r);
  noDuplicates(r);
  once(r, 'Document', 'Woodworking - Wikipedia'); once(r, 'Edit', 'Search'); once(r, 'Hyperlink', 'History'); never(r, 'ListItem', 'History');
});
t('S: no Document at all for 600 ms, then the page: its controls are listed', () => {
  const r = get('S');
  basics(r);
  for (const [ty, n] of PAGE_CONTROLS) once(r, ty, n);
  noDuplicates(r);
});
t('T: a hidden Document in front of a visible one that fills late: the visible page is listed, nothing of the hidden one', () => {
  const r = get('T');
  basics(r);
  for (const [ty, n] of PAGE_CONTROLS) once(r, ty, n);
  ok(r, !/hidden/i.test(r.text), 'something of the hidden page is in the answer');
  noDuplicates(r);
});
t('U: the only Document always says it is off the screen: its controls that are on the screen are listed', () => {
  const r = get('U');
  basics(r);
  once(r, 'Edit', 'Hidden field');
  noDuplicates(r);
});
t('V: a browser window of full size without any Document says that no page could be read', () => {
  const r = get('V');
  basics(r);
  ok(r, r.lines.filter((l) => l === uia.PAGE_EMPTY).length === 1 && !r.text.includes(uia.PAGE_NOTE), 'PAGE_EMPTY must be there exactly once');
  ok(r, r.parsed.ms.page <= 4600, `the page search took ${r.parsed.ms.page} ms`);
  once(r, 'Edit', 'Address and search bar');
});
t('W: a hidden Document at once and the visible Document itself only after 600 ms: the visible page is listed, nothing of the hidden one', () => {
  const r = get('W');
  basics(r);
  for (const [ty, n] of PAGE_CONTROLS) once(r, ty, n);
  ok(r, !/hidden/i.test(r.text), 'something of the hidden page is in the answer');
  noDuplicates(r);
});
for (const name of ['X', 'X2']) {
  t(`${name}: a small sign-in window${name === 'X2' ? ' without a title' : ''} whose page appears after 600 ms: its field is listed`, () => {
    const r = get(name);
    basics(r);
    once(r, 'Edit', 'Account name');
    noDuplicates(r);
  });
}
t('Y: the page search cannot start (the window handle is never readable): the answer says that no page could be read', () => {
  const r = get('Y');
  basics(r);
  ok(r, r.lines.filter((l) => l === uia.PAGE_EMPTY).length === 1 && !r.text.includes(uia.PAGE_NOTE), 'PAGE_EMPTY must be there exactly once');
});
