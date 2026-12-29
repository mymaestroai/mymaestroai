#!/usr/bin/env node
'use strict';

// Lockbox report: what the command boxes would have refused.
// Reads only. No command text and no file names ever reach the output.

const fs = require('fs');
const os = require('os');
const path = require('path');

const daily = require('../lib/lockbox/daily.js');

const USAGE =
  'usage: lockbox-report.js [--hub DIR] [--agent NAME] [--days N] [--from-log] [--json]';

const DEFAULT_HUB = path.resolve(__dirname, '..');

// Areas for --from-log, in the same order the hub judge uses.
function logAreas(home, hub) {
  const h = typeof home === 'string' ? home : os.homedir();
  const r = typeof hub === 'string' ? hub : DEFAULT_HUB;
  return [
    ['~/.claude', path.join(h, '.claude')],
    ['~/.codex', path.join(h, '.codex')],
    ['~/.ssh', path.join(h, '.ssh')],
    ['hub data', path.join(r, 'data')],
    ['workspaces', path.join(r, 'workspaces')],
    ['hub code', r],
    ['~/.cache', path.join(h, '.cache')],
    ['~/.config', path.join(h, '.config')],
    ['home', h],
  ];
}

function fail(message) {
  const err = new Error(message);
  err.exitCode = 2;
  err.usage = USAGE;
  return err;
}

// Pure. Throws an Error with exitCode 2 and a usage line on anything unknown.
function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    hub: DEFAULT_HUB,
    agent: null,
    days: null,
    fromLog: false,
    json: false,
  };
  let i = 0;
  const need = (name) => {
    if (i + 1 >= args.length) throw fail(name + ' needs a value');
    const value = args[i + 1];
    if (typeof value === 'string' && value.startsWith('--')) throw fail(name + ' needs a value');
    i += 2;
    return value;
  };
  while (i < args.length) {
    const a = args[i];
    if (a === '--hub') {
      out.hub = path.resolve(need(a));
    } else if (a === '--agent') {
      const v = need(a);
      if (!v) throw fail('--agent needs a value');
      out.agent = v;
    } else if (a === '--days') {
      const raw = need(a);
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) throw fail('--days needs a whole number of days');
      out.days = n;
    } else if (a === '--from-log') {
      out.fromLog = true;
      i += 1;
    } else if (a === '--json') {
      out.json = true;
      i += 1;
    } else {
      throw fail('unknown option: ' + a);
    }
  }
  return out;
}

// Sum daily rows by agent, rule, area. days seen counts distinct days.
// Pure. Sorted by commands, highest first; ties keep a stable order.
function sumRows(rows) {
  const byKey = new Map();
  for (const r of rows || []) {
    if (!r || typeof r !== 'object') continue;
    const key = JSON.stringify([r.agent, r.rule, r.area]);
    let row = byKey.get(key);
    if (!row) {
      row = { agent: r.agent, rule: r.rule, area: r.area, places: 0, commands: 0, days: new Set() };
      byKey.set(key, row);
    }
    row.places += Number(r.places) || 0;
    row.commands += Number(r.commands) || 0;
    if (typeof r.day === 'string') row.days.add(r.day);
  }
  const out = [...byKey.values()].map((row) => ({
    agent: row.agent,
    rule: row.rule,
    area: row.area,
    places: row.places,
    commands: row.commands,
    days: row.days.size,
  }));
  out.sort((x, y) => {
    if (y.commands !== x.commands) return y.commands - x.commands;
    if (x.agent !== y.agent) return x.agent < y.agent ? -1 : 1;
    if (x.rule !== y.rule) return x.rule < y.rule ? -1 : 1;
    return x.area < y.area ? -1 : x.area > y.area ? 1 : 0;
  });
  return out;
}

