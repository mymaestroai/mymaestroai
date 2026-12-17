'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const guidesPath = path.join(repoRoot, 'templates', 'provider-guides.json');
const fixturePath = path.join(repoRoot, 'test', 'fixtures', 'provider-guide-links.json');
const checkerPath = path.join(repoRoot, 'scripts', 'check-provider-guide-links.js');

const guides = JSON.parse(fs.readFileSync(guidesPath, 'utf8'));
const guideUrls = new Map(guides.providers.map((p) => [p.url, p.id]));
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

test('every guide url appears in the fixture with value ok and https://', () => {
  assert.strictEqual(fixture.checked, '2026-12-02');
  for (const [url] of guideUrls) {
    assert.strictEqual(fixture.urls[url], 'ok', `fixture missing or not ok: ${url}`);
    assert.ok(url.startsWith('https://'), `guide url must start with https://: ${url}`);
  }
});

test('fixture lists no url that is not in the guides', () => {
  for (const url of Object.keys(fixture.urls)) {
    assert.ok(guideUrls.has(url), `fixture url not in guides: ${url}`);
  }
});

test('checker script exists and uses only fetch for the guide urls', () => {
  assert.ok(fs.existsSync(checkerPath), 'checker script must exist');
  const src = fs.readFileSync(checkerPath, 'utf8');
  assert.ok(!/require\s*\(\s*['"]child_process['"]/.test(src), 'checker must not require child_process');
  assert.ok(!/require\s*\(\s*['"]http['"]/.test(src), 'checker must not require the http module');
  assert.ok(!/require\s*\(\s*['"]https['"]/.test(src), 'checker must not require the https module');
  assert.ok(src.includes("redirect: 'manual'"), 'checker must not follow redirects');
  assert.ok(/fetch\s*\(/.test(src), 'checker must use fetch for the guide urls');
});
