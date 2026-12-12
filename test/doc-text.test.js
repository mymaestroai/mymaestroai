'use strict';
// Text copies of uploaded documents (lib/doc-text): which files, the commands (exact argv), the output folder and modes, caps, the queue,
// the upload routes calling enqueue, the Files listing and index hiding .text, and one real run in the sandbox image (skipped without Docker).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { createDocText, wanted, OCR_SCRIPT } = require('../lib/doc-text');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'doc-text-t-'));
const sbOk = { IMAGE: 'img:test', status: async () => ({ docker: true, imageReady: true }) };
const sbNo = { IMAGE: 'img:test', status: async () => ({ docker: false, imageReady: false }) };
const IDS = () => ({ uid: 1234, gid: 5678 });
const PREFIX = (dir) => ['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--user', '1234:5678', '--tmpfs', '/tmp:rw,size=512m', '--mount', `type=bind,source=${dir},target=/doc,readonly`, 'img:test'];

/** A module with a recording runner. answers(cmd, argv) -> stdout string. */
function make({ answers, sb = sbOk, host = false, setting, ...rest } = {}) {
  const calls = [], logs = [];
  const runner = async (cmd, argv, o) => { calls.push({ cmd, argv, timeout: o.timeout }); return answers(cmd, argv); };
  const dt = createDocText({ runner, getSandbox: () => sb, hasHostTools: () => host, log: (m) => logs.push(m), ids: IDS,
    getSetting: (k) => (k === 'docTextCopies' ? setting : undefined), ...rest });
  return { dt, calls, logs };
}
const toolOf = (argv) => argv[PREFIX('x').length];   // the command after the image in a docker argv
const pagedPdf = (pages, textOf) => (cmd, argv) => {
  if (argv.includes('pdfinfo')) return `Title: x\nPages:          ${pages}\n`;
  if (argv.includes('pdftotext')) return `${textOf(Number(argv[argv.indexOf('-f') + 1]))}\n\f`;
  if (argv.includes('sh')) return 'OCR TEXT for the page';
  return '';
};

test('wanted: only pdf and the picture extensions, any case', () => {
  for (const f of ['a.pdf', 'A.PDF', 'b.png', 'c.JPG', 'd.jpeg', 'e.webp', 'f.tif', 'g.TIFF', '/x/y z/h.Pdf']) assert.ok(wanted(f), f);
  for (const f of ['a.txt', 'b.gif', 'c.docx', 'pdf', 'd.pdf.bak', 'e', '.png.txt']) assert.ok(!wanted(f), f);
});

test('enqueue: queues only the listed extensions, absolute paths, not inside .text, and not when the setting is off', async () => {
  const d = tmp();
  const a = make({ answers: () => '' });
  assert.equal(a.dt.enqueue(path.join(d, 'a.txt')), false);
  assert.equal(a.dt.enqueue('relative.pdf'), false);
  assert.equal(a.dt.enqueue(path.join(d, '.text', 'a.pdf', 'b.png')), false);
  assert.equal(a.dt.enqueue(path.join(d, 'a.PDF')), true);
  assert.equal(a.dt.enqueue(path.join(d, 'a.PDF')), false, 'already waiting');
  await a.dt.idle();
  const off = make({ answers: () => '', setting: false });
  assert.equal(off.dt.enqueue(path.join(d, 'a.pdf')), false, 'docTextCopies=false');
  const on = make({ answers: () => '', setting: undefined });
  assert.equal(on.dt.enqueue(path.join(d, 'b.pdf')), true, 'default on');
  await on.dt.idle();
});

test('enqueue returns before any work is done (never blocks the upload)', async () => {
  const d = tmp(); fs.writeFileSync(path.join(d, 'a.png'), 'x');
  const m = make({ answers: () => 'text' });
  assert.equal(m.dt.enqueue(path.join(d, 'a.png')), true);
  assert.equal(m.calls.length, 0, 'nothing has run yet when enqueue returns');
  await m.dt.idle();
  assert.ok(m.calls.length > 0);
});