// Counts from the watch logs instead of the daily files.
// A command is the same ts+cmd+agent; places are the lines. areas decides the label.
// Pure except for the two files it reads (hub data/lockbox).
function fromLog({ hub, agent, areas, fs: fsx = fs } = {}) {
  const dir = path.join(hub, 'data', 'lockbox');
  const files = [path.join(dir, 'watch.jsonl'), path.join(dir, 'watch.jsonl.1')];
  const areaList = Array.isArray(areas) ? areas : logAreas(os.homedir(), hub);
  const byKey = new Map();

  for (const file of files) {
    let text;
    try {
      const st = fsx.lstatSync(file);
      if (!st.isFile()) continue;
      text = fsx.readFileSync(file, 'utf8');
    } catch (_e) {
      continue; // missing or unreadable: skip the file
    }
    for (const raw of text.split('\n')) {
      if (!raw) continue;
      let o;
      try {
        o = JSON.parse(raw);
      } catch (_e) {
        continue; // bad line: skip
      }
      if (o === null || typeof o !== 'object' || Array.isArray(o)) continue;
      if (o.rule === 'more') continue; // the count line is not a refusal
      if (typeof o.agent !== 'string' || typeof o.rule !== 'string') continue;
      if (typeof agent === 'string' && o.agent !== agent) continue;
      const area = daily.areaOf(typeof o.path === 'string' ? o.path : '', areaList);
      const key = JSON.stringify([o.agent, o.rule, area]);
      let row = byKey.get(key);
      if (!row) {
        row = { agent: o.agent, rule: o.rule, area, places: 0, commands: 0, days: new Set(), seen: new Set() };
        byKey.set(key, row);
      }
      row.places += 1;
      const cmdKey = JSON.stringify([typeof o.ts === 'string' ? o.ts : '', typeof o.cmd === 'string' ? o.cmd : '']);
      if (!row.seen.has(cmdKey)) {
        row.seen.add(cmdKey);
        row.commands += 1;
      }
      if (typeof o.ts === 'string' && o.ts.length >= 10) {
        const d = new Date(o.ts);
        if (!Number.isNaN(d.getTime())) row.days.add(daily.dayOf(d));
      }
    }
  }

  const rows = [...byKey.values()].map((row) => ({
    agent: row.agent,
    rule: row.rule,
    area: row.area,
    places: row.places,
    commands: row.commands,
    days: row.days.size,
  }));
  rows.sort((x, y) => {
    if (y.commands !== x.commands) return y.commands - x.commands;
    if (x.agent !== y.agent) return x.agent < y.agent ? -1 : 1;
    if (x.rule !== y.rule) return x.rule < y.rule ? -1 : 1;
    return x.area < y.area ? -1 : x.area > y.area ? 1 : 0;
  });
  return rows;
}

// Plain table text. "No counts yet." when there is nothing.
function table(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return 'No counts yet.';
  const head = ['agent', 'rule', 'area', 'places', 'commands', 'days'];
  const cells = list.map((r) => [
    String(r.agent == null ? '' : r.agent),
    String(r.rule == null ? '' : r.rule),
    String(r.area == null ? '' : r.area),
    String(r.places),
    String(r.commands),
    String(r.days),
  ]);
  const widths = head.map((h, i) =>
    Math.max(h.length, ...cells.map((c) => c[i].length)),
  );
  const line = (parts) => parts.map((p, i) => p.padEnd(widths[i])).join('  ').trimEnd();
  const lines = [line(head)];
  lines.push(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const c of cells) lines.push(line(c));
  return lines.join('\n');
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err && err.exitCode === 2) {
      process.stderr.write(USAGE + '\n');
      process.exit(2);
    }
    throw err;
  }

  let rows;
  if (opts.fromLog) {
    rows = fromLog({ hub: opts.hub, agent: opts.agent || undefined, areas: logAreas(os.homedir(), opts.hub) });
  } else {
    const dailyRows = daily.read({
      hubRoot: opts.hub,
      days: opts.days == null ? daily.KEEP_DAYS : opts.days,
      agent: opts.agent || undefined,
      now: new Date(),
    });
    rows = sumRows(dailyRows);
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify({ rows }, null, 2) + '\n');
  } else {
    process.stdout.write(table(rows) + '\n');
  }
}

module.exports = { parseArgs, sumRows, fromLog, table, logAreas, USAGE };

if (require.main === module) {
  main(process.argv.slice(2));
}