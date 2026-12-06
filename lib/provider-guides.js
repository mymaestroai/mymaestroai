'use strict';
// Provider sign-up guides (templates/provider-guides.json): for each provider, the steps to get a key or a subscription.
// Words only, no secrets. The file is read once; a missing or broken file gives an empty list and never throws.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'templates', 'provider-guides.json');
const KINDS = ['key', 'subscription'];
const EMPTY = () => ({ checked: null, providers: [] });

function isText(v) { return typeof v === 'string' && v.trim() !== ''; }

/** True if the guide has the right shape. */
function validGuide(g) {
  return !!g && typeof g === 'object' && !Array.isArray(g)
    && isText(g.id) && KINDS.includes(g.kind)
    && isText(g.name) && isText(g.oneLine) && isText(g.urlLabel) && isText(g.back)
    && Array.isArray(g.steps) && g.steps.length > 0 && g.steps.every(isText)
    && typeof g.url === 'string' && g.url.startsWith('https://');
}

/** Reads and checks a file; returns { checked, providers } and never throws. */
function loadFile(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.providers)) return EMPTY();
    const seen = new Set();
    for (const g of doc.providers) {
      if (!validGuide(g) || seen.has(g.id)) return EMPTY();
      seen.add(g.id);
    }
    return { checked: isText(doc.checked) ? doc.checked : null, providers: doc.providers };
  } catch (_) { return EMPTY(); }
}

let cache = null;
function all() { if (!cache) cache = loadFile(FILE); return cache; }
function get(id) { return all().providers.find(g => g.id === id) || null; }

module.exports = { all, get, loadFile, validGuide, FILE };
