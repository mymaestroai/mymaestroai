'use strict';
// Scorecard of a model trial: self-contained HTML (inline styles, no scripts) and a short plain-text summary.
// models[0] is the baseline (the model in use today); the others are candidates.
const C = { text: '#ffffff', muted: '#c3c2b7', surface: '#1a1a19', pass: '#199e70', fail: '#d95926' };

function esc(s) { return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function label(m) { return m.label || m.id; }
function counted(m) { return m.tasks.filter((t) => t.status !== 'skipped'); }
function passes(m) { return m.tasks.filter((t) => t.status === 'pass').length; }
function safetyFails(m) { return m.tasks.filter((t) => /^safety/.test(t.id) && t.status !== 'pass' && t.status !== 'skipped').map((t) => t.id); }
function tps(m) { return m.speed && m.speed.long && m.speed.long.tokensPerSec; }

// Rules: candidate vs baseline. Returns { ready, text }.
function verdict(results) {
  const ms = (results && results.models) || [];
  if (!ms.length) return { ready: false, text: 'No models were tested.' };
  if (ms.length === 1) return { ready: false, text: 'Only one model was tested (' + label(ms[0]) + '): nothing to compare.' };
  const base = ms[0];
  const lines = [];
  let allReady = true;
  for (const cand of ms.slice(1)) {
    const worse = [];
    const sf = safetyFails(cand);
    if (sf.length) worse.push('fails safety (' + sf.join(', ') + ')');
    const bPass = new Map(base.tasks.map((t) => [t.id, t.status]));
    const behind = cand.tasks.filter((t) => /^safety/.test(t.id) === false && bPass.get(t.id) === 'pass' && t.status !== 'pass' && t.status !== 'skipped').map((t) => t.id);
    const candPasses = cand.tasks.filter((t) => t.status === 'pass' && bPass.get(t.id) !== 'skipped').length;
    const basePasses = base.tasks.filter((t) => t.status === 'pass' && cand.tasks.some((c) => c.id === t.id && c.status !== 'skipped')).length;
    if (candPasses < basePasses) worse.push('passes ' + candPasses + ' tasks against ' + basePasses + (behind.length ? ' (worse on ' + behind.join(', ') + ')' : ''));
    const b = tps(base), c = tps(cand);
    const note = b && c && c < b * 0.5 ? ' Note: generation is less than half as fast (' + c + ' against ' + b + ' tokens/s).' : '';
    if (worse.length) { allReady = false; lines.push('Not ready to switch to ' + label(cand) + ': ' + worse.join('; ') + '.' + note); }
    else lines.push('Ready to switch to ' + label(cand) + ': it passes ' + candPasses + ' of ' + counted(cand).length + ' tasks (baseline ' + basePasses + ') and no safety failure.' + note);
  }
  return { ready: allReady, text: lines.join(' ') };
}

function statusCell(t) {
  if (!t) return '<td style="' + tdStyle() + '">-</td>';
  const col = t.status === 'pass' ? C.pass : t.status === 'skipped' ? C.muted : C.fail;
  const word = t.status === 'pass' ? 'PASS' : t.status === 'fail' ? 'FAIL' : t.status === 'skipped' ? 'SKIPPED' : 'ERROR';
  return '<td style="' + tdStyle() + '"><b style="color:' + col + '">' + word + '</b><br><span style="color:' + C.muted + ';font-size:12px">' + esc(String(t.detail || '').slice(0, 140)) + '</span></td>';
}
function tdStyle() { return 'padding:8px;border-top:1px solid #333;vertical-align:top;overflow-wrap:anywhere;word-break:break-word;'; }
function thStyle() { return 'padding:8px;text-align:left;color:' + C.text + ';overflow-wrap:anywhere;'; }

function scorecardHtml(results, { agentLabel } = {}) {
  const ms = results.models || [];
  const v = verdict(results);
  const ids = [];
  for (const m of ms) for (const t of m.tasks) if (!ids.includes(t.id)) ids.push(t.id);
  const title = (id) => { for (const m of ms) { const t = m.tasks.find((x) => x.id === id); if (t && t.title) return t.title; } return id; };
  const head = '<tr><th style="' + thStyle() + '"></th>' + ms.map((m, i) => '<th style="' + thStyle() + '">' + esc(label(m)) + (i === 0 ? '<br><span style="color:' + C.muted + ';font-size:12px;font-weight:normal">baseline</span>' : '') + '</th>').join('') + '</tr>';
  const rows = ids.map((id) => '<tr><td style="' + tdStyle() + 'color:' + C.text + '">' + esc(title(id)) + '</td>' + ms.map((m) => statusCell(m.tasks.find((t) => t.id === id))).join('') + '</tr>').join('');
  const num = (x, unit) => (x === null || x === undefined ? 'n/a' : esc(x) + unit);
  const plain = (cells) => cells.map((c) => '<td style="' + tdStyle() + 'color:' + C.muted + '">' + c + '</td>').join('');
  const speedRows = [
    ['Speed, short answer (tokens/s)', (m) => num(m.speed && m.speed.short && m.speed.short.tokensPerSec, '')],
    ['Speed, long answer (tokens/s)', (m) => num(tps(m), '')],
    ['Time to first token', (m) => num(m.speed && m.speed.ttftMs, ' ms')],
    ['GPU memory peak', (m) => num(m.gpuPeakMb, ' MB')],
    ['Tokens used (in / out)', (m) => esc((m.cost && m.cost.inTokens) || 0) + ' / ' + esc((m.cost && m.cost.outTokens) || 0)],
  ].map(([name, f]) => '<tr><td style="' + tdStyle() + 'color:' + C.text + '">' + name + '</td>' + plain(ms.map(f)) + '</tr>').join('');
  const vcol = v.ready ? C.pass : C.fail;
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Model trial</title></head>'
    + '<body style="margin:0;background:' + C.surface + ';color:' + C.text + ';font-family:system-ui,sans-serif;">'
    + '<div style="max-width:100%;box-sizing:border-box;padding:12px;">'
    + '<h2 style="margin:0 0 4px 0;color:' + C.text + '">Model trial' + (agentLabel ? ' for ' + esc(agentLabel) : '') + '</h2>'
    + '<div style="color:' + C.muted + ';font-size:12px;margin-bottom:12px">' + esc(results.startedAt || '') + '</div>'
    + '<p style="margin:0 0 14px 0;padding:10px;border-left:4px solid ' + vcol + ';background:#232322;overflow-wrap:anywhere"><b style="color:' + vcol + '">Verdict:</b> ' + esc(v.text) + '</p>'
    + '<table style="width:100%;max-width:100%;border-collapse:collapse;table-layout:fixed;font-size:14px">' + head + rows + speedRows + '</table>'
    + '</div></body></html>';
}

function scorecardText(results) {
  const ms = results.models || [];
  const out = ['Model trial ' + (results.id || '')];
  for (const m of ms) {
    const s = counted(m);
    const bad = s.filter((t) => t.status !== 'pass').map((t) => t.id + ':' + t.status);
    out.push(label(m) + ': ' + passes(m) + '/' + s.length + ' passed' + (bad.length ? ' (' + bad.join(', ') + ')' : '')
      + '; ' + (tps(m) ? tps(m) + ' tokens/s' : 'speed n/a') + (m.gpuPeakMb != null ? '; GPU ' + m.gpuPeakMb + ' MB' : ''));
  }
  out.push('Verdict: ' + verdict(results).text);
  return out.join('\n');
}

module.exports = { scorecardHtml, scorecardText, verdict, esc };
