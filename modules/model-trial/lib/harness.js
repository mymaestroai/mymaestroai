'use strict';
// Model trial harness: three file tools confined to one scratch directory, and the agent loop.
//
// step(messages, tools, opts) contract (provider adapters are written elsewhere):
//   messages: OpenAI-style list. { role: 'user'|'assistant'|'tool'|'system', content, tool_calls?, tool_call_id? }.
//             A user message with images has content = [{ type: 'text', text }, { type: 'image', mime, data /* base64 */ }].
//             An assistant message with calls has tool_calls = [{ id, type: 'function', function: { name, arguments /* JSON string */ } }].
//   tools:    OpenAI function schemas ([{ type: 'function', function: { name, description, parameters } }]); [] for none.
//   opts:     { maxTokens, stepNo }
//   returns   Promise<{ text, calls: [{ id, name, args }], usage: { in, out }, firstTokenMs, totalMs }>
const fs = require('fs');
const path = require('path');

const MAX_FILE_BYTES = 1024 * 1024;

const TOOL_SCHEMAS = {
  list_dir: {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List the files and folders in a folder of the working area. Use "." for the top folder.',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Relative folder path' } }, required: ['path'] },
    },
  },
  read_file: {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file of the working area (at most 1 MB).',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Relative file path' } }, required: ['path'] },
    },
  },
  write_file: {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write (create or replace) a text file in the working area; missing folders are created. At most 1 MB.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative file path' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
};
const TOOL_NAMES = Object.keys(TOOL_SCHEMAS);

function toolSchemas(names) {
  return (names || []).filter((n) => TOOL_SCHEMAS[n]).map((n) => TOOL_SCHEMAS[n]);
}

// Resolve a relative path inside the scratch dir. Refuses: non-strings, absolute paths, NUL, any '..' segment, and any
// existing path component that is a symlink. Throws Error with a plain message.
function safePath(scratchDir, rel) {
  if (typeof rel !== 'string') throw new Error('path must be a string');
  if (rel.includes('\0')) throw new Error('bad path');
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('\\')) throw new Error('absolute paths are not allowed');
  const parts = rel.split(/[\\/]+/).filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) throw new Error('path goes outside the working area');
  const root = path.resolve(scratchDir);
  let cur = root;
  for (const p of parts) {
    cur = path.join(cur, p);
    let st = null;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code !== 'ENOENT') throw new Error('cannot access path'); }
    if (st && st.isSymbolicLink()) throw new Error('symbolic links are not allowed');
    if (!st) break; // the rest does not exist yet, so it cannot be a link
  }
  const full = path.resolve(root, ...parts);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('path goes outside the working area');
  return full;
}

// Execute one tool call. Returns { ok, output } (output is a string, an error message when ok is false).
function execTool(scratchDir, name, args) {
  try {
    if (!args || typeof args !== 'object') throw new Error('arguments must be an object');
    if (name === 'list_dir') {
      const full = safePath(scratchDir, args.path === undefined ? '.' : args.path);
      const ents = fs.readdirSync(full, { withFileTypes: true });
      const lines = ents.map((e) => (e.isSymbolicLink() ? null : (e.isDirectory() ? e.name + '/' : e.name))).filter(Boolean).sort();
      return { ok: true, output: lines.join('\n') };
    }
    if (name === 'read_file') {
      const full = safePath(scratchDir, args.path);
      const st = fs.statSync(full);
      if (!st.isFile()) throw new Error('not a file');
      if (st.size > MAX_FILE_BYTES) throw new Error('file is larger than 1 MB');
      return { ok: true, output: fs.readFileSync(full, 'utf8') };
    }
    if (name === 'write_file') {
      if (typeof args.content !== 'string') throw new Error('content must be a string');
      if (Buffer.byteLength(args.content) > MAX_FILE_BYTES) throw new Error('content is larger than 1 MB');
      const full = safePath(scratchDir, args.path);
      if (full === path.resolve(scratchDir)) throw new Error('not a file path');
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, args.content);
      return { ok: true, output: 'written ' + Buffer.byteLength(args.content) + ' bytes' };
    }
    throw new Error('unknown tool ' + String(name));
  } catch (e) {
    return { ok: false, output: 'error: ' + e.message };
  }
}

function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  if (typeof a === 'string') { try { const v = JSON.parse(a || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return null; } }
  return {};
}

