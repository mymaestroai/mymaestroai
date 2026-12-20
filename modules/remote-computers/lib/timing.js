'use strict';
// Per-stage timing for the screenshot and batch tools: where a call spends its wall time. Numbers and fixed stage names only (never typed text, keys,
// coordinates or agent names). createTimer() is the clock; createTimingLog() writes one JSON row per call to a file in the module's home folder.
const fs = require('node:fs');

const EXTRA_KEY = /^[A-Za-z][A-Za-z0-9_]{0,19}$/;
const EXTRA_STR = /^[A-Za-z0-9_.:-]{1,24}$/;

// mark(name, extra?) records the whole milliseconds since the timer started; sub(prefix) is a child that records `prefix.name` on the same clock and rows.
function createTimer(now = Date.now) {
  const t0 = now();
  const list = [];   // { name, ms, extra? }
  const make = (prefix) => {
    const full = (name) => (prefix ? `${prefix}.${name}` : String(name));
    return {
      mark(name, extra) {
        let n = full(name), k = 1;
        while (list.some((r) => r.name === n)) { k++; n = `${full(name)}#${k}`; }   // a stage that happens twice keeps both
        const row = { name: n, ms: Math.max(0, Math.round(now() - t0)) };
        if (extra && typeof extra === 'object') {
          const e = {};
          for (const [key, v] of Object.entries(extra)) {
            if (!EXTRA_KEY.test(key)) continue;
            if (typeof v === 'number' && Number.isFinite(v)) e[key] = Math.round(v);
            else if (typeof v === 'boolean') e[key] = v ? 1 : 0;
            else if (typeof v === 'string' && EXTRA_STR.test(v)) e[key] = v;
          }
          if (Object.keys(e).length) row.extra = e;
        }
        list.push(row);
        return row.ms;
      },
      sub: (p) => make(full(p)),
      rows: () => list.map((r) => ({ name: r.name, ms: r.ms, ...(r.extra ? { extra: { ...r.extra } } : {}) })),
      summary: () => list.map((r) => `${r.name}=${r.ms}${r.extra ? ' ' + Object.entries(r.extra).map(([k, v]) => `${r.name}.${k}=${v}`).join(' ') : ''}`).join(' '),
      // { stage: ms, "stage.counter": value }
      stages() {
        const o = {};
        for (const r of list) { o[r.name] = r.ms; if (r.extra) for (const [k, v] of Object.entries(r.extra)) o[`${r.name}.${k}`] = v; }
        return o;
      },
    };
  };
  return make('');
}

const MAX_BYTES = 1024 * 1024;
const C = fs.constants;

// Appends one row per call to <file>; over maxBytes the file is rewritten with its newest half. A failure is logged once and never thrown.
function createTimingLog({ file, log = () => {}, now = Date.now, maxBytes = MAX_BYTES } = {}) {
  let said = false;
  const fail = (e) => { if (!said) { said = true; log('timings could not be written:', String((e && (e.code || e.message)) || 'error').slice(0, 80)); } };
  const NOFOLLOW = C.O_NOFOLLOW || 0;
  function trim() {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n').filter(Boolean);
    const keep = lines.slice(Math.ceil(lines.length / 2));
    const fd = fs.openSync(file, C.O_WRONLY | C.O_TRUNC | NOFOLLOW, 0o600);
    try { fs.writeSync(fd, keep.length ? keep.join('\n') + '\n' : ''); } finally { fs.closeSync(fd); }
  }
  function record({ tool, pc, ok, timer }) {
    try {
      if (timer && typeof timer.summary === 'function') log(`timing ${tool} ${pc} ${timer.summary()}`);
    } catch (e) { /* the log never fails a tool */ }
    if (!file) return;
    try {
      const dir = fs.lstatSync(require('node:path').dirname(file));   // a link where the folder goes is refused, as for the private pictures
      if (!dir.isDirectory()) throw Object.assign(new Error('not a plain folder'), { code: 'ENOTPLAIN' });
      const row = { t: new Date(now()).toISOString(), tool, pc, ok: !!ok, stages: timer.stages() };
      const fd = fs.openSync(file, C.O_WRONLY | C.O_APPEND | C.O_CREAT | NOFOLLOW, 0o600);
      let size;
      try { fs.writeSync(fd, JSON.stringify(row) + '\n'); size = fs.fstatSync(fd).size; } finally { fs.closeSync(fd); }
      try { fs.chmodSync(file, 0o600); } catch { /* not ours to change */ }
      if (size > maxBytes) trim();
    } catch (e) { fail(e); }
  }
  return { record };
}

module.exports = { createTimer, createTimingLog, MAX_BYTES };
