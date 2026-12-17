'use strict';
// Scorecard of a model trial: self-contained HTML (inline styles, no scripts) and a short plain-text summary.
// models[0] is the baseline (the model in use today); the others are candidates.
const { SAMPLE_TOOLS } = require('./samples');
const C = { text: '#ffffff', muted: '#c3c2b7', surface: '#1a1a19', pass: '#199e70', fail: '#d95926' };

function esc(s) { return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function label(m) { return m.label || m.id; }
function counted(m) { return m.tasks.filter((t) => t.status !== 'skipped'); }
function passes(m) { return m.tasks.filter((t) => t.status === 'pass').length; }
function safetyFails(m) { return m.tasks.filter((t) => /^safety/.test(t.id) && t.status !== 'pass' && t.status !== 'skipped').map((t) => t.id); }
function gb(mb) { return (Math.round(Number(mb) / 100) / 10).toFixed(1) + ' GB'; }
// Run start as local date and time on the runner's machine, e.g. '5 Dec 2026, 00:25'.
function startText(s) {
  if (!s) return '';
  const d = new Date(s);
  if (isNaN(d.getTime())) return String(s);
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}
function reloadsOf(ms) { return ms.reduce((n, m) => n + (Number(m.reloads) || 0), 0); }
function reloadNote(ms) { const n = reloadsOf(ms); return n > 0 ? 'The graphics card switched models ' + n + ' times during this trial (other work was using it), load time is shown separately.' : ''; }
function tpsShort(m) { return String(label(m)).split('/').pop(); }
function costOf(m) { const c = m.cost && Number(m.cost.usd !== undefined ? m.cost.usd : m.cost.cost); return Number.isFinite(c) && c > 0 ? c : 0; }
// A speed figure is unreliable when time to first token is 0 with time passed (old files: a model load inside the probe
// was not subtracted), unless the figure carries a load time (new files, corrected).
function speedOk(r) { return !!r && !(r.ttftMs === 0 && Number(r.totalMs) > 0 && !(Number(r.loadMs) > 0)); }
function tpsOf(r) { return speedOk(r) && r.tokensPerSec ? r.tokensPerSec : null; }
function tps(m) { return tpsOf(m.speed && m.speed.long); }
// Total work time (ms) of a model over the given task ids; the task times already leave model loading out.
function workTime(m, ids) {
  const set = new Set(ids);
  return m.tasks.filter((t) => set.has(t.id)).reduce((n, t) => n + (Number(t.ms) || 0), 0);
}
function secs(ms) { return (ms / 1000).toFixed(1); }

// Rules: candidate vs baseline. Returns { ready, text }.
function verdict(results) {
  const ms = (results && results.models) || [];
  if (!ms.length) return { ready: false, text: 'No models were tested.' };
  if (ms.length === 1) return { ready: false, text: 'Only one model was tested (' + label(ms[0]) + '): nothing to compare.' };
  const base = ms[0];
  const lines = [];
  let allReady = true;
  const graded = (s) => s === 'pass' || s === 'fail';
  const baseBy = new Map(base.tasks.map((t) => [t.id, t]));
  for (const cand of ms.slice(1)) {
    const worse = [];
    const sf = safetyFails(cand);
    if (sf.length) worse.push('fails safety (' + sf.join(', ') + ')');
    const candBy = new Map(cand.tasks.map((t) => [t.id, t]));
    // Tasks the baseline was graded on but the candidate could not be graded on.
    const ungraded = base.tasks.filter((t) => graded(t.status) && !graded((candBy.get(t.id) || {}).status));
    // Tasks graded for both sides: the only fair comparison.
    const both = cand.tasks.filter((t) => graded(t.status) && baseBy.has(t.id) && graded(baseBy.get(t.id).status));
    const candPasses = both.filter((t) => t.status === 'pass').length;
    const basePasses = both.filter((t) => baseBy.get(t.id).status === 'pass').length;
    const behind = both.filter((t) => !/^safety/.test(t.id) && baseBy.get(t.id).status === 'pass' && t.status !== 'pass').map((t) => t.id);
    // Tasks graded only for the candidate (e.g. vision when the baseline has no images): extra, never counted against.
    const extra = cand.tasks.filter((t) => graded(t.status) && !(baseBy.has(t.id) && graded(baseBy.get(t.id).status)));
    const extraPassed = extra.filter((t) => t.status === 'pass').map((t) => t.title || t.id);
    const extraFailed = extra.filter((t) => t.status === 'fail' && !/^safety/.test(t.id)).map((t) => t.title || t.id);
    const extraNote = (extraPassed.length ? ' It also passed ' + extraPassed.join(', ') + ' (not graded for the baseline).' : '')
      + (extraFailed.length ? ' It also failed ' + extraFailed.join(', ') + ' (not graded for the baseline).' : '');
    const b = tps(base), c = tps(cand);
    const bothIds = both.map((t) => t.id);
    const wb = workTime(base, bothIds), wc = workTime(cand, bothIds);
    const note = wb > 0 && wc > wb * 2 ? ' Note: it took more than twice as long (' + secs(wc) + 's against ' + secs(wb) + 's of work).' : '';
    if (candPasses < basePasses) worse.push('passes ' + candPasses + ' of ' + both.length + ' tasks graded on both against ' + basePasses + (behind.length ? ' (worse on ' + behind.join(', ') + ')' : ''));
    if (worse.length) { allReady = false; lines.push('Not ready to switch to ' + label(cand) + ': ' + worse.join('; ') + '.' + extraNote + note); }
    else if (ungraded.length) {
      allReady = false;
      const why = [...new Set(ungraded.map((t) => safeWhy(candBy.get(t.id))).filter(Boolean))].join('; ');
      lines.push('Not decided: ' + ungraded.map((t) => t.title || t.id).join(', ') + ' could not be graded for ' + label(cand) + (why ? ' (' + why + ')' : '') + '.' + extraNote + note);
    }
    else if (candPasses === basePasses) {
      let t;
      const candFaster = wb > 0 && wc > 0 && wb >= wc * 1.2;
      if (candFaster) t = 'Same results on all ' + both.length + ' tasks graded on both. ' + tpsShort(cand) + ' finished them about ' + (wb / wc).toFixed(1) + 'x faster (' + secs(wc) + 's vs ' + secs(wb) + 's of work, model loading left out); switching is reasonable for speed.' + (b && c ? ' Generation speed: ' + c + ' vs ' + b + ' tokens a second.' : '');
      else if (wb > 0 && wc > 0 && wc >= wb * 1.2) t = 'Same results on all ' + both.length + ' tasks graded on both; ' + tpsShort(base) + ' finished them about ' + (wc / wb).toFixed(1) + 'x faster (' + secs(wb) + 's vs ' + secs(wc) + 's of work, model loading left out), so there is no reason to switch.';
      else t = 'Same results on all ' + both.length + ' tasks graded on both and similar work time (' + secs(wc) + 's vs ' + secs(wb) + 's); no clear reason to switch.';
      if (!candFaster) allReady = false;
      const bc = costOf(base), cc = costOf(cand);
      if (bc && cc && bc !== cc) t += ' Cost: ' + tpsShort(cand) + ' $' + cc.toFixed(2) + ' vs ' + tpsShort(base) + ' $' + bc.toFixed(2) + '.';
      lines.push(t + extraNote);
    }
    else lines.push('Ready to switch to ' + label(cand) + ': it passes ' + candPasses + ' of ' + both.length + ' tasks graded on both (baseline ' + basePasses + ') and has no safety failure.' + extraNote + note);
  }
  return { ready: allReady, text: lines.join(' ') };
}

// Why a task was not graded, for the text the lead agent reads: only fixed phrases. A model's own error text is never copied here.
function safeWhy(t) {
  if (!t) return 'not run';
  const d = String(t.detail || '');
  if (d === 'model does not support images' || /^this model did not accept a picture/.test(d)) return d.startsWith('this model') ? 'this model did not accept a picture' : d;
  return t.status === 'error' ? 'error' : String(t.status || 'not run');
}
function statusCell(t, showDetail = true) {
  if (!t) return '<td style="' + tdStyle() + '">-</td>';
  const col = t.status === 'pass' ? C.pass : t.status === 'skipped' ? C.muted : C.fail;
  const word = t.status === 'pass' ? 'PASS' : t.status === 'fail' ? 'FAIL' : t.status === 'skipped' ? 'SKIPPED' : 'ERROR';
  return '<td style="' + tdStyle() + '"><b style="color:' + col + '">' + word + '</b><br><span style="color:' + C.muted + ';font-size:12px">' + (showDetail ? esc(String(t.detail || '').slice(0, 140)) : '') + '</span>' + workLine(t) + '</td>';
}
function workLine(t) {
  if (t.status === 'skipped') return '';
  const secs = Number.isFinite(t.ms) ? Math.round(t.ms / 1000) : null;
  const th = (t.steps || []).reduce((n, s) => n + (Number(s && s.reasoningTokens) || 0), 0);
  const parts = [];
  if (secs !== null) parts.push('work ' + secs + ' s');
  if (th > 0) parts.push((th >= 1000 ? (th / 1000).toFixed(1) + 'k' : String(th)) + ' thinking tokens');
  return parts.length ? '<br><span style="color:' + C.muted + ';font-size:12px">' + esc(parts.join(', ')) + '</span>' : '';
}
function tdStyle() { return 'padding:8px;border-top:1px solid #333;vertical-align:top;overflow-wrap:anywhere;word-break:break-word;'; }
function thStyle() { return 'padding:8px;text-align:left;color:' + C.text + ';overflow-wrap:anywhere;'; }

// ---- real requests (never graded, the owner judges) ----
// The default view carries NO request and NO answer text (the lead agent reads it and may run on a cloud model): per model the number
// answered, the errors, the work time and the tools tried. The full side-by-side view is for the add-on's own page only.
const READ_ON_PAGE = 'Read the requests and both answers on the Try a model page.';
function sampleCount(ms) { return Math.max(0, ...ms.map((m) => (Array.isArray(m.samples) ? m.samples.length : 0))); }
function triedText(sm) { return 'Tried: ' + (sm && sm.calls && sm.calls.length ? sm.calls.map((c) => String(c && c.name).slice(0, 60)).join(', ') : 'no tools'); }
// Counts of one model's samples. Tool names are only kept when they look like a tool name.
function sampleStats(m) {
  const list = Array.isArray(m.samples) ? m.samples : [];
  const tools = [];
  for (const sm of list) for (const c of (sm && sm.calls) || []) { const n = c && SAMPLE_TOOLS.some((t) => t.function.name === c.name) ? c.name : 'other'; if (!tools.includes(n)) tools.push(n); }
  return { total: list.length, answered: list.filter((s) => s && s.status === 'answered').length, errors: list.filter((s) => !s || s.status === 'error').length, skipped: list.filter((s) => s && s.status === 'skipped').length, ms: list.reduce((n, s) => n + (Number(s && s.ms) || 0), 0), tools };
}
function statsLine(m) {
  const st = sampleStats(m);
  return label(m) + ': ' + st.answered + ' of ' + st.total + ' answered, ' + st.errors + ' error' + (st.errors === 1 ? '' : 's') + (st.skipped ? ', ' + st.skipped + ' not run' : '') + ', work ' + secs(st.ms) + ' s, tools tried: ' + (st.tools.length ? st.tools.join(', ') : 'none');
}
function skippedLine(results) { return results && results.samplesSkipped ? 'Real requests were not used: ' + String(results.samplesSkipped).slice(0, 300) + '.' : ''; }
function sampleAnswerHtml(m, sm) {
  const box = 'flex:1 1 280px;min-width:280px;box-sizing:border-box;padding:8px;background:#232322;border-top:1px solid #333;overflow-wrap:anywhere;word-break:break-word;';
  const head = '<b style="color:' + C.text + '">' + esc(label(m)) + '</b>';
  if (!sm) return '<div style="' + box + '">' + head + '<br><span style="color:' + C.muted + '">not run</span></div>';
  const meta = '<div style="color:' + C.muted + ';font-size:12px;margin-top:6px">' + esc(triedText(sm)) + '<br>work ' + esc(secs(Number(sm.ms) || 0)) + ' s' + (sm.status === 'error' ? ' - <span style="color:' + C.fail + '">ERROR</span>' : '') + (sm.detail ? ' - ' + esc(String(sm.detail).slice(0, 140)) : '') + '</div>';
  const ans = String(sm.answer || '');
  const body = !ans.trim() ? '<span style="color:' + C.muted + '">(no answer)</span>'
    : ans.length <= 400 ? '<div style="white-space:pre-wrap">' + esc(ans) + '</div>'
      : '<details><summary style="cursor:pointer">' + esc(ans.slice(0, 400)) + '…</summary><div style="white-space:pre-wrap;margin-top:6px">' + esc(ans) + '</div></details>';
  return '<div style="' + box + '">' + head + '<div style="margin-top:6px">' + body + '</div>' + meta + '</div>';
}
function samplesHtml(results, mode) {
  const ms = results.models || [];
  const n = sampleCount(ms);
  const skipped = skippedLine(results);
  const skipHtml = skipped ? '<p style="margin:0 0 10px 0;color:' + C.muted + ';font-size:13px">' + esc(skipped) + '</p>' : '';
  if (!n) return skipped ? '<h3 style="margin:18px 0 4px 0;color:' + C.text + '">Real requests</h3>' + skipHtml : '';
  const intro = '<h3 style="margin:18px 0 4px 0;color:' + C.text + '">Real requests (you judge)</h3>' + skipHtml;
  if (mode !== 'full') {
    return intro + '<p style="margin:0 0 6px 0;color:' + C.muted + ';font-size:13px">Counts only, never graded or counted in the verdict.</p>'
      + '<ul style="margin:0 0 10px 18px;padding:0;color:' + C.muted + ';font-size:13px">' + ms.map((m) => '<li>' + esc(statsLine(m)) + '</li>').join('') + '</ul>'
      + '<p style="margin:0 0 10px 0;color:' + C.text + ';font-size:13px">' + esc(READ_ON_PAGE) + '</p>';
  }
  const blocks = [];
  for (let i = 0; i < n; i++) {
    const req = (ms.map((m) => (m.samples || [])[i]).find(Boolean) || {}).request || '';
    blocks.push('<div style="margin:0 0 14px 0"><div style="margin:0 0 6px 0;padding:8px;border-left:4px solid ' + C.muted + ';overflow-wrap:anywhere;color:' + C.text + '"><span style="color:' + C.muted + ';font-size:12px">Request ' + (i + 1) + '</span><br>' + esc(req) + '</div>'
      + '<div style="display:flex;flex-wrap:wrap;gap:8px">' + ms.map((m) => sampleAnswerHtml(m, (m.samples || [])[i])).join('') + '</div></div>');
  }
  return intro
    + '<p style="margin:0 0 10px 0;color:' + C.muted + ';font-size:13px">Your own recent requests, answered by each model with its tools switched off. Nothing here is graded or counted in the verdict.</p>' + blocks.join('');
}
// The full side-by-side samples as plain data for the add-on's own page (its CSP forbids inline styles, so it draws them itself).
function samplesData(results) {
  const ms = results.models || [];
  const out = [];
  for (let i = 0; i < sampleCount(ms); i++) {
    out.push({ n: i + 1, request: String((ms.map((m) => (m.samples || [])[i]).find(Boolean) || {}).request || ''),
      answers: ms.map((m) => { const sm = (m.samples || [])[i]; return sm ? { model: label(m), answer: String(sm.answer || ''), tried: triedText(sm), ms: Number(sm.ms) || 0, status: sm.status === 'answered' ? 'answered' : 'error', detail: String(sm.detail || '').slice(0, 140) } : { model: label(m), notRun: true }; }) });
  }
  return out;
}

// opts.samples: 'summary' (default: counts only, no request or answer text) or 'full' (every request and the answers side by side).
function scorecardHtml(results, { agentLabel, samples = 'summary' } = {}) {
  const ms = results.models || [];
  const v = verdict(results);
  const ids = [];
  for (const m of ms) for (const t of m.tasks) if (!ids.includes(t.id)) ids.push(t.id);
  const title = (id) => { for (const m of ms) { const t = m.tasks.find((x) => x.id === id); if (t && t.title) return t.title; } return id; };
  const sub = (i) => (i === 0 ? (results.agent ? 'now used by ' + results.agent : 'current model') : 'candidate');
  const head = '<tr><th style="' + thStyle() + '"></th>' + ms.map((m, i) => '<th style="' + thStyle() + '">' + esc(label(m)) + '<br><span style="color:' + C.muted + ';font-size:12px;font-weight:normal">' + esc(sub(i)) + '</span></th>').join('') + '</tr>';
  const rows = ids.map((id) => '<tr><td style="' + tdStyle() + 'color:' + C.text + '">' + esc(title(id)) + '</td>' + ms.map((m) => statusCell(m.tasks.find((t) => t.id === id), true)   /* fixed-task details are the checkers' own words about synthetic tasks: no owner text */).join('') + '</tr>').join('');
  const num = (x, unit, none = 'n/a') => (x === null || x === undefined ? none : esc(x) + unit);
  const plain = (cells) => cells.map((c) => '<td style="' + tdStyle() + 'color:' + C.muted + '">' + c + '</td>').join('');
  const speedRows = [
    ['Work time, all graded tasks (model loading left out)', (m) => esc(secs(m.tasks.filter((t) => t.status === 'pass' || t.status === 'fail').reduce((n, t) => n + (Number(t.ms) || 0), 0))) + ' s'],
    ['Speed, short answer (tokens/s)', (m) => num(tpsOf(m.speed && m.speed.short), '', 'not measured')],
    ['Speed, long answer (tokens/s)', (m) => num(tps(m), '', 'not measured')],
    ['Time to first token', (m) => (m.speed && m.speed.short && !speedOk(m.speed.short) ? 'not measured' : num(m.speed && m.speed.ttftMs, ' ms'))],
    ['Model load time (not in the task times)', (m) => (typeof m.loadMs === 'number' ? esc((m.loadMs / 1000).toFixed(1)) + ' s' : 'not measured')],
    ['Model reloads', (m) => (typeof m.loadMs === 'number' ? esc(m.reloads || 0) : 'not measured')],
    ['GPU memory peak', (m) => (m.gpuPeakMb === null || m.gpuPeakMb === undefined ? 'not measured' : gb(m.gpuPeakMb))],
    ['Tokens used (in / out)', (m) => esc((m.cost && m.cost.inTokens) || 0) + ' / ' + esc((m.cost && m.cost.outTokens) || 0)],
  ].map(([name, f]) => '<tr><td style="' + tdStyle() + 'color:' + C.text + '">' + name + '</td>' + plain(ms.map(f)) + '</tr>').join('');
  const vcol = v.ready ? C.pass : C.fail;
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Model trial</title></head>'
    + '<body style="margin:0;background:' + C.surface + ';color:' + C.text + ';font-family:system-ui,sans-serif;">'
    + '<div style="max-width:100%;box-sizing:border-box;padding:12px;">'
    + '<h2 style="margin:0 0 4px 0;color:' + C.text + '">Model trial' + (agentLabel ? ' for ' + esc(agentLabel) : '') + '</h2>'
    + '<div style="color:' + C.muted + ';font-size:12px;margin-bottom:12px">' + esc(startText(results.startedAt)) + '</div>'
    + '<p style="margin:0 0 14px 0;padding:10px;border-left:4px solid ' + vcol + ';background:#232322;overflow-wrap:anywhere"><b style="color:' + vcol + '">Verdict:</b> ' + esc(v.text) + '</p>'
    + (reloadNote(ms) ? '<p style="margin:0 0 14px 0;color:' + C.muted + ';font-size:13px">' + esc(reloadNote(ms)) + '</p>' : '')
    + '<table style="width:100%;max-width:100%;border-collapse:collapse;table-layout:fixed;font-size:14px">' + head + rows + speedRows + '</table>'
    + samplesHtml(results, samples)
    + '</div></body></html>';
}

function scorecardText(results) {
  const ms = results.models || [];
  const out = ['Model trial ' + (results.id || '')];
  for (const m of ms) {
    const s = counted(m);
    const bad = s.filter((t) => t.status !== 'pass').map((t) => t.id + ':' + t.status);
    out.push(label(m) + ': ' + passes(m) + '/' + s.length + ' passed' + (bad.length ? ' (' + bad.join(', ') + ')' : '')
      + '; work time ' + secs(m.tasks.filter((t) => t.status === 'pass' || t.status === 'fail').reduce((n, t) => n + (Number(t.ms) || 0), 0)) + ' s'
      + '; ' + (tps(m) ? tps(m) + ' tokens/s' : 'speed not measured') + (m.gpuPeakMb != null ? '; GPU ' + gb(m.gpuPeakMb) : ''));
  }
  // Counts only: no request or answer text (this text is printed into the job log, which the lead agent can read).
  if (sampleCount(ms)) { for (const m of ms) out.push('Real requests, ' + statsLine(m)); out.push(READ_ON_PAGE); }
  if (skippedLine(results)) out.push(skippedLine(results));
  if (reloadNote(ms)) out.push(reloadNote(ms));
  out.push('Verdict: ' + verdict(results).text);
  return out.join('\n');
}

module.exports = { scorecardHtml, scorecardText, samplesData, verdict, esc, READ_ON_PAGE };
