#!/usr/bin/env node
'use strict';
// The feature guide's build step.
//   node scripts/build-feature-guide.js            writes docs/FEATURES.md from templates/features.json
//   node scripts/build-feature-guide.js --check    exits 1 when docs/FEATURES.md differs from what would be written
//   node scripts/build-feature-guide.js --baseline writes templates/feature-guide-baseline.json: everything that exists today
//                                                  (settings record ids, hub tools, add-on modules, top-level pages) and so needs
//                                                  no feature entry. Run it only to mark something as "not a feature" on purpose.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'FEATURES.md');
const BASELINE = path.join(ROOT, 'templates', 'feature-guide-baseline.json');

function baseline() {
  // The tool modules load from a throwaway copy of lib/, so nothing under this install's data/ is touched.
  const { makeIsolatedInstall } = require('../test/helpers/isolated-install');
  const { hubToolNames } = require('../test/helpers/hub-tool-names');
  const iso = makeIsolatedInstall('feature-guide-baseline-');
  try {
    const records = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'settings-records.json'), 'utf8')).records.map((r) => r.id).sort();
    const modules = fs.readdirSync(path.join(ROOT, 'modules'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(ROOT, 'modules', d.name, 'module.json')))
      .map((d) => JSON.parse(fs.readFileSync(path.join(ROOT, 'modules', d.name, 'module.json'), 'utf8')).id || d.name).sort();
    const pages = fs.readdirSync(ROOT).filter((f) => f.endsWith('.html')).sort();
    return { records, tools: hubToolNames(iso.lib), modules, pages };
  } finally { try { fs.rmSync(iso.root, { recursive: true, force: true }); } catch { /* temp folder */ } }
}

function main(argv) {
  if (argv.includes('--baseline')) {
    fs.writeFileSync(BASELINE, `${JSON.stringify(baseline(), null, 2)}\n`);
    console.log(`wrote ${path.relative(ROOT, BASELINE)}`);
    return 0;
  }
  const guide = require('../lib/feature-guide');
  const text = guide.toMarkdown(guide.load().features);
  if (argv.includes('--check')) {
    let have = null; try { have = fs.readFileSync(OUT, 'utf8'); } catch { /* missing */ }
    if (have === text) return 0;
    console.error('docs/FEATURES.md is out of date: run node scripts/build-feature-guide.js');
    return 1;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text);
  console.log(`wrote ${path.relative(ROOT, OUT)}`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
module.exports = { baseline, main };