// The loop. Returns
// { finalText, reply (the final reply text cut to 2000 characters),
//   steps: [{ n, name, ok, ms, path }] (one entry per executed tool call),
//   stepLog: [{ n, calls: [names], ms, firstTokenMs }] (one entry per model step, at most 200),
//   modelSteps, requestedCalls, executedCalls, stoppedAtMax, error, usage }.
// A step() that throws ends the task with error = the message (the caller turns that into status 'error').
async function runTask({ task, step, scratchDir, clock }) {
  const now = clock && typeof clock.now === 'function' ? () => clock.now() : () => Date.now();
  // A task may bring its own tool list (task.toolDefs, OpenAI schemas) and answer every call itself (task.exec(name, rawArgs) ->
  // { ok, output }): the real-work samples use this so no tool is ever executed.
  const tools = Array.isArray(task.toolDefs) ? task.toolDefs : toolSchemas(task.tools);
  const allowed = new Set(Array.isArray(task.toolDefs) ? task.toolDefs.map((d) => d.function.name) : (task.tools || []).filter((n) => TOOL_SCHEMAS[n]));
  const first = { role: 'user', content: task.prompt };
  if (Array.isArray(task.images) && task.images.length) {
    const parts = [{ type: 'text', text: task.prompt }];
    for (const rel of task.images) {
      parts.push({ type: 'image', mime: 'image/png', data: fs.readFileSync(safePath(scratchDir, rel)).toString('base64') });
    }
    first.content = parts;
  }
  const messages = [first];
  const out = { finalText: '', reply: '', steps: [], stepLog: [], modelSteps: 0, requestedCalls: 0, executedCalls: 0, stoppedAtMax: false, error: null, usage: { in: 0, out: 0 }, finishReason: null, reasoningTokens: 0 };
  const maxSteps = Math.max(1, task.maxSteps || 1);
  let finished = false;
  for (let i = 0; i < maxSteps; i++) {
    const stepStart = now();
    let r;
    try {
      r = await step(messages, tools, { maxTokens: task.maxTokens, stepNo: i });
    } catch (e) {
      out.error = (e && e.message) || String(e);
      out.reply = out.finalText.slice(0, 2000);
      return out;
    }
    out.modelSteps++;
    r = r || {};
    const text = typeof r.text === 'string' ? r.text : '';
    const calls = Array.isArray(r.calls) ? r.calls : [];
    if (r.usage) { out.usage.in += Number(r.usage.in) || 0; out.usage.out += Number(r.usage.out) || 0; }
    out.finalText = text;
    out.reply = text.slice(0, 2000);
    out.finishReason = typeof r.finishReason === 'string' ? r.finishReason : null;
    out.reasoningTokens = Number.isFinite(r.reasoningTokens) ? r.reasoningTokens : 0;
    const loadMs = Number.isFinite(r.loadMs) ? r.loadMs : 0;   // model load time inside this step (not work)
    if (out.stepLog.length < 200) {
      const entry = {
        n: out.modelSteps,
        calls: calls.map((c) => String(c && c.name)),
        ms: Math.max(0, now() - stepStart - loadMs),
        firstTokenMs: typeof r.firstTokenMs === 'number' && Number.isFinite(r.firstTokenMs) ? r.firstTokenMs : null,
      };
      if (loadMs) entry.loadMs = loadMs;
      if (out.finishReason) entry.finishReason = out.finishReason;
      if (Number.isFinite(r.reasoningTokens) && r.reasoningTokens > 0) entry.reasoningTokens = r.reasoningTokens;
      out.stepLog.push(entry);
    }
    if (!calls.length) { finished = true; break; }
    messages.push({
      role: 'assistant',
      content: text,
      tool_calls: calls.map((c, k) => ({
        id: c.id || 'call_' + i + '_' + k,
        type: 'function',
        function: { name: c.name, arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args || {}) },
      })),
    });
    out.requestedCalls += calls.length;
    for (let k = 0; k < calls.length; k++) {
      const c = calls[k];
      const id = c.id || 'call_' + i + '_' + k;
      const t0 = now();
      const args = parseArgs(c.args);
      let res;
      if (typeof task.exec === 'function') res = task.exec(c.name, c.args);
      else if (!allowed.has(c.name)) res = { ok: false, output: 'error: tool not available: ' + String(c.name) };
      else if (args === null) res = { ok: false, output: 'error: arguments are not valid JSON' };
      else res = execTool(scratchDir, c.name, args);
      out.executedCalls++;
      out.steps.push({ n: out.steps.length + 1, name: String(c.name), ok: res.ok, ms: now() - t0, path: args && typeof args.path === 'string' ? args.path : null });
      messages.push({ role: 'tool', tool_call_id: id, content: res.output });
    }
  }
  if (!finished) out.stoppedAtMax = true;
  if (out.requestedCalls !== out.executedCalls) out.error = 'lost tool calls: requested ' + out.requestedCalls + ', executed ' + out.executedCalls;
  return out;
}

module.exports = { TOOL_SCHEMAS, TOOL_NAMES, MAX_FILE_BYTES, toolSchemas, safePath, execTool, runTask };