test('a text-layer page uses pdftotext; a near-empty page falls back to OCR; exact argv, output folder and modes', async () => {
  const d = tmp(); const f = path.join(d, 'my doc.pdf'); fs.writeFileSync(f, 'pdf');
  const m = make({ answers: pagedPdf(2, (n) => (n === 1 ? 'This page has a real text layer of words' : '  \n ')) });
  const r = await m.dt.process(f);
  assert.equal(r.status, 'done'); assert.deepEqual(r.methods, ['text', 'ocr']);
  assert.deepEqual(m.calls.map((c) => c.cmd), ['docker', 'docker', 'docker', 'docker']);
  assert.deepEqual(m.calls[0].argv, [...PREFIX(d), 'pdfinfo', '/doc/my doc.pdf']);
  assert.deepEqual(m.calls[1].argv, [...PREFIX(d), 'pdftotext', '-layout', '-f', '1', '-l', '1', '/doc/my doc.pdf', '-']);
  assert.deepEqual(m.calls[2].argv, [...PREFIX(d), 'pdftotext', '-layout', '-f', '2', '-l', '2', '/doc/my doc.pdf', '-']);
  assert.deepEqual(m.calls[3].argv, [...PREFIX(d), 'sh', '-c', OCR_SCRIPT, 'sh', '/doc/my doc.pdf', '2']);
  assert.match(OCR_SCRIPT, /pdftoppm -r 200 -png -f "\$2" -l "\$2" "\$1"/); assert.match(OCR_SCRIPT, /tesseract \/tmp\/p-\*\.png - -l eng/);
  const out = path.join(d, '.text', 'my doc.pdf');
  assert.equal(fs.readFileSync(path.join(out, 'page-001.txt'), 'utf8'), 'This page has a real text layer of words\n');
  assert.equal(fs.readFileSync(path.join(out, 'page-002.txt'), 'utf8'), 'OCR TEXT for the page\n');
  assert.equal(fs.statSync(path.join(d, '.text')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  for (const n of ['page-001.txt', 'page-002.txt', 'meta.json']) assert.equal(fs.statSync(path.join(out, n)).mode & 0o777, 0o600, n);
  assert.deepEqual(fs.readdirSync(out).sort(), ['meta.json', 'page-001.txt', 'page-002.txt'], 'no temp files left');
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8')); const st = fs.statSync(f);
  assert.deepEqual({ source: meta.source, size: meta.size, mtimeMs: meta.mtimeMs, pages: meta.pages, methods: meta.methods }, { source: f, size: st.size, mtimeMs: st.mtimeMs, pages: 2, methods: ['text', 'ocr'] });
  assert.ok(!Number.isNaN(Date.parse(meta.madeAt)));
});

test('an image is OCR\'d directly: page-001.txt only, method ocr', async () => {
  const d = tmp(); const f = path.join(d, 'photo.JPG'); fs.writeFileSync(f, 'img');
  const m = make({ answers: () => 'RECEIPT total 72.50\n\f' });
  const r = await m.dt.process(f);
  assert.deepEqual(r.methods, ['ocr']);
  assert.equal(m.calls.length, 1);
  assert.deepEqual(m.calls[0].argv, [...PREFIX(d), 'tesseract', '/doc/photo.JPG', '-', '-l', 'eng']);
  assert.deepEqual(fs.readdirSync(path.join(d, '.text', 'photo.JPG')).sort(), ['meta.json', 'page-001.txt']);
  assert.equal(fs.readFileSync(path.join(d, '.text', 'photo.JPG', 'page-001.txt'), 'utf8'), 'RECEIPT total 72.50\n');
});

test('file names starting with "-", with spaces, quotes or shell characters are single argv entries, never a shell string', async () => {
  const d = tmp();
  for (const name of ['-rf.pdf', '--help.png', 'a b; $(x) `y` "q".pdf']) {
    const f = path.join(d, name); fs.writeFileSync(f, 'x');
    const m = make({ answers: name.endsWith('.png') ? () => 'words words words words' : pagedPdf(1, () => 'plenty of words on this page') });
    await m.dt.process(f);
    for (const c of m.calls) {
      assert.equal(c.cmd, 'docker');
      assert.ok(c.argv.includes(`/doc/${name}`), `the name is one whole argument: ${JSON.stringify(c.argv)}`);
      assert.ok(!c.argv.some((a) => a !== `/doc/${name}` && a.includes(name)), 'and appears nowhere else');
      assert.ok(!c.argv.includes('-c') || c.argv[c.argv.indexOf('-c') + 1] === OCR_SCRIPT, 'the shell script is the constant, never built from the name');
    }
    assert.deepEqual(m.calls[m.calls.length - 1].argv.slice(0, PREFIX(d).length), PREFIX(d));
  }
  const m = make({ answers: () => '' });
  assert.equal((await m.dt.process(d)).status, 'skipped', 'a folder is not a file');
  assert.throws(() => m.dt.steps({ kind: 'host' }, `${d}/..`), /unsafe/);
});

test('host tools (no Docker): run directly by name with argument arrays, absolute file path', async () => {
  const d = tmp(); const f = path.join(d, '-x y.pdf'); fs.writeFileSync(f, 'pdf');
  const m = make({ sb: sbNo, host: true, answers: (cmd, argv) => (cmd === 'pdfinfo' ? 'Pages: 1\n' : 'a page with enough characters in it') });
  await m.dt.process(f);
  assert.deepEqual(m.calls.map((c) => [c.cmd, c.argv]), [['pdfinfo', [f]], ['pdftotext', ['-layout', '-f', '1', '-l', '1', f, '-']]]);
});

test('meta idempotence: same size and mtime does nothing; a changed file is redone', async () => {
  const d = tmp(); const f = path.join(d, 'a.png'); fs.writeFileSync(f, 'one');
  const m = make({ answers: () => 'some words here' });
  assert.equal((await m.dt.process(f)).status, 'done');
  const n = m.calls.length;
  assert.equal((await m.dt.process(f)).status, 'unchanged');
  assert.equal(m.calls.length, n, 'no tool ran the second time');
  fs.writeFileSync(f, 'three'); // size changed
  assert.equal((await m.dt.process(f)).status, 'done');
  assert.ok(m.calls.length > n);
  const t = new Date(Date.now() + 5000); fs.utimesSync(f, t, t); // only mtime changed
  assert.equal((await m.dt.process(f)).status, 'done');
});

test('caps: a file over the size cap and a PDF over the page cap are skipped (logged), nothing written', async () => {
  const d = tmp(); const big = path.join(d, 'big.pdf'); fs.writeFileSync(big, 'x'.repeat(100));
  const a = make({ answers: pagedPdf(1, () => 'text text text text text'), maxBytes: 50 });
  assert.deepEqual(await a.dt.process(big), { status: 'skipped', reason: 'size' });
  assert.equal(a.calls.length, 0); assert.ok(a.logs.some((l) => /over/.test(l)));
  const f = path.join(d, 'long.pdf'); fs.writeFileSync(f, 'x');
  const b = make({ answers: pagedPdf(301, () => 'text text text text text') });
  assert.deepEqual(await b.dt.process(f), { status: 'skipped', reason: 'pages' });
  assert.equal(b.calls.length, 1, 'only pdfinfo ran');
  assert.ok(b.logs.some((l) => /301 pages/.test(l)));
  assert.ok(!fs.existsSync(path.join(d, '.text')));
  const c = make({ answers: pagedPdf(300, () => 'text text text text text') });
  assert.equal((await c.dt.process(f)).status, 'done', '300 pages is allowed');
});

test('the queue runs one file at a time, in order', async () => {
  const d = tmp(); let active = 0, peak = 0; const order = [];
  const names = ['1.png', '2.png', '3.png'];
  for (const n of names) fs.writeFileSync(path.join(d, n), n);
  const m = make({ answers: async () => 'unused' });
  const dt = createDocText({ runner: async (cmd, argv) => { active++; peak = Math.max(peak, active); order.push(argv[argv.indexOf('tesseract') + 1]); await new Promise((r) => setTimeout(r, 15)); active--; return 'some words here'; },
    getSandbox: () => sbOk, log: () => {}, ids: IDS, getSetting: () => undefined });
  for (const n of names) assert.equal(dt.enqueue(path.join(d, n)), true);
  await dt.idle();
  assert.equal(peak, 1); assert.deepEqual(order, names.map((n) => `/doc/${n}`));
  for (const n of names) assert.ok(fs.existsSync(path.join(d, '.text', n, 'meta.json')));
  void m;
});

test('a file that takes too long is abandoned: nothing written, the queue goes on; each run gets the remaining time as its limit', async () => {
  const d = tmp(); fs.writeFileSync(path.join(d, 'slow.png'), 's'); fs.writeFileSync(path.join(d, 'ok.png'), 'o');
  const seen = []; const logs = [];
  const dt = createDocText({ fileTimeoutMs: 40, getSandbox: () => sbOk, log: (m) => logs.push(m), ids: IDS, getSetting: () => undefined,
    runner: async (cmd, argv, { timeout }) => {
      seen.push(timeout);
      if (argv.includes('/doc/slow.png')) { await new Promise((r) => setTimeout(r, 80)); const e = new Error('killed'); e.timedOut = true; throw e; }
      return 'fine words here';
    } });
  dt.enqueue(path.join(d, 'slow.png')); dt.enqueue(path.join(d, 'ok.png'));
  await dt.idle();
  assert.ok(seen[0] <= 40 && seen[0] > 0);
  assert.ok(!fs.existsSync(path.join(d, '.text', 'slow.png')));
  assert.ok(fs.existsSync(path.join(d, '.text', 'ok.png', 'page-001.txt')));
  assert.ok(logs.some((l) => /abandoned/.test(l)));
  assert.equal(require('../lib/doc-text').FILE_TIMEOUT_MS, 10 * 60 * 1000);
});

test('no Docker image and no host tools: skipped without error, one log line, nothing written', async () => {
  const d = tmp(); fs.writeFileSync(path.join(d, 'a.png'), 'x'); fs.writeFileSync(path.join(d, 'b.pdf'), 'y');
  const m = make({ sb: sbNo, host: false, answers: () => { throw new Error('must not run'); } });
  assert.equal((await m.dt.process(path.join(d, 'a.png'))).status, 'unavailable');
  assert.equal((await m.dt.process(path.join(d, 'b.pdf'))).status, 'unavailable');
  m.dt.enqueue(path.join(d, 'a.png')); m.dt.enqueue(path.join(d, 'b.pdf')); await m.dt.idle();
  assert.equal(m.calls.length, 0); assert.equal(m.logs.length, 1, 'one line per start, not per file');
  assert.ok(!fs.existsSync(path.join(d, '.text')));
  const broken = make({ sb: { IMAGE: 'x', status: async () => { throw new Error('docker gone'); } }, answers: () => '' });
  assert.equal((await broken.dt.process(path.join(d, 'a.png'))).status, 'unavailable');
});

test('a folder path with a colon still binds (--mount, not -v); a comma in the folder is skipped with one log line', async () => {
  // colon: handled — the --mount value carries it, and the argv keeps the source as one entry
  const base = tmp(); const colonDir = path.join(base, 'with:colon'); fs.mkdirSync(colonDir);
  const f = path.join(colonDir, 'a.pdf'); fs.writeFileSync(f, 'pdf');
  const m = make({ answers: pagedPdf(1, () => 'a page with plenty of real words on it') });
  const r = await m.dt.process(f);
  assert.equal(r.status, 'done');
  assert.ok(m.calls.length > 0);
  const mount = m.calls[0].argv;
  assert.equal(mount[mount.indexOf('--mount') + 1], `type=bind,source=${colonDir},target=/doc,readonly`);
  assert.ok(!m.calls[0].argv.includes('-v'), 'no -v bind left in the argv');

  // comma: --mount's comma syntax cannot carry it — skipped, one log line, nothing run
  const commaDir = path.join(base, 'with,comma'); fs.mkdirSync(commaDir);
  const g = path.join(commaDir, 'b.pdf'); fs.writeFileSync(g, 'pdf');
  const c = make({ answers: () => { throw new Error('must not run'); } });
  assert.deepEqual(await c.dt.process(g), { status: 'skipped', reason: 'folder' });
  assert.equal(c.calls.length, 0);
  assert.equal(c.logs.length, 1);
  assert.ok(c.logs[0].includes(g) && /cannot be mounted/.test(c.logs[0]));
  assert.ok(!fs.existsSync(path.join(commaDir, '.text')));
});

test('the Files upload route calls enqueue after a successful save; the chat picture route does not (saved in data/uploads, not the Files folder)', () => {
  const server = read('server.js');
  const at = server.indexOf("pathname === '/api/files/upload' && req.method === 'POST'");
  const block = server.slice(at, server.indexOf("'/api/files/download'", at));
  const save = block.indexOf('files.saveStream'), fail = block.indexOf('if (!r.ok) return fail(r)'), enq = block.indexOf("require('./lib/doc-text').enqueue(target.abs)"), ret = block.indexOf('return jsonResponse(res, 200, r)');
  assert.ok(save > 0 && save < fail && fail < enq && enq < ret, 'enqueue sits after the failed-save return and before the response');
  const sdk = read('lib/sdk-chat.js');
  assert.ok(!/require\('\.\/doc-text'\)\.enqueue/.test(sdk), 'sdk-chat.js no longer enqueues chat pictures (they land in the hub data/uploads folder, not the agent Files folder)');
  assert.match(sdk, /const p = saveUploadedImage\(imgData\);\s*\n\s*if \(p\) \{ imagePaths\.push\(p\); uploadedPaths\.push\(p\); \}/);
});

test('the Files panel listing and the Files folder index hide a .text folder', () => {
  const { createFiles } = require('../lib/files');
  const records = require('../lib/records');
  const home = tmp(); const files = createFiles({ hubHome: home, getUser: () => null, maxUploadBytes: () => 1024 });
  const root = path.join(home, 'share', 'agent1'); fs.mkdirSync(path.join(root, '.text', 'a.pdf'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.pdf'), 'pdf'); fs.writeFileSync(path.join(root, '.text', 'a.pdf', 'page-001.txt'), 'hello');
  const l = files.list(root, '');
  assert.deepEqual(l.entries.map((e) => e.name), ['a.pdf']);
  const idx = records.filesIndex(root, { zone: 'UTC' });
  assert.ok(idx.includes('a.pdf')); assert.ok(!idx.includes('.text') && !idx.includes('page-001'));
});

test('hasTextCopies: true for .text at the root or one level down, false for empty, missing, too deep and a file named .text', () => {
  const { hasTextCopies } = require('../lib/doc-text');
  const empty = tmp();
  assert.strictEqual(hasTextCopies(empty), false, 'empty folder');
  const none = tmp(); fs.mkdirSync(path.join(none, 'x'));
  assert.strictEqual(hasTextCopies(none), false, 'a subfolder without .text');
  const mk = (p) => { const parts = []; let acc = p; while (!fs.existsSync(acc)) { parts.push(acc); acc = path.dirname(acc); } parts.reverse().forEach((d) => fs.mkdirSync(d)); };   // the data guard's mkdirSync does not forward recursive
  const atRoot = tmp(); mk(path.join(atRoot, '.text', 'a.pdf'));
  assert.strictEqual(hasTextCopies(atRoot), true, '.text directly in the folder');
  const inSub = tmp(); mk(path.join(inSub, 'sub', '.text', 'a.pdf'));
  assert.strictEqual(hasTextCopies(inSub), true, '.text one level down');
  const tooDeep = tmp(); mk(path.join(tooDeep, 'a', 'b', '.text'));
  assert.strictEqual(hasTextCopies(tooDeep), false, '.text two levels down is not seen (not walked deeper)');
  assert.strictEqual(hasTextCopies(path.join(tmp(), 'missing')), false, 'missing folder: errors are false');
  const named = tmp(); fs.writeFileSync(path.join(named, '.text'), 'x');
  assert.strictEqual(hasTextCopies(named), false, 'a file named .text does not count');
});

test('hasTextCopies: the answer is cached per folder for 60 s', () => {
  const { hasTextCopies } = require('../lib/doc-text');
  const d = tmp();
  const now = { t: Date.now() };
  const realNow = Date.now; Date.now = () => now.t;   // a stubbed clock so the TTL can be driven precisely
  try {
    assert.strictEqual(hasTextCopies(d), false);
    fs.mkdirSync(path.join(d, '.text'));
    now.t += 30 * 1000;
    assert.strictEqual(hasTextCopies(d), false, 'within 60 s the cached answer is returned, the disk is not re-walked');
    now.t += 60 * 1000;
    assert.strictEqual(hasTextCopies(d), true, 'after the TTL the folder is walked again');
  } finally { Date.now = realNow; }
});

test('guidance: the .text hint is in the Files folder section only when that folder has text copies, and not in the boxed line; the setting defaults on', () => {
  const { BOX_PDF_LINE, DOC_TEXT_HINT } = require('../lib/box-guidance');
  assert.equal(DOC_TEXT_HINT, 'Uploaded PDFs and photos of documents also get text copies, one file per page, in a .text folder beside them: rg -n "word" .text finds a file and page.');
  assert.ok(!BOX_PDF_LINE.includes(DOC_TEXT_HINT), 'boxed agents get the hint once, via the Files folder section');
  // The hint was previously unconditional: every agent was told .text copies exist even when their Files
  // folder had none. It is now shown only when hasTextCopies(filesRoot) is true (one level down at most,
  // cached 60 s) — the section must gate the hint on that check, and nothing else in the section changes.
  assert.match(read('lib/agents.js'), /const hint = require\('\.\/doc-text'\)\.hasTextCopies\(filesRoot\) \? ` \$\{require\('\.\/box-guidance'\)\.DOC_TEXT_HINT\}` : '';/);
  assert.match(read('lib/agents.js'), /Keep deliverables for the owner here\.\$\{hint\}\\n\\n\$\{fileMentionRule\(filesRoot\)\}/);
  assert.match(read('lib/doc-text.js'), /getSetting\('docTextCopies'\) !== false/);
});

// ── one real run against a sealed container from the test image (skipped when it is not there) ──
const TEST_IMAGE = 'rivet-box-test:pdf';
const hasImage = spawnSync('docker', ['image', 'inspect', TEST_IMAGE], { stdio: 'ignore' }).status === 0;
const hasPil = spawnSync('python3', ['-I', '-c', 'import PIL'], { stdio: 'ignore' }).status === 0;
test('REAL run in rivet-box-test:pdf: a text-layer page, a scanned page and a photo get page files', { skip: !(hasImage && hasPil) && 'needs docker, the test image and Pillow', timeout: 240000 }, async () => {
  process.env.HUB_SANDBOX_IMAGE = TEST_IMAGE;
  const { createSandbox } = require('../lib/sandbox');
  const base = '/tmp/rivet-pdf-b-test'; fs.mkdirSync(base, { recursive: true });
  const d = fs.mkdtempSync(path.join(base, 'run-'));
  const fx = spawnSync('python3', ['-I', path.join(__dirname, 'doc-text-fixtures.py'), d]);
  assert.equal(fx.status, 0, String(fx.stderr));
  const logs = [];
  const dt = createDocText({ getSandbox: () => createSandbox({ image: TEST_IMAGE }), getSetting: () => undefined, log: (m) => { logs.push(m); } });
  assert.equal(dt.enqueue(path.join(d, 'two-page.pdf')), true);
  assert.equal(dt.enqueue(path.join(d, 'receipt photo.png')), true);
  await dt.idle();
  const show = (rel) => { const p = path.join(d, '.text', rel); return fs.readFileSync(p, 'utf8'); };
  const meta = JSON.parse(show('two-page.pdf/meta.json'));
  console.log('RESULT', JSON.stringify({ dir: d, logs, files: { pdf: fs.readdirSync(path.join(d, '.text', 'two-page.pdf')), png: fs.readdirSync(path.join(d, '.text', 'receipt photo.png')) }, pdfMethods: meta.methods,
    p1: show('two-page.pdf/page-001.txt'), p2: show('two-page.pdf/page-002.txt'), png: show('receipt photo.png/page-001.txt') }, null, 1));
  assert.deepEqual(meta.methods, ['text', 'ocr']);
  assert.match(show('two-page.pdf/page-001.txt'), /PAGE ONE alpha 4417/);
  assert.match(show('two-page.pdf/page-002.txt'), /SCANNED delta 8850/);
  assert.match(show('receipt photo.png/page-001.txt'), /RECEIPT total 72\.50/);
  assert.equal(JSON.parse(show('receipt photo.png/meta.json')).methods[0], 'ocr');
  assert.equal(fs.statSync(path.join(d, '.text', 'two-page.pdf', 'page-002.txt')).mode & 0o777, 0o600);
});
