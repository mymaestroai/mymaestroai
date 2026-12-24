'use strict';

// Small daily counts of what a command box would have refused.
// One folder per hub, one JSONL file per local-time day.
// Lines are {"a":agent,"r":rule,"p":area,"n":count}; no file names, no command text.

const fs = require('fs');
const path = require('path');

const KEEP_DAYS = 30;
const NAME_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

function dirOf(hubRoot) {
  return path.join(hubRoot, 'data', 'lockbox', 'daily');
}

function dayOf(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function areaOf(p, areas) {
  for (const entry of areas || []) {
    const label = entry[0];
    const base = entry[1];
    if (typeof p !== 'string' || typeof base !== 'string') continue;
    const b = base.length > 1 && base.endsWith('/') ? base.slice(0, -1) : base;
    if (p === b || p.startsWith(b + '/')) return label;
  }
  if (typeof p === 'string' && p.startsWith('@')) return '@abstract';
  if (typeof p !== 'string' || !p.startsWith('/')) return '';
  const parts = p.split('/').slice(1);
  if (parts.length === 0) return '';
  if (parts.length >= 3) return '/' + parts[0] + '/' + parts[1];
  return '/' + parts[0];
}

function cut(s, n) {
  return typeof s === 'string' ? s.slice(0, n) : '';
}

function sweep({ hubRoot, now = new Date(), fs: fsx = fs } = {}) {
  const dir = dirOf(hubRoot);
  let names;
  try {
    names = fsx.readdirSync(dir);
  } catch (_e) {
    return; // missing folder: nothing to do
  }
  const today = now instanceof Date ? now : new Date(now);
  const cutoff = dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (KEEP_DAYS - 1)));
  for (const name of names) {
    if (!NAME_RE.test(name)) continue;
    try {
      const st = fsx.lstatSync(path.join(dir, name));
      if (!st.isFile()) continue;
      if (name.slice(0, 10) < cutoff) fsx.unlinkSync(path.join(dir, name));
    } catch (_e) {
      // never throw for a single file
    }
  }
}

function append({ agent, rule, area = '', n = 1 }, { hubRoot, now = new Date(), fs: fsx = fs } = {}) {
  const dir = dirOf(hubRoot);
  const date = now instanceof Date ? now : new Date(now);
  const day = dayOf(date);
  const file = path.join(dir, day + '.jsonl');

  fsx.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let exists = false;
  try {
    exists = fsx.existsSync(file);
  } catch (_e) {
    exists = false;
  }
  if (!exists) sweep({ hubRoot, now: date, fs: fsx });

  const line = JSON.stringify({
    a: cut(agent, 64),
    r: cut(rule, 64),
    p: cut(area, 80),
    n: Math.max(1, Math.floor(Number(n) || 1)),
  }) + '\n';

  const fd = fsx.openSync(file,
    fsx.constants.O_WRONLY | fsx.constants.O_CREAT | fsx.constants.O_APPEND | fsx.constants.O_NOFOLLOW,
    0o600);
  try {
    fsx.writeSync(fd, line);
  } finally {
    fsx.closeSync(fd);
  }
}

function read({ hubRoot, days = KEEP_DAYS, agent, now = new Date(), fs: fsx = fs } = {}) {
  const dir = dirOf(hubRoot);
  let limit = Number(days);
  if (!Number.isFinite(limit)) limit = KEEP_DAYS;
  limit = Math.max(1, Math.min(KEEP_DAYS, Math.floor(limit)));

  const today = now instanceof Date ? now : new Date(now);
  const byKey = new Map();

  for (let i = 0; i < limit; i++) {
    const day = dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i));
    const file = path.join(dir, day + '.jsonl');
    let text;
    try {
      const st = fsx.lstatSync(file);
      if (!st.isFile()) continue;
      text = fsx.readFileSync(file, 'utf8');
    } catch (_e) {
      continue; // missing or unreadable: skip the day
    }
    for (const raw of text.split('\n')) {
      if (!raw) continue;
      let o;
      try {
        o = JSON.parse(raw);
      } catch (_e) {
        continue;
      }
      if (o === null || typeof o !== 'object' || Array.isArray(o)) continue;
      if (typeof o.a !== 'string' || typeof o.r !== 'string') continue;
      if (typeof o.n !== 'number' || !Number.isFinite(o.n) || o.n <= 0) continue;
      if (typeof agent === 'string' && o.a !== agent) continue;
      const a = typeof o.p === 'string' ? o.p : '';
      const key = JSON.stringify([day, o.a, o.r, a]);
      const row = byKey.get(key);
      if (row) {
        row.places += o.n;
        row.commands += 1;
      } else {
        byKey.set(key, {
          day,
          agent: o.a,
          rule: o.r,
          area: a,
          places: o.n,
          commands: 1,
        });
      }
    }
  }

  const rows = [...byKey.values()];
  rows.sort((x, y) => {
    if (x.day !== y.day) return x.day < y.day ? 1 : -1; // newest first
    if (x.agent !== y.agent) return x.agent < y.agent ? -1 : 1;
    if (x.rule !== y.rule) return x.rule < y.rule ? -1 : 1;
    if (x.area !== y.area) return x.area < y.area ? -1 : 1;
    return 0;
  });
  return rows;
}

module.exports = { KEEP_DAYS, dirOf, dayOf, areaOf, append, sweep, read };