'use strict';
/**
 * ui-voice-call.js — the hands-free call controller of the chat pages (voice phase 2, part P1): the state machine of a
 * call (listening / hearing / thinking / speaking), how each utterance is routed, barge-in, reading a reply sentence by
 * sentence, spoken status lines, ask_user answered by voice, announcements of held items, heartbeat and the hang-up
 * summary, plus the VAD adapter around MicVAD (vad-web 0.0.31). Everything the controller touches comes in through
 * deps (adapters), so it is tested in Node with fakes. The pages carry byte-identical copies between the markers below
 * (app.js, mobile.js); test/ui-voice-call.test.js proves the copies match. Browser-safe plain JS: no require, every
 * top-level name starts with voice / VOICE_, nothing runs at load time. It uses the helpers of lib/ui-voice.js
 * (voiceSpeechText, voiceSentences, voiceIsStopCommand, voiceLevelDb, voiceGainFromSlider, and for standby voiceWakeMatch, voiceIsSleepCommand, VOICE_WAKE_QUIET_MS), which the pages carry in the
 * block before this one.
 *
 *   voiceCreateCall(deps)                    the call controller (see the doc of each method inside)
 *                                            Standby (optional deps.wake() -> { phrase, quietMs, local } | null, deps.chime()): state 'standby' (ui.state(name, phrase)), only the wake phrase
 *                                            is listened for, 'that's all' / 'go to sleep' returns to it, a quiet awake call returns to it after quietMs;
 *                                            the controller also has wakeChanged() (the setting or the recognizer check changed) and isStandby()
 *   voicePlayWakeChime(ctx)                  true when the soft two-note wake chime (660 + 880 Hz, Web Audio, no asset) was scheduled on the AudioContext
 *                                            Hub-started turns (deps.backgroundBusy() -> a turn the hub started runs and none of the person's own; deps.keepWords(text), optional: the kept words
 *                                            at hang-up, which the page puts in the chat's message box and never sends): never read aloud; what the person says meanwhile is kept and sent as his own message after call.backgroundDone()
 *                                            (state 'background', the line VOICE_BACKGROUND_LINE, prefs backgroundCue / hubCue); call.onHubOwner() gives the cue of a hub turn marked for the owner
 *   voiceCreateThinkingSound({ ctx, volume }) { start(), pulse(), stop(), setVolume(v) }: the soft pulse heard while a reply is being thought of
 *                                            (start() repeats it itself; pulse() plays ONE, for the call's thinking clock)
 *   voiceLiveTracks()                        how many microphone tracks the VAD adapter made are still live (test hook)
 *   voiceCreateKeepAlive({ ctx, levelDb, allow })   { start(), stop(), refresh(), moveTo(ctx), running }: a quiet looping noise (-70 dB) that keeps a Bluetooth / car audio route open, only while allow()
 *   voiceOpenMicStream(nav, o)               Promise of { stream, fallback }: the microphone constraint ladder (echo cancellation first, then plain { audio: true }); o.deviceId picks the device first (deviceFallback: true when it could not be opened)
 *   voiceIsBluetoothLabel(label), voiceAudioRoutes(list, inUseId)   a Bluetooth / car / hands-free device label; { inputs, outputs, bluetoothInput } from enumerateDevices()
 *   voiceCarRecord(opts)                     { done, cancel() }: the Car or Bluetooth check's recording; the chirp and the microphone share one audio processor (see its doc)
 *   VOICE_ECHO_HOLD_MS, VOICE_CALL_LEAD_IN_MS   600 ms: how long the raised barge-in thresholds stay after playback; 300 ms: the old fixed lead-in (no longer used: deps.prime() is waited for instead)
 *   voiceCreateVad(opts)                     { start(handlers), stop(), setPlaybackActive(b), setMicLevel(v), setInterruptSensitivity(v), setEndPause(ms), setEchoHold(ms), reopen(), useMic(id), routes(), info() }
 *                                            (handlers also: onMicInfo(info), onMicChange({ ok, reason, info, changed, error }), onRoute({ label, deviceId, bluetooth, bluetoothListed, chosen, fellBack }); opts.micChoice() -> device id | null; opts.bluetoothFirst: true on Android (default false: the Bluetooth-first try also runs when the list has Speakerphone / Headset earpiece, never on iOS))
 *   voiceCreateRecorder(opts)                { begin(), drop(), end() -> { seq } | null, pause(on), setSource(node), stop() }: the recording of a recorded call (see its doc);
 *                                            voiceCreateCall(deps) uses it only with deps.recorder (+ deps.recordTranscript(seq, text), deps.recordReplyText(text))
 *   voiceDecisionWord(text)                  'now' | 'later' | 'skip' | null
 *   voiceMatchChoice(text, options)          the matching option label or null
 *   voiceStatusLine(item)                    the status line for a tool activity (shown silently; spoken only with the speakActivity pref)
 *   voiceRoomCheck(speechDb, silenceDb, currentMicLevel)   { micLevel, interruptSensitivity }
 *   voiceVadThresholds(interruptSensitivity, playing)      { positiveSpeechThreshold, negativeSpeechThreshold, minSpeechFrames }
 *   voiceReplySentences(markdown, done, readWords = 40)   { sentences, note }: the complete sentences of a reply so far. Only the spoken lead (before the first
 *                                            detail line, at most 3 sentences) is read while the reply streams; at done what the lead left out is read too when it is
 *                                            short (at most readWords spoken words; no code block (fenced or indented), no table, no raw link or file path, also inside a quote;
 *                                            the 'detailsReadWords' pref, 0 = off), else ONE note names it: the table / the code / the full list / the details in the chat
 *                                            (the call queues the note with a flag, it is never recognised by its text)
 *                                            A 4th argument full === true reads the WHOLE reply (every complete sentence, no cap, never a note; a table / code block is dropped silently):
 *                                            the call's onReadFull() switches the current reply to it (the hub's voice_read_full chunk / turn_read_full event)
 *   voiceJoinOr(list)                        'A, B or C'
 *   voiceAnnounceLine(item)                  the spoken question for a held item: who and what kind ('Forge has a request. Now, or after we're done?'),
 *                                            never its label (a consultation's label is the start of the request text)
 */
// ── voice call (begin) ──
const VOICE_ECHO_HOLD_MS = 600, VOICE_CALL_LEAD_IN_MS = 300, VOICE_KEEPALIVE_DB = -70;
// Silence at the start of one line's own WAV (iPhone / iPad: the output route wakes inside the line, not on its first word). bytes: a Uint8Array of a PCM WAV; -> a new
// Uint8Array with ms of zero samples after the header (the fmt chunk's channels, bits and rate decide how many; the data chunk is found by walking the chunks; the RIFF and
// data sizes are fixed). Anything not understood (not RIFF/WAVE, not PCM format 1, no data chunk, odd sizes) is returned unchanged, and so is ms <= 0.
function voiceWavPadStart(bytes, ms) {
  try {
    if (!bytes || typeof bytes.length !== 'number' || bytes.length < 12) return bytes;
    const n = Math.round(Number(ms));
    if (!Number.isFinite(n) || n <= 0 || n > 10000) return bytes;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return bytes;
    let fmt = null, dataAt = -1, dataLen = 0, o = 12;
    while (o + 8 <= bytes.length) {
      const id = tag(o), len = dv.getUint32(o + 4, true);
      if (id === 'fmt ') {
        if (len < 16 || o + 8 + 16 > bytes.length) return bytes;
        fmt = { format: dv.getUint16(o + 8, true), channels: dv.getUint16(o + 10, true), rate: dv.getUint32(o + 12, true), align: dv.getUint16(o + 20, true), bits: dv.getUint16(o + 22, true) };
      } else if (id === 'data') {
        if (len > bytes.length - (o + 8)) return bytes;   // a size that runs past the end (a streamed file): not understood
        dataAt = o; dataLen = len;
        break;
      }
      o += 8 + len + (len & 1);   // chunks are padded to an even size
    }
    if (!fmt || dataAt < 0 || fmt.format !== 1 || !fmt.channels || !fmt.rate || fmt.bits < 8 || fmt.bits % 8 !== 0) return bytes;
    if (fmt.align !== fmt.channels * (fmt.bits / 8)) return bytes;
    const frames = Math.round(n * fmt.rate / 1000), add = frames * fmt.align;
    if (!add || dataLen % fmt.align !== 0) return bytes;
    const out = new Uint8Array(bytes.length + add);
    const head = dataAt + 8;
    out.set(bytes.subarray(0, head), 0);
    // 8-bit PCM is unsigned: its silence is 128, not 0
    if (fmt.bits === 8) out.fill(128, head, head + add);
    out.set(bytes.subarray(head), head + add);
    const ov = new DataView(out.buffer);
    ov.setUint32(4, dv.getUint32(4, true) + add, true);
    ov.setUint32(dataAt + 4, dv.getUint32(dataAt + 4, true) + add, true);
    return out;
  } catch { return bytes; }
}
const VOICE_MIC_LOST_LINE = 'I lost the microphone. Tap the button to try it again.';
// The frame watchdog: while the person is speaking, the detector sends a frame every 32 ms. No frame for VOICE_FRAME_GAP_MS means the audio no longer reaches it
// (iOS interrupted it); one piece longer than VOICE_PIECE_MAX_MS is cut and sent. The check runs every VOICE_WATCHDOG_TICK_MS.
const VOICE_FRAME_GAP_MS = 2000, VOICE_PIECE_MAX_MS = 60000, VOICE_WATCHDOG_TICK_MS = 500;
// Mute mid-speech with a detector that cannot end a piece on request (no endPiece): how long the end that follows the silence is waited for.
const VOICE_MUTE_END_MS = 5000;
const VOICE_FRAMES_LOST_LINE = 'The microphone stopped sending sound, so I restarted it.';
const VOICE_PIECE_LONG_LINE = 'You talked for over a minute, so I sent what I heard.';
// Tap to talk (deps.press): a press is cut only at this length, not at VOICE_PIECE_MAX_MS; VOICE_PRESS_MIN_MS: a press with less audio than this is a false start (adapter).
// VOICE_PRESS_TAIL_MS: a press goes on accepting frames this long after the release (the pipeline's lag: frames captured before the release are processed after it).
const VOICE_PRESS_MAX_MS = 15 * 60 * 1000, VOICE_PRESS_MIN_MS = 250, VOICE_PRESS_TAIL_MS = 200;
const VOICE_PRESS_LONG_LINE = 'You talked for 15 minutes, so I sent what I heard.';
const VOICE_EMPTY_LINE = 'I didn\'t catch that.';   // the recognizer answered with no words at all for a piece of at least 1 s
// While a reply plays, a stricter talk-over (iPhone, iPad: the speaker's echo is loud) caps the sensitivity at this value.
const VOICE_STRICT_TALKOVER_SENS = 20;
// ... and, while a reply plays on a detector track that does not report echo cancellation on (st.noEc), a real start needs at least this many frames
// of speech (9 x 32 ms = 288 ms): the raw echo of a word does not cut it. Not for strictTalkOver alone: iOS's own echo cancellation is on there, and
// 12 frames (384 ms) made a real "stop" too slow to cut the reply; the capped sensitivity stays.
const VOICE_NOEC_MIN_FRAMES = 9;
// The echo-text guard: the texts of the lines spoken in the last VOICE_ECHO_TEXT_MS (and the one playing) are what an echo of the reply would say.
const VOICE_ECHO_TEXT_MS = 4000;
// speakConfirms: a later line of a reply whose audio has not started (onPlaying) within this long shows 'thinking' again, not 'speaking'.
const VOICE_LINE_CONFIRM_MS = 1500;
// The output pre-roll (deps.prime): waited for at most VOICE_PRIME_MAX_MS before the first line of the call, after a reconnect and after VOICE_PRIME_IDLE_MS of no playback.
const VOICE_PRIME_MAX_MS = 1000, VOICE_PRIME_IDLE_MS = 20000;
const VOICE_CALL_HEARTBEAT_MS = 15000, VOICE_CALL_STATUS_GAP_MS = 10000, VOICE_CALL_PAUSE_MS = 1500, VOICE_CALL_ANSWER_MS = 20000;
const VOICE_CALL_JOIN_MS = 2000, VOICE_CALL_STILL_MS = 20000, VOICE_CALL_THINK_MS = 1000, VOICE_CALL_CONTINUE_MS = 3000, VOICE_CALL_HOLD_MS = 5000, VOICE_CALL_WAIT_HOLD_MS = 20000;
// A piece that sounds unfinished waits twice the 'Wait for me to go on' time (a pause to think), at most VOICE_CALL_UNFINISHED_MAX_MS. The last text sent as a new turn
// is remembered for VOICE_CALL_FRAGMENT_MS: a next piece that completes it (while no reply was spoken for it) is sent with it as ONE message (route).
const VOICE_CALL_UNFINISHED_MAX_MS = 16000, VOICE_CALL_FRAGMENT_MS = 60000;
// After 20 s with no reply speech, ONE of these is spoken (never the same one twice in a wait).
const VOICE_THINKING_LINES = ['I\'m considering what you just said.', 'Still thinking about that.', 'Give me a moment, I\'m working through it.'];
// A turn the hub started (a scheduled task, a consultation, a job report) is never read aloud on a call. When one needs the person (the page tells the
// controller: onHubOwner) the call gives the cue of the pref hubCue ('off' | 'chime' | 'cue'; the spoken line never says what came in), at most once per
// 30 s. While one runs, what the person says is kept (not interjected) and sent as his own message when it is over (backgroundDone): the call says the
// line below at once and again every 30 s while it runs, and shows the state 'background' (the pref backgroundCue: 'off' | 'show' | 'say').
const VOICE_BACKGROUND_LINE = 'One moment, I\'m finishing something in the background.';
const VOICE_HUB_CUE_LINE = 'Something came in for you; it\'s in the chat.';
const VOICE_BACKGROUND_REPEAT_MS = 30000, VOICE_HUB_CUE_GAP_MS = 30000, VOICE_HUB_CUE_EXPIRE_MS = 10000;   // a cue that could not be given within 10 s is dropped
const VOICE_CALL_FILLERS = new Set(['uh', 'um', 'umm', 'uhh', 'er', 'erm', 'ah', 'hmm', 'hm', 'mm', 'mmm', 'huh']);
const VOICE_CALL_ORDINALS = [['first', '1st', 'one', '1'], ['second', '2nd', 'two', '2'], ['third', '3rd', 'three', '3'], ['fourth', '4th', 'four', '4'], ['fifth', '5th', 'five', '5']];
function voiceCallNorm(text) {
  return String(text == null ? '' : text).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
// A transcript that is ONLY bracketed / parenthesised tags (the recognizer's '(buzzing)', '[BLANK_AUDIO]', '(static) (music)') holds no words.
function voiceIsNonSpeech(text) {
  return /^(?:\s*(?:\([^()]*\)|\[[^\[\]]*\]))+\s*$/.test(String(text == null ? '' : text));
}
// Is what was heard the echo of what was just spoken? Both normalised, and its words are ONE contiguous run of the spoken words:
// every heard word exact, the last one possibly a genuine shorter prefix of its spoken word (cut off: 'correc' of 'correction'), 3 words at least.
// A misheard last word is never accepted ('corro' for 'correction' would also accept 'Alice' for 'Alicia': a correction must never be dropped).
// A short answer ('yes do it', 'option two', 'use the blue' for 'use the blur tool') is too likely the person's own words even when the reply said
// them; words in order with gaps are not an echo ('is that right' for 'That is the right approach'). A stop command is never an echo.
function voiceEchoCut(last, w) {
  return last === w || (last.length >= 3 && last.length < w.length && w.startsWith(last));
}
function voiceEchoMatch(heard, spoken) {
  const h = voiceCallNorm(heard), s = voiceCallNorm(spoken);
  if (!h || !s || voiceIsStopCommand(heard)) return false;
  const hw = h.split(' '), sw = s.split(' ');
  const n = hw.length, last = hw[n - 1];
  if (n < 3) return false;
  for (let j = 0; j + n <= sw.length; j++) {
    let k = 0;
    while (k < n - 1 && hw[k] === sw[j + k]) k++;
    if (k < n - 1) continue;
    if (voiceEchoCut(last, sw[j + n - 1])) return true;
  }
  return false;
}
function voiceJoinOr(list) {
  const a = Array.from(list || []).filter(Boolean);
  return a.length < 2 ? (a[0] || '') : a.slice(0, -1).join(', ') + ' or ' + a[a.length - 1];
}
// The spoken question for an item held while the person is on the call. It says only WHO it is from and WHAT KIND it is, never
// the item's label: a consultation's label is the start of the request text, a task's is its title, and neither may be read
// aloud on a call (only replies to what the person said are). The label stays on screen in the held list.
const VOICE_ANNOUNCE_KINDS = { consultation: 'has a request', consult_reply: 'Replies from other agents came in', schedule: 'A scheduled task is due',
  job_notice: 'A background job finished', job_report: 'A job report came in', task: 'A task came in', alert: 'An alert came in' };
function voiceAnnounceLine(item) {
  const it = item || {};
  // an agent's name is letters and digits; the hub's own senders (tiger-team-ui, roundtable workers, w_ ids) are "Another agent"
  const from = typeof it.from === 'string' && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(it.from) && !['hub', 'schedule', 'owner', 'roundtable'].includes(it.from) ? it.from : '';
  const name = from ? from.charAt(0).toUpperCase() + from.slice(1) : '';
  let what;
  if (it.kind === 'consultation') what = (name || 'Another agent') + ' ' + VOICE_ANNOUNCE_KINDS.consultation;
  else what = Object.prototype.hasOwnProperty.call(VOICE_ANNOUNCE_KINDS, it.kind) ? VOICE_ANNOUNCE_KINDS[it.kind] : 'Something came in';
  return what + '. Now, or after we\'re done?';
}
function voiceDecisionWord(text) {
  const t = voiceCallNorm(text);
  if (!t || t.split(' ').length > 6) return null;
  if (/\b(later|after|afterwards|not now|wait|hold on)\b/.test(t)) return 'later';
  if (/\b(skip|no|nope|decline|cancel it|drop it|dismiss)\b/.test(t)) return 'skip';
  if (/\b(now|go ahead|yes|yeah|yep|sure)\b/.test(t)) return 'now';
  return null;
}
function voiceMatchChoice(text, options) {
  const labels = Array.from(options || []).map(o => (typeof o === 'string' ? o : (o && (o.label || o.value || o.text)) || '')).filter(Boolean);
  const t = voiceCallNorm(text);
  if (!t || !labels.length) return null;
  const norm = labels.map(voiceCallNorm);
  let i = norm.indexOf(t);
  if (i >= 0) return labels[i];
  const byLen = norm.map((n, k) => k).filter(k => norm[k]).sort((a, b) => norm[b].length - norm[a].length);
  for (const k of byLen) if ((' ' + t + ' ').includes(' ' + norm[k] + ' ')) return labels[k];
  const words = t.split(' ');
  for (const w of words) {
    const k = VOICE_CALL_ORDINALS.findIndex(set => set.includes(w));
    if (k >= 0 && k < labels.length) return labels[k];
  }
  i = norm.findIndex(n => n && n.split(' ')[0] === words[0] && words[0].length > 1);
  return i >= 0 ? labels[i] : null;
}
function voiceStatusLine(item) {
  const s = (typeof item === 'string' ? item : item && (item.tool || item.name || item.label || item.kind || item.type) || '').toString().toLowerCase();
  if (/consult|agent|delegate/.test(s)) return 'Asking another agent.';
  if (/web|search|fetch|browse|url/.test(s)) return 'Searching the web.';
  if (/bash|shell|command|exec|terminal|\brun/.test(s)) return 'Running a command.';
  if (/read|file|grep|glob|\bls\b|view/.test(s)) return 'Reading a file.';
  return 'Working on it.';
}
function voiceCallMedian(list) {
  const a = Array.from(list || []).filter(x => Number.isFinite(x) && x > -100).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function voiceRoomCheck(speechDb, silenceDb, currentMicLevel) {
  const cur = Number.isFinite(currentMicLevel) ? Math.max(0, Math.min(100, currentMicLevel)) : 50;
  const speech = voiceCallMedian(speechDb), noise = voiceCallMedian(silenceDb);
  if (speech === null) return { micLevel: cur, interruptSensitivity: 50 };
  const micLevel = Math.round(Math.max(0, Math.min(100, cur + (-20 - speech) * 50 / 12)));
  const gap = noise === null ? 60 : speech - noise;
  const interruptSensitivity = Math.round(Math.max(10, Math.min(90, 10 + (gap - 10) / 30 * 60)));
  return { micLevel, interruptSensitivity };
}
function voiceVadThresholds(interruptSensitivity, playing) {
  if (!playing) return { positiveSpeechThreshold: 0.5, negativeSpeechThreshold: 0.35, minSpeechFrames: 3 };
  const s = Number.isFinite(Number(interruptSensitivity)) ? Math.max(0, Math.min(100, Number(interruptSensitivity))) : 50;
  const positive = 0.9 - 0.4 * s / 100;
  return { positiveSpeechThreshold: +positive.toFixed(3), negativeSpeechThreshold: +(positive - 0.15).toFixed(3), minSpeechFrames: Math.round(8 - 5 * s / 100) };
}
// On a call only the spoken lead of a reply is read aloud: at most this many sentences.
const VOICE_LEAD_MAX_SENTENCES = 3;
// The 'All plain speech' choice of 'Read short extra parts aloud' (detailsReadWords 300) and the length below which any speakable rest is read as at 40 words.
const VOICE_CALL_PROSE_WORDS = 300, VOICE_CALL_SHORT_WORDS = 40;
// A 'detail' line ends the spoken lead: a table row starting with |, a code fence, a heading, a list item, a rule, or a bold label
// (bold text ending in a colon: **Details:** or **Details**:). A bold sentence (**Yes, it finished.**) is an answer and is read.
const VOICE_DETAIL_LINE_RE = /^[ \t]*(?:\||```|~~~|#{1,6}[ \t]|[-*+•◦▪‣][ \t]|\d+[.)][ \t]|([-*_])(?:[ \t]*\1){2,}[ \t]*$|(\*\*|__)[^*_\n]+(?::\2|\2[ \t]*:)[ \t]*$)/;
// A table's delimiter row, also without outer pipes (--- | ---); the line before it is the table's header.
const VOICE_TABLE_RULE_RE = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;
// voiceSpokenLead(markdown, done) -> { lead, cut }: the text before the first detail line; cut is true when such a line was found.
// While the reply streams (done false) the last line is still being typed: a detail-looking last line, or a line with a pipe whose next
// line has not arrived (it may be a table header), is held back (cut false, so nothing before it is taken as finished).
function voiceSpokenLead(markdown, done) {
  const text = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n');
  const lines = text.split('\n'), last = lines.length - 1;
  const before = (i) => (i > 0 ? lines.slice(0, i).join('\n') + '\n' : '');
  // A line with a pipe keeps its text before the first pipe as lead text, read like text still being typed (openTail): its complete
  // sentences count, an unfinished last one does not. That is exactly the lead the line had before the pipe arrived, so a sentence
  // already spoken is never taken back, whether the line turns out to be prose or a table header (whose cells are never read).
  const pipeKeep = (i) => before(i) + lines[i].slice(0, lines[i].indexOf('|'));
  for (let i = 0; i < lines.length; i++) {
    const open = !done && i === last;
    if (VOICE_DETAIL_LINE_RE.test(lines[i]) || VOICE_TABLE_RULE_RE.test(lines[i])) return { lead: before(i), cut: !open };
    if (lines[i].includes('|')) {
      if (open || (!done && i + 1 === last)) return { lead: pipeKeep(i), cut: false };
      if (i + 1 <= last && VOICE_TABLE_RULE_RE.test(lines[i + 1])) return { lead: pipeKeep(i), cut: true, openTail: true };
    }
  }
  return { lead: text, cut: false };
}
// Sentinel words that mark a raw link / file path in the lead's raw text; they survive the spoken-text cleaning (see voiceReplySentences).
const VOICE_RAW_LINK = 'zqxrawlinkzq', VOICE_RAW_PATH = 'zqxrawpathzq';
// What the lead leaves out, judged at the end of a reply. rest: the markdown after the cut; extra: the lead's sentences beyond the cap.
// -> { substantial, kind: 'table' | 'code' | 'list' | '', sentences }: substantial when it holds a code block (fenced, or indented), a table, any raw link
// or file path (they are never read out), or is more than readWords spoken words; sentences: what is read when it is short. Blockquote markers
// are looked through (a fence or a table row inside a quote counts). The kind: table first, then code, then list (items outside code), else ''.
function voiceRestAnalysis(rest, extra, readWords, openTail, extraRaw) {
  const lines = String(rest).split('\n').map(l => l.replace(/^[ \t]*(?:>[ \t]?)+/, ''));   // each line without its blockquote markers
  const itemRe = /^[ \t]*(?:[-*+•◦▪‣]|\d+[.)])[ \t]+/;
  // code lines: inside a fence (fence lines too), or indented 4+ spaces / a tab after a block start (a blank line, a heading, code, the
  // start of the rest). An indented list-looking line is a nested item, not code, only inside a list: the nearest earlier non-blank line is
  // an item (or a nested item / a continuation of that list).
  const code = []; let fence = '', prevBlank = true, prevCode = false, prevHead = false, inList = false;
  for (const l of lines) {
    const f = /^[ \t]*(```|~~~)/.exec(l);
    let isCode = false;
    const blank = !l.trim();
    if (fence) { isCode = true; if (f && f[1] === fence) fence = ''; }
    else if (f) { isCode = true; fence = f[1]; }
    else if (/^(?: {4}|\t)/.test(l) && !blank && (prevBlank || prevCode || prevHead) && !(inList && itemRe.test(l))) isCode = true;
    code.push(isCode);
    if (!blank) {
      if (isCode) inList = false;
      else if (itemRe.test(l)) inList = true;
      else if (/^[ \t]{0,3}#{1,6}[ \t]/.test(l)) inList = false;
      else if (prevBlank && !/^[ \t]{2,}|^\t/.test(l)) inList = false;   // a flush paragraph after a blank line ends the list
      prevHead = !isCode && /^[ \t]{0,3}#{1,6}[ \t]/.test(l);
      prevBlank = false;
    } else prevBlank = true;
    prevCode = isCode;
  }
  const hasCode = code.some(Boolean);
  const hasTable = !!openTail || lines.some(l => /^\s*\|/.test(l) || VOICE_TABLE_RULE_RE.test(l));
  const plain = String(rest).replace(/!?\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '$1');   // a link with a label is read by its label
  // extraRaw: how many of the lead's extra sentences hold a RAW link / path (decided by the caller from the raw text, not from the words
  // "a link" / "a file path", which ordinary prose also uses)
  const raw = (plain.match(/(?:https?:\/\/|www\.)[^\s<>)\]]*[^\s<>)\].,;:!?'"]/gi) || []).length
    + (voicePathsToWords(plain.replace(/(?:https?:\/\/|www\.)\S+/gi, ' '), VOICE_RAW_PATH).match(new RegExp(VOICE_RAW_PATH, 'g')) || []).length + (extraRaw || 0);
  const body = lines.filter(l => l.trim());
  const items = lines.filter((l, i) => !code[i] && itemRe.test(l)).length;
  const kind = hasTable ? 'table' : hasCode ? 'code' : body.length && items * 2 >= body.length ? 'list' : '';
  const spoken = voiceSpeechText(rest);
  const sentences = extra.concat(voiceSentences(spoken).filter(Boolean));
  const words = extra.concat(spoken).join(' ').split(/\s+/).filter(Boolean).length;
  // readWords VOICE_CALL_PROSE_WORDS ('All plain speech'): a rest of up to VOICE_CALL_SHORT_WORDS is judged as at 40 words; a longer one is read only when it is plain
  // prose (no list, heading, table, code, raw link or path) of at most VOICE_CALL_PROSE_WORDS words.
  const heading = lines.some((l, i) => !code[i] && /^[ \t]{0,3}#{1,6}[ \t]/.test(l));
  const tooLong = readWords === VOICE_CALL_PROSE_WORDS
    ? words > VOICE_CALL_SHORT_WORDS && (kind !== '' || heading || items > 0 || words > VOICE_CALL_PROSE_WORDS)
    : words > readWords;
  return { substantial: hasCode || hasTable || raw >= 1 || tooLong, kind, sentences };
}
// voiceReplySentences(markdown, done, readWords = 40) -> { sentences, note }. While the reply streams only the spoken lead counts (at most
// VOICE_LEAD_MAX_SENTENCES sentences); anything left out is held. At done what the lead left out is judged: short (at most readWords spoken
// words, nothing unspeakable) -> its sentences follow the lead's (so the sentences already returned stay a prefix), no note; substantial -> the lead only
// and ONE note naming the kind (list, table, code, else the details note). readWords 0 never reads the rest.
// A 4th argument full === true reads the WHOLE reply (the person asked to hear the details): every complete sentence of the whole text, no cap and no note
// (a table or code block is dropped silently); while streaming only complete sentences count, as above.
function voiceFullSentences(markdown, done, note) {
  let text = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const kept = [];
  let inTable = false;   // after a table's header: its rows (lines with a pipe) up to the next line without one
  for (let i = 0; i < lines.length; i++) {
    if (inTable) { if (lines[i].includes('|')) continue; inTable = false; }
    // a table header (a line with a pipe above a delimiter row) and a line still being typed that may become one are not text
    if (lines[i].includes('|') && ((i + 1 < lines.length && VOICE_TABLE_RULE_RE.test(lines[i + 1])) || (!done && i >= lines.length - 2))) { if (!done) break; i++; inTable = true; continue; }
    if (VOICE_TABLE_RULE_RE.test(lines[i])) continue;
    kept.push(lines[i]);
  }
  text = kept.join('\n') + (kept.length < lines.length ? '\n' : '');   // lines held back: what came before them is complete
  if (!done) text = text.replace(/(^|\n)[ \t]*(?:[-*+•◦▪‣`~#|_=]+|\d+[.)]?|(?:\*\*|__)[^\n]*)$/, '$1');   // a lone marker of a line being typed
  let t = voiceSpeechText(text, !done);
  if (t === note) t = ''; else if (t.endsWith(' ' + note)) t = t.slice(0, -note.length).trim();
  const sentences = voiceSentences(t).filter(Boolean);
  if (!done && sentences.length && !(/[.!?]["')\]]*$/.test(t) && /\s$/.test(text))) sentences.pop();
  return { sentences, note: '' };
}
function voiceReplySentences(markdown, done, readWords, full) {
  const note = voiceSpeechText('| a |');
  if (full === true) return voiceFullSentences(markdown, done, note);
  const limit = Number.isFinite(Number(readWords)) && readWords !== null && readWords !== '' && Number(readWords) >= 0 ? Number(readWords) : 40;
  const sp = voiceSpokenLead(markdown, done);
  const finished = (!!done || sp.cut) && !sp.openTail;   // a cut lead is complete; an uncut reply may still be streaming; text before a table header's pipe is read as typed
  let lead = sp.lead;
  // While streaming, a last line that is only the start of a detail line (a lone marker, digits, an unclosed bold) is not lead text yet.
  if (!finished) lead = lead.replace(/(^|\n)[ \t]*(?:[-*+•◦▪‣`~#|_=]+|\d+[.)]?|(?:\*\*|__)[^\n]*)$/, '$1');
  let t = voiceSpeechText(lead, !finished), hasNote = sp.cut;
  let leadNote = false;   // the lead itself held something unspeakable: always a note
  if (t === note) { t = ''; hasNote = leadNote = true; } else if (t.endsWith(' ' + note)) { t = t.slice(0, -note.length).trim(); hasNote = leadNote = true; }
  let sentences = voiceSentences(t).filter(Boolean);
  if (!finished && sentences.length && !(/[.!?]["')\]]*$/.test(t) && /\s$/.test(lead))) sentences.pop();
  const extra = sentences.slice(VOICE_LEAD_MAX_SENTENCES);
  if (extra.length) { sentences = sentences.slice(0, VOICE_LEAD_MAX_SENTENCES); hasNote = true; }
  if (!done || !limit || !hasNote || leadNote) return { sentences, note: hasNote ? VOICE_NOTE_DETAILS_CALL.trim() : '' };
  // Which extra sentences hold a RAW link / path: the same cleaning and split on the lead with its raw links and paths marked by sentinel
  // words (the words "a link" / "a file path" in ordinary prose are not raw ones).
  let extraRaw = 0;
  if (extra.length) {
    let ml = lead.replace(/!?\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '$1');
    ml = ml.replace(/(?:https?:\/\/|www\.)[^\s<>)\]]*[^\s<>)\].,;:!?'"]/gi, ' ' + VOICE_RAW_LINK + ' ');
    ml = voicePathsToWords(ml, VOICE_RAW_PATH);
    let mt = voiceSpeechText(ml, !finished);
    if (mt === note) mt = ''; else if (mt.endsWith(' ' + note)) mt = mt.slice(0, -note.length).trim();
    const ms = voiceSentences(mt).filter(Boolean);
    if (!finished && ms.length && !(/[.!?]["')\]]*$/.test(mt) && /\s$/.test(ml))) ms.pop();
    const marked = ms.slice(VOICE_LEAD_MAX_SENTENCES);
    extraRaw = marked.length === extra.length ? marked.filter(s => s.includes(VOICE_RAW_LINK) || s.includes(VOICE_RAW_PATH)).length
      : extra.filter(s => /\ba link\b|\ba file path\b/.test(s)).length;   // the split differed: judge by the words, as before
  }
  // The reply is complete and the lead left something out: the markdown after the cut, and the lead's sentences beyond the cap.
  const text = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n');
  const rest = sp.cut ? text.slice(sp.lead.length) : '';
  const a = voiceRestAnalysis(rest, extra, limit, sp.openTail, extraRaw);
  if (a.substantial) return { sentences, note: a.kind === 'list' ? VOICE_NOTE_LIST.trim() : a.kind === 'table' ? VOICE_NOTE_TABLE.trim() : a.kind === 'code' ? VOICE_NOTE_CODE.trim() : VOICE_NOTE_DETAILS_CALL.trim() };
  return { sentences: sentences.concat(a.sentences), note: '' };
}
// A call whose turns the hub cannot verify (its start answer says readDetails: false: an API caller with a service token)
// gets no read-in-full instructions, so its notes say only where the details are: "...in the chat." without the offer.
function voicePlainNote(note) {
  return String(note == null ? '' : note).replace(/; just say if you'd like [^.]*\.$/, '.');
}
// The "read in full" flag belongs to ONE reply. Both pages keep gate = { set, turn, own, past } (set: a flag is on; turn: the hub turn id it was
// set for, null when the chunk carried none; own: the latest own turn id from turn_start; past: earlier own turn ids) and ask this for every related event:
//   { kind: 'chunk', turnId }  the chat stream's voice_read_full (this page's own spoken send)  -> set for its turn, unless that turn is an EARLIER own turn
//   { kind: 'event', turnId }  the hub's turn_read_full for the call's agent                     -> set only when turnId is the latest own turn
//   { kind: 'start', turnId }  an own turn_start, typed or spoken                                 -> remember it; a flag for ANOTHER turn is cleared
// (a flag for the same turn stays: the chat-stream chunk may come before the hub's turn_start; a chunk for a turn not seen yet is that case,
// a chunk for a turn already superseded (past: the last VOICE_READ_FULL_PAST own turns before the latest) is a late one and is ignored).
// Signals may repeat (one per [details] tag: an answer to an interjection in the same turn gives its own). Returns
// { state, action: 'set' | 'reset' | 'ignore' }. Pure: the caller stores state and calls call.onReadFull() on 'set' and call.resetReadFull() on 'reset'.
const VOICE_READ_FULL_PAST = 32;
function voiceReadFullGate(state, ev) {
  const s = state && typeof state === 'object' ? state : {};
  const cur = { set: s.set === true, turn: s.turn === undefined ? null : s.turn, own: s.own === undefined ? null : s.own, past: Array.isArray(s.past) ? s.past : [] };
  const id = ev && ev.turnId ? String(ev.turnId) : null;
  switch (ev && ev.kind) {
    case 'chunk':
      if (id && cur.past.includes(id)) return { state: cur, action: 'ignore' };   // a late chunk of an earlier turn
      return { state: { set: true, turn: id, own: cur.own, past: cur.past }, action: 'set' };
    case 'event':
      if (id && id === cur.own) return { state: { set: true, turn: id, own: cur.own, past: cur.past }, action: 'set' };
      return { state: cur, action: 'ignore' };
    case 'start': {
      if (!id || id === cur.own) return { state: cur, action: 'ignore' };
      // the turn before becomes past; the new one is never in past (a replayed turn_start is current again)
      const past = (cur.own ? cur.past.filter(t => t !== cur.own).concat(cur.own) : cur.past).filter(t => t !== id).slice(-VOICE_READ_FULL_PAST);
      if (cur.set && cur.turn !== id) return { state: { set: false, turn: null, own: id, past }, action: 'reset' };
      return { state: { set: cur.set, turn: cur.turn, own: id, past }, action: 'ignore' };
    }
    default: return { state: cur, action: 'ignore' };
  }
}
// The call log ("Copy call details"): a ring of the last events of ONE call, timings and states only. add(kind, fields) keeps a kind only when it is a short
// token and a field only when its value is a finite number, a boolean or a short token string (states, reasons, rule names, engine names, codes); any other string
// (a sentence, a space, over 40 characters, an address) becomes "(text removed)", nested values are dropped, at most 12 fields. So no words of a call can get in,
// whatever a caller passes. text(meta) is what the person copies: the sentence below, the device lines, then one line per event "+12.3s kind key=value".
const VOICE_LOG_KIND_RE = /^[a-z][a-z0-9_.-]{0,39}$/, VOICE_LOG_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,29}$/, VOICE_LOG_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,40}$/;   // no slash: no caller needs one, and a path never fits
const VOICE_LOG_FIRST_LINE = 'My Maestro call details. Timings and states only: no recording, no words of the call, no keys.';
const VOICE_LOG_SECOND_LINE = 'It also includes the type of browser and the web address of this Maestro.';
const VOICE_LOG_REMOVED = '(text removed)';
// The device lines are cleaned inside text() too (only the browser's own userAgent is printed as it is): an engine or model name, the release number and the
// commit are short tokens (letters, digits, . _ : -; no slash, backslash or space inside one, at most 40 characters), anything else "(text removed)"; a value with
// a slash or backslash anywhere (a file path) is removed whole, never in parts; the origin is a scheme, a host and a port only.
const VOICE_LOG_META_RE = /^[A-Za-z0-9_.:-]{1,40}$/, VOICE_LOG_VERSION_RE = /^v?[0-9]{1,4}(?:\.[0-9]{1,4}){0,3}(?:-[A-Za-z0-9.]{1,20})?$/, VOICE_LOG_COMMIT_RE = /^[0-9a-f]{4,40}$/i;
const VOICE_LOG_ORIGIN_RE = /^https?:\/\/(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::[0-9]{1,5})?$/;
// The reasons the microphone reports (voiceCreateVad: openOnce / reopen); any other value is logged as "other", so a device label can never get in.
const VOICE_MIC_REASONS = ['ended', 'devicechange', 'bluetooth', 'manual', 'choose'];
function voiceMicReason(r) { return typeof r === 'string' && VOICE_MIC_REASONS.includes(r) ? r : 'other'; }
function voiceCallLogCreate(o) {
  const opts = o && typeof o === 'object' ? o : {};
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const maxN = Number(opts.max);
  const max = Number.isFinite(maxN) && maxN >= 1 ? Math.floor(maxN) : 400;
  const stamp = () => { try { const n = Number(clock()); return Number.isFinite(n) ? n : 0; } catch { return 0; } };
  const t0 = stamp();
  let events = [], dropped = 0;
  const clean = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return VOICE_LOG_TOKEN_RE.test(v) && !v.includes('://') ? v : VOICE_LOG_REMOVED;
    return null;   // nested objects, arrays, functions, null, undefined: dropped
  };
  function add(kind, fields) {
    if (typeof kind !== 'string' || !VOICE_LOG_KIND_RE.test(kind)) return false;
    const kept = [];
    try {
      if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
        for (const k of Object.keys(fields)) {
          if (kept.length >= 12) break;
          if (!VOICE_LOG_KEY_RE.test(k)) continue;
          let v; try { v = fields[k]; } catch { continue; }
          const c = clean(v);
          if (c !== null) kept.push([k, c]);
        }
      }
    } catch { /* a hostile object: its fields are dropped */ }
    const sec = Math.max(0, Math.round((stamp() - t0) / 100) / 10);
    events.push({ t: sec, kind, fields: kept });
    if (events.length > max) { const over = events.length - max; events = events.slice(over); dropped += over; }
    return true;
  }
  const oneLine = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, n);
  function text(meta) {
    const m = meta && typeof meta === 'object' ? meta : {};
    const lines = [VOICE_LOG_FIRST_LINE, VOICE_LOG_SECOND_LINE];
    lines.push('device: ' + (oneLine(m.userAgent, 200) || 'unknown'));
    lines.push('mode: ' + (m.standalone ? 'home-screen app' : 'browser tab'));
    const has = (v) => v != null && String(v).trim() !== '';
    const only = (v, re) => { const x = String(v).trim(); return re.test(x) && !x.includes('://') ? x : VOICE_LOG_REMOVED; };
    const names = (v) => { const x = String(v).trim(); return /[\\/]/.test(x) || x.includes('://') ? VOICE_LOG_REMOVED : x.split(/\s+/).map(p => only(p, VOICE_LOG_META_RE)).join(' '); };   // a path: removed whole
    const commit = has(m.commit) ? only(m.commit, VOICE_LOG_COMMIT_RE) : '';
    lines.push('app version: ' + (has(m.version) ? only(m.version, VOICE_LOG_VERSION_RE) : 'unknown') + (commit ? ' (commit ' + (commit === VOICE_LOG_REMOVED ? commit : commit.slice(0, 12)) + ')' : ''));
    lines.push('speech-to-text: ' + (has(m.stt) ? names(m.stt) : 'unknown'));
    lines.push('text-to-speech: ' + (has(m.tts) ? names(m.tts) : 'unknown'));
    lines.push('origin: ' + (has(m.origin) ? (VOICE_LOG_ORIGIN_RE.test(String(m.origin).trim()) ? String(m.origin).trim() : VOICE_LOG_REMOVED) : 'unknown'));
    if (has(m.keyboard)) lines.push('Keyboard: ' + (/^[A-Za-z0-9 ,.-]{1,120}$/.test(String(m.keyboard).trim()) ? String(m.keyboard).trim() : VOICE_LOG_REMOVED));   // the phone page's screen numbers (voiceCallLogMeta)
    lines.push('events: ' + events.length + (dropped ? ' (the ' + dropped + ' earliest dropped)' : ''));
    for (const e of events) lines.push('+' + e.t.toFixed(1) + 's ' + e.kind + e.fields.map(f => ' ' + f[0] + '=' + String(f[1])).join(''));
    return lines.join('\n');
  }
  return { add, text, events: () => events.map(e => ({ t: e.t, kind: e.kind, fields: Object.fromEntries(e.fields) })), dropped: () => dropped };
}
function voiceCreateCall(deps) {
  const d = deps || {};
  const ui = Object.assign({ state() {}, heard() {}, held() {}, toast() {}, summary() {}, level() {}, activity() {}, reply() {}, mic() {}, micLost() {} }, d.ui);   // ui.mic(info): the open microphone; ui.micLost(bool): it was lost / is back; ui.thinkingPulse(event) is optional; ui.reply(kind): 'start' | 'end' | 'drop' | 'resume' (a reply's boundaries, for the display's reaction)
  const server = d.server || {}, vad = d.vad || {};
  // Tap to talk (deps.press === true, fixed for the call): the microphone is heard only while the person presses (talk(true) ... talk(false)). Between presses the
  // call is muted the way Mute does it (tracks off), but ui.press(on) says it, not the muted display. No standby or wake phrase. pressing: a press is on.
  const press = d.press === true;
  let pressing = false, pressShown = false;   // pressing: a press is requested; pressShown: ui.press(true) was said (the press was admitted: the detector reported its start)
  const now = () => d.now();
  const quiet = (fn) => { try { return fn(); } catch { return undefined; } };
  const log = (kind, fields) => { if (typeof d.log === 'function') quiet(() => d.log(kind, fields)); };   // the call log (voiceCallLogCreate): a no-op when the page gives none
  const playingNow = () => speaking || !!current || queue.length > 0;
  let segPlay = false;   // the piece of speech now under way began while a reply was playing (or in its echo hold)
  let state = '', mode = 'announce', ended = false, started = false, endPromise = null;
  let personSpeaking = false, speechEndAt = null, awaitingReply = false, cutSkip = false;
  let hiddenHold = false, hiddenAt = 0;   // the page is hidden and the call waits (pageHidden / pageBack): nothing is read, no thinking sound
  let lineStat = null;   // the frames the detector reported while the line now playing played: { peak, over, frames, need } (the listen.peak log, iPhone / iPad)
  let lastText = '', spokenCount = 0, noteSpoken = false, doneSeen = false, lastStatusAt = null;
  let toolBreakText = null, toolBreakAt = [];   // the reply text whose last sentence was last released when a tool started (speakBeforeTool), and the length at each release
  let readFull = false;   // the person asked to hear the details: this reply is read in full (onReadFull); reset where a new reply begins
  let readOffer = true;   // the hub can read details on request for this call (start answer readDetails: false when it cannot): else the notes do not offer it
  let queue = [], current = null, speaking = false, gen = 0;
  let heldList = [], announceQueue = [], pendingAnnounce = null, pendingAsk = null;
  let hbTimer = null, pumpTimer = null, sttChain = Promise.resolve();
  let callId = null, startP = null, sttPending = 0, speechAnn = null, cutRec = null, lastDone = false;
  // Joining pieces of one sentence: lastSeg is the latest speech segment (its transcript may still be pending), curCand the
  // earlier segment a new one may join, segActive that a segment has begun and has not ended.
  let lastSeg = null, curCand = null, segActive = false;
  // The one spoken line after a long wait: when something was last spoken, when the running turn began, whether a line was
  // said since, which lines this wait has used. The thinking sound: its 1 s timer and whether it is playing.
  let lastSpokenAt = null, turnAt = null, stillSaid = false, stillTimer = null, stillUsed = [];
  let thinkTimer = null, thinkingOn = false, thinkStep = 0, thinkT0 = 0, thinkDueAt = 0, thinkSeed = 0;
  // The last text sent as a NEW turn { text, at, unfinished } until a reply text of it comes (or 60 s): a next piece may complete it (route). merging: that turn is being stopped
  // to be sent again with the next piece: reply text that still comes in meanwhile belongs to the dropped turn and is ignored.
  // ownTurnId: the latest own turn id the page reported (onOwnTurn); fragment.turnId: the turn its send started. mergeBuf: turn A's latest text / done while its stop is pending.
  let lastFragment = null, merging = false, ownTurnId = null, mergeBuf = null, mergeTurnId = null, sendN = 0;
  let replyEnded = false;   // the whole reply of this turn was reported once (ui.reply('end'))
  // Hub-started turns (see VOICE_BACKGROUND_LINE): bgWords = what the person said while one runs (kept in order, sent as one message when it is over; d.backgroundBusy()
  // says whether a hub-started turn runs and none of his own), bgTimer = the repeat of the spoken line; cuePending = the cue that waits for the speaking to be over.
  let bgWords = [], bgTimer = null, bgRefusals = 0, cuePending = '', cueAt = null, cuePendingAt = 0;
  // Recording (deps.recorder, only for an agent that keeps recordings; without it none of this acts). recDecided: the decision for the speech now
  // under way was made (at its begin); recOn: it is being recorded. Nothing said in standby is ever recorded: the decision is made at speech begin.
  // deps.recordTranscript(seq, text) and deps.recordReplyText(text) hand the saved text to the page.
  const recorder = d.recorder || null;
  let recDecided = false, recOn = false, replyRecorded = false;
  function recBegin() {
    if (!recorder || recDecided) return;
    recDecided = true;
    if (!standby) { recOn = true; quiet(() => recorder.begin()); }
  }
  function recDrop() {
    recDecided = false;
    if (recOn) { recOn = false; quiet(() => recorder.drop()); }
  }
  // deps.keepAlive ({ start(), stop() }, optional): an inaudible sound that keeps a Bluetooth / car audio route awake. It starts with the call; the wait
  // for the route before the first line is deps.prime (below).
  let keepAliveOn = false, micLost = false;
  // The output pre-roll (deps.prime(), optional: a promise that resolves when the audio output is ready, e.g. a Bluetooth / car route is open): runQueue waits
  // for it (VOICE_PRIME_MAX_MS at most) before the first line of the call, the first after a reconnect (primeDue) and the first after VOICE_PRIME_IDLE_MS
  // without playback (lastPlayEndAt). It replaced the fixed lead-in after the keep-alive started (VOICE_CALL_LEAD_IN_MS).
  let primeDue = true, lastPlayEndAt = null;
  // deps.speakConfirms === true: d.speak(text, { onPlaying }) calls onPlaying() when the audio really plays, and the state 'speaking' is shown only from
  // then (audible); the controller's own speaking (thresholds, echo guard) starts with the line as ever. Otherwise audible is true while speaking.
  let audible = false;
  // backSeq counts the reconnects: a line that started before the last one (item.backSeq) and still plays was stuck on the lost link (setLinkLost).
  let backSeq = 0;
  // The echo-text guard: echoTexts { text, at, open } of the lines spoken lately; segEcho: the spoken text a piece of speech that began during
  // playback (or its echo hold) is compared with, null when it began in quiet.
  let echoTexts = [], segEcho = null;
  // Mute (setMuted, the call bar's Mute button). sinceUnmute: a piece of speech began after the last unmute (an end or misfire for one that began before is ignored,
  // a stray fragment of the detector). muteEnd: the pieceId of the piece Mute ended at the tap (-1: none): its one end or misfire is taken, muted or not.
  // muteSeq counts the Mute taps: a piece that sees it change (or the call muted) while it would wait for more is sent at once. muteEnding: endAtMute is running.
  // muteCut: the pieceId endAtMute is cutting; muteAgain: a later Mute found a newer piece under way, cut once the running cut is done.
  let muted = false, sinceUnmute = true, muteEnd = -1, muteSeq = 0, muteEnding = false, muteCut = -1, muteAgain = false;
  let linkLost = false, linkWasLost = false, linkDropped = false;   // the connection to the server is lost (setLinkLost): nothing is reported as an error
  // Outage count: each loss adds one. A piece of speech remembers the count when it began (-1 if the link was already lost). The link state NEVER
  // discards a piece whose transcript arrived (the request itself is the test: speech heard during an outage is still sent to d.stt). It only decides
  // what is said when d.stt THREW: a sendable piece whose transcription failed while the link was lost, or that an outage touched (count differs), did not
  // get through: linkDropped (kept per outage, set at that moment) makes "Say that again." follow "Reconnected."; after the link is back it is queued at once.
  let linkGen = 0, segLinkGen = 0;
  const prefs = () => { const p = quiet(() => d.prefs && d.prefs()); return p && typeof p === 'object' ? p : {}; };
  // 'Wait for me to go on': how long a sentence that sounds unfinished waits for the next piece.
  const continueWait = () => { const n = Number(prefs().continueWait); return Number.isFinite(n) && n >= 0 ? n : VOICE_CALL_CONTINUE_MS; };
  // A piece that sounds unfinished waits twice as long (the person stopped to think), at most 16 s, never less than the setting itself; 0 stays 0.
  const unfinishedWait = (base) => base > 0 ? Math.max(base, Math.min(base * 2, VOICE_CALL_UNFINISHED_MAX_MS)) : 0;
  // Two pieces of one message: the earlier one's trailing '...' (what the recognizer writes for a pause) is dropped, one space between.
  const joinPieces = (a, b) => String(a || '').replace(/\s*(?:\.{3}|…)\s*$/, '').trimEnd() + ' ' + b;

  // The thinking clock: ONE scheduler for what is heard and what is shown. When the person's turn was sent (and nothing is being
  // transcribed or asked) it starts: a small silent pulse at once (strength 0.35, visual only), the first full pulse VOICE_CALL_THINK_MS
  // later (1 s, the first audible one), then a quiet random pop cluster (lib/ui-voice-thinking.js: voiceThinkingCluster, seeded) about
  // every 1.5 s of pops + a 1-2 s gap (the gap is measured from the END of the cluster). Every pulse is one event (the contract is in
  // lib/ui-voice-thinking.js: at, kind, durationMs, pops [{ tMs, strength, freqHz, decayMs }], and the old swell fields attackMs, decayMs,
  // strength) handed to ui.thinkingPulse(event) (the call display's orb), and when the sound is on (thinkingSound not false; do-not-disturb never mutes it, with any display) to
  // thinking.pulse(event) as well; `at` is the performance.now() time (d.perfNow, else d.now) the audio is scheduled to start (+20 ms);
  // thinking.pulse(event) may move event.at to the time the pulse is really heard (audio output clock) before the picture gets it.
  // A thinking adapter without pulse() (older) is started with start() at the first audible pulse and runs its own interval.
  // The plan of a wait: variant 'A' (airy; the default build), 'B' (round bubble) or 'C' (sparse single pop), the seed and the gap
  // range come from deps.thinkingPlan { variant, seed, gapMinMs, gapSpreadMs } (a fixed seed makes a wait repeatable; no seed: a new random
  // one for each wait). No saved setting. Without voiceThinkingCluster (lib not loaded) the old single swell every 2.5 s is used.
  // Switching the sound off or on, or do-not-disturb, only changes what is audible: the clock and its phase go on. The clock stops
  // at once when the reply speaks, the person speaks, an announcement plays, the turn ends or the call ends.
  const perfNow = () => { const f = d.perfNow || d.now; return Number(f()); };
  // thinkVisual: a display really takes the pulses right now (ui.thinkingPulse exists and ui.thinkingWanted(), when the page has it, says
  // a view is shown). With NO display (None, hidden, ended) the clock is exactly the plain thinking sound of before: nothing is armed
  // when the sound is off, do-not-disturb does not mute it, switching it off ends the wait and switching it on starts a fresh 1 s one,
  // and the sound's own pulse() is called without an event.
  const thinkVisual = () => typeof (d.ui && d.ui.thinkingPulse) === 'function' && !(typeof d.ui.thinkingWanted === 'function' && !quiet(() => d.ui.thinkingWanted()));
  const thinkAudible = () => !!d.thinking && prefs().thinkingSound !== false;   // the same in every display (None, Orb, Character): do-not-disturb does not mute the sound
  function thinkQuiet() { return ended || hiddenHold || !awaitingReply || sttPending || pendingAsk || speaking || personSpeaking || pendingAnnounce || queue.length; }
  function muteThinking() {   // the sound only; the clock stays
    if (!thinkingOn) return;
    thinkingOn = false;
    quiet(() => d.thinking.stop());
    if (!speaking) quiet(() => vad.setPlaybackActive(false));
  }
  function stopThinking() {
    if (thinkTimer !== null) { quiet(() => d.clearTimer(thinkTimer)); thinkTimer = null; }
    thinkStep = 0;
    muteThinking();
  }
  // Pulse 0 (the small silent one) happens at t0, pulse 1 at t0 + 1000, and every next one at the previous one's time + its
  // cluster length + its own gap (all on the controller's clock, so the audio mapping of event.at never makes it drift).
  const thinkPlan = (k) => {
    if (typeof voiceThinkingCluster !== 'function') return null;
    const tp = d.thinkingPlan || {};
    return quiet(() => voiceThinkingCluster({ seed: thinkSeed, index: k - 1, variant: tp.variant, gapMinMs: tp.gapMinMs, gapSpreadMs: tp.gapSpreadMs })) || null;
  };
  function thinkTick() {
    thinkTimer = null;
    if (thinkQuiet()) { stopThinking(); return; }
    const k = thinkStep++, vis = thinkVisual();
    const plan = k > 0 ? thinkPlan(k) : null;
    const ev = plan ? voiceThinkingEvent(plan, perfNow() + 20)
      : { at: perfNow() + 20, kind: k === 0 ? 'tick' : 'cluster', pops: [], attackMs: 250, decayMs: 1000, strength: k === 0 ? 0.35 : 1 };
    thinkDueAt = k === 0 ? thinkT0 + VOICE_CALL_THINK_MS : thinkDueAt + (plan ? plan.durationMs + plan.gapAfterMs : 2500);
    if (k > 0 && thinkAudible()) {
      if (!thinkingOn) {
        thinkingOn = true;
        quiet(() => vad.setPlaybackActive(true));   // the pulse is playback: it must not trigger the barge-in detector
        if (typeof d.thinking.pulse !== 'function') quiet(() => d.thinking.start());
      }
      if (!vis) { if (typeof d.thinking.pulse === 'function') quiet(() => d.thinking.pulse()); }   // no display: the plain sound, no event
      else if (typeof d.thinking.pulse === 'function') {
        // The sound schedules the pulse once on the audio clock and moves ev.at to when it is heard (it mutates ev or returns one);
        // the picture then gets the same event. A sound that did not play (false) leaves the controller's clock and is not audible.
        const at0 = ev.at, r = quiet(() => d.thinking.pulse(ev));
        if (r && typeof r === 'object' && r !== ev && Number.isFinite(Number(r.at))) ev.at = Number(r.at);
        const now = perfNow();
        if (!Number.isFinite(ev.at) || ev.at < now - 100 || ev.at > now + 2000) ev.at = at0;   // never a stale or wild time
        if (r === false) muteThinking();
      }
    } else muteThinking();
    if (vis) quiet(() => ui.thinkingPulse(ev));
    if (thinkTimer === null && !ended) thinkTimer = d.setTimer(thinkTick, Math.max(0, thinkDueAt - perfNow()));
  }
  function armThinking() {
    if (ended || hiddenHold || thinkTimer !== null || thinkStep > 0 || !awaitingReply || sttPending || pendingAsk || (!thinkVisual() && !thinkAudible())) return;
    thinkT0 = perfNow();
    const sd = Number(d.thinkingPlan && d.thinkingPlan.seed);
    thinkSeed = Number.isFinite(sd) ? sd : Math.floor(Math.random() * 4294967296);
    thinkTick();
  }
  // The person's settings changed (the in-chat voice panel): re-read them now. Muting stops the sound, not the clock.
  function setPrefs() {
    const p = prefs();
    if (!thinkVisual() && !thinkAudible()) stopThinking();   // no display: the sound switched off ends the wait (a fresh one starts when it is on again)
    else if (!thinkAudible()) muteThinking();
    armThinking();
    if (d.thinking && d.thinking.setVolume && Number.isFinite(Number(p.thinkingVolume))) quiet(() => d.thinking.setVolume(Math.max(0, Math.min(1, Number(p.thinkingVolume)))));
  }

  function clearStill() { if (stillTimer !== null) { quiet(() => d.clearTimer(stillTimer)); stillTimer = null; } }
  // One spoken line (VOICE_THINKING_LINES) when a turn runs and nothing was said for 20 s; not again until something else is said.
  function armStill() {
    if (ended || stillTimer !== null || stillSaid || !awaitingReply) return;
    const since = Math.max(lastSpokenAt === null ? -Infinity : lastSpokenAt, turnAt === null ? -Infinity : turnAt);
    const wait = Number.isFinite(since) ? Math.max(200, VOICE_CALL_STILL_MS - (now() - since)) : VOICE_CALL_STILL_MS;
    stillTimer = d.setTimer(checkStill, wait);
  }
  function checkStill() {
    stillTimer = null;
    if (ended || hiddenHold || stillSaid || !awaitingReply) return;
    if (speaking || personSpeaking || sttPending || pendingAsk || pendingAnnounce || queue.length) return;   // settle() arms it again when it is quiet
    const since = Math.max(lastSpokenAt === null ? -Infinity : lastSpokenAt, turnAt === null ? -Infinity : turnAt);
    if (Number.isFinite(since) && now() - since < VOICE_CALL_STILL_MS) { armStill(); return; }
    stillSaid = true;
    let fresh = VOICE_THINKING_LINES.filter(l => !stillUsed.includes(l));
    if (!fresh.length) { stillUsed = []; fresh = VOICE_THINKING_LINES; }
    const line = fresh[0]; stillUsed.push(line);   // never the same line twice in one wait
    enqueue(line, 'still');
  }
  // Standby (deps.wake(), optional): { phrase, quietMs, local } while the person has the wake phrase on, else null (switched off).
  // local is true only when speech is known to be recognized on this computer. Standby shows state 'standby' (ui.state gets the
  // phrase as its second argument), drops everything said that does not start with the phrase and is left again when the phrase is
  // heard; an awake call that stays quiet for quietMs goes back to standby. Wake mode starts only with local true, and once on it fails
  // closed: if local turns false the call stays in (or returns to) standby and nothing heard there is even transcribed. Only the
  // person switching it off (wake() -> null) makes it an ordinary call. Without deps.wake nothing here acts.
  const wake = () => { if (press || !d.wake) return null; const w = quiet(() => d.wake()); return w && typeof w === 'object' ? w : null; };
  const wakePhrase = () => { const w = wake(); return w && typeof w.phrase === 'string' ? w.phrase : ''; };
  let standby = false, wakeMode = false, wakeSeq = 0, quietTimer = null, chimeTimer = null, statePhrase = '';
  let capWake = null, heardShown = false;   // heardShown: a 'Heard' line is on screen (cleared when the call goes back to standby)   // { sb, seq } taken when the person starts to speak: what counts is whether the call was in standby then
  const wakeIdle = () => !awaitingReply && !bgWords.length && !speaking && !personSpeaking && !sttPending && !queue.length && !current && !pendingAsk && !pendingAnnounce;
  function clearQuiet() { if (quietTimer !== null) { quiet(() => d.clearTimer(quietTimer)); quietTimer = null; } }
  function enterStandby() {
    if (ended) return;
    if (!standby) log('standby', { on: true });
    standby = true; clearQuiet(); stopThinking();
    if (heardShown) { heardShown = false; quiet(() => ui.heard('')); }   // the last message does not stay on screen while waiting
    if (!speaking) setState('standby');
  }
  function leaveStandby() { if (standby) log('standby', { on: false }); standby = false; clearQuiet(); settle(); }
  // The soft chime (deps.chime, the page's own short tone): the wake phrase heard, and the cue of something that came in for the person.
  function playChime() {
    quiet(() => d.chime && d.chime());
    quiet(() => vad.setPlaybackActive(true));   // the chime is playback: it must not be taken as speech
    if (chimeTimer !== null) quiet(() => d.clearTimer(chimeTimer));
    chimeTimer = d.setTimer(() => { chimeTimer = null; if (!ended && !speaking) quiet(() => vad.setPlaybackActive(false)); }, 700);
  }
  function setState(name) {
    const phrase = name === 'standby' ? wakePhrase() : '';
    if (name === state && phrase === statePhrase) return;   // (the phrase of a standby can change with the setting)
    state = name; statePhrase = phrase; log('state', { to: name }); quiet(() => ui.state(name, phrase));
  }
  function armQuiet() {
    const w = wake();
    if (!wakeMode || standby || state !== 'listening' || !wakeIdle()) { clearQuiet(); return; }
    if (quietTimer !== null) return;
    const ms = w && VOICE_WAKE_QUIET_MS.includes(w.quietMs) ? w.quietMs : 20000;
    quietTimer = d.setTimer(() => {
      quietTimer = null;
      if (ended) return;
      if (wakeMode && !standby && wakeIdle()) enterStandby(); else settle();
    }, ms);
  }
  function settle() {
    if (ended) return;
    if (cuePending) tryCue();   // a cue that waited for the speaking to be over
    if (!speaking && !personSpeaking && queue.length) { clearQuiet(); runQueue(); return; }   // lines that waited while the person spoke are read now
    if (!(speaking && !audible)) setState(speaking ? 'speaking' : standby ? 'standby' : personSpeaking ? 'hearing' : bgWords.length && bgMode() !== 'off' ? 'background' : awaitingReply ? 'thinking' : 'listening');   // a line not yet audible keeps what is shown
    armQuiet();
    pumpAnnounce();
    armStill();
    if (awaitingReply && !speaking && !personSpeaking && !standby) armThinking();   // a long quiet stretch inside a running turn gets the sound too
  }
  function runAfter(item) { if (item && item.after) { const f = item.after; item.after = null; quiet(f); } }
  function enqueue(text, kind, after, onStart, again, note) {   // note: the line is a note about what was left out (not one of a reply's counted sentences)
    if (ended || !text) return;
    const item = { text, kind, after, onStart, again, note: !!note };
    queue.push(item);
    if (current && queue[0] === item) prefetchNext();   // a line is being spoken and this one is the next
    if (!speaking && !personSpeaking) runQueue();   // never start reading while the person is speaking: the line waits
  }
  // d.prefetch(text) (optional page function): the next line to be spoken is asked for ahead of time. Only the ONE line at queue[0], once per item.
  function prefetchNext() {
    const n = queue[0];
    if (!n || n.prefetched || typeof d.prefetch !== 'function') return;
    n.prefetched = true;
    quiet(() => { const r = d.prefetch(n.text); if (r && typeof r.catch === 'function') r.catch(() => {}); });
  }
  // The pre-roll: d.prime() is waited for, VOICE_PRIME_MAX_MS at most (a prime that never answers does not hold the call).
  async function primeOutput() {
    let timer = null, capped = false;
    await Promise.race([
      // no d.prime (the desktop page): a keep-alive route (Bluetooth, car) still gets the old fixed wait, now before the first line itself
      typeof d.prime === 'function'
        ? new Promise((resolve) => { let p; try { p = d.prime(); } catch { p = null; } Promise.resolve(p).then(resolve, resolve); })
        : new Promise((resolve) => { d.setTimer(resolve, VOICE_CALL_LEAD_IN_MS); }),
      new Promise((resolve) => { timer = d.setTimer(() => { timer = null; capped = true; resolve(); }, VOICE_PRIME_MAX_MS); }),
    ]);
    if (capped) log('timeout', { what: 'prime' });
    if (timer !== null) quiet(() => d.clearTimer(timer));
  }
  // With d.prime: the first line of the call, after a reconnect (primeDue) and after VOICE_PRIME_IDLE_MS idle. Without it (the desktop page) the
  // keep-alive route's fixed wait only before the first line of the call and after a reconnect: it plays no sound, so an idle re-wait only delays.
  const needPrime = () => typeof d.prime === 'function'
    ? primeDue || (lastPlayEndAt !== null && now() - lastPlayEndAt > VOICE_PRIME_IDLE_MS)
    : !!d.keepAlive && primeDue;
  // Echo is plausible (the echo-text guard applies) only where the page says so (deps.echoGuard: the phone page on iOS, the speaker close to the
  // microphone) or where the detector's track reports no echo cancellation. Elsewhere words said over a reply are always the person's.
  const echoPlausible = () => d.echoGuard === true || quiet(() => { const i = vad.info && vad.info(); return !!i && i.echoCancellation === false; }) === true;
  // The texts spoken lately (the one playing, and those that ended within VOICE_ECHO_TEXT_MS), as one text.
  function echoSnapshot() {
    const t = now();
    echoTexts = echoTexts.filter(e => e.open || t - e.at <= VOICE_ECHO_TEXT_MS);
    return echoTexts.map(e => e.text).join(' ');
  }
  // A piece of speech begins: during playback or its echo hold, what was just spoken is kept to compare its transcript with (else null).
  function echoAtBegin() {
    const p = Number(prefs().echoHold), hold = Number.isFinite(p) && p >= 0 ? p : VOICE_ECHO_HOLD_MS;
    const inHold = lastPlayEndAt !== null && now() - lastPlayEndAt <= hold;
    if (!speaking && !inHold) return null;
    const t = echoSnapshot();
    return t ? t : null;
  }
  async function runQueue() {
    if (hiddenHold) return;   // the page is hidden: what waits is read when it is back (pageBack)
    const my = gen;
    const confirms = d.speakConfirms === true;
    speaking = true; audible = !confirms; stopThinking(); if (audible) setState('speaking'); quiet(() => vad.setPlaybackActive(true));
    let primed = false;
    while (queue.length && my === gen && !personSpeaking) {
      if (!primed && needPrime()) {
        primed = true;
        await primeOutput();
        if (my !== gen) return;   // cut or hung up meanwhile: nothing is spoken (primeDue stays: the next line primes again)
        continue;   // the person may have begun to speak meanwhile
      }
      primed = true; primeDue = false;
      current = queue.shift();
      const line = current;
      line.backSeq = backSeq;
      lineStat = d.echoGuard === true ? { peak: 0, over: 0, frames: 0, need: null } : null;
      if (current.onStart) { const f = current.onStart; current.onStart = null; quiet(f); }   // the line really starts playing
      let ok = true;
      lastSpokenAt = now();
      const echo = { text: line.text, at: now(), open: true };
      line.echo = echo; line.heard = false;
      // only a reply's own lines are compared with what is heard (a question's options are answered by name), and with speakConfirms only once
      // the line is audible (its onPlaying): a line whose audio never came cannot have an echo
      const pushEcho = () => { if (line.kind === 'reply' && !echoTexts.includes(echo)) echoTexts.push(echo); };
      if (!confirms) pushEcho();
      // speakConfirms: 'speaking' is shown while the audio of THIS line really plays (per line: onPlaying of a line only acts for that line). A later
      // line of the run whose onPlaying has not come within VOICE_LINE_CONFIRM_MS shows 'thinking' again until it does.
      let confirmTimer = null;
      const onPlaying = () => {
        if (ended || my !== gen || current !== line || line.heard) return;
        line.heard = true; pushEcho();
        if (confirmTimer !== null) { const id = confirmTimer; confirmTimer = null; quiet(() => d.clearTimer(id)); }
        if (!audible) { audible = true; setState('speaking'); }
      };
      if (confirms && audible) {
        confirmTimer = d.setTimer(() => {
          confirmTimer = null;
          if (ended || my !== gen || current !== line || line.heard || !audible) return;
          log('timeout', { what: 'line-confirm' });
          audible = false; setState('thinking');
        }, VOICE_LINE_CONFIRM_MS);
      }
      // This line starts first, then the one waiting behind it is fetched ahead: starting a line may stop the previous playback (the desktop page
      // does, and clears its fetched-ahead audio then), so a prefetch made before it would be thrown away.
      let spoken;
      try { spoken = d.speak(current.text, { onPlaying }); } catch { spoken = Promise.resolve(false); }
      prefetchNext();
      try { ok = await spoken; } catch { ok = false; }
      if (confirmTimer !== null) { const id = confirmTimer; confirmTimer = null; quiet(() => d.clearTimer(id)); }
      if (my !== gen) return;
      flushPeak();
      const item = current; current = null;
      lastSpokenAt = now();
      echo.open = false; echo.at = now(); lastPlayEndAt = now();
      if (item.kind !== 'still') stillSaid = false;   // something new was said: the next long silence may be filled again
      if (ok === false) {
        // A failed or cut line drops what waits behind it, except a microphone line ('mic': lost / back / switched), which is
        // tried ONCE more: sending the person's last words stops playback, and that must not swallow "I lost the microphone".
        // Only the line that was cut uses up its retry; mic lines still waiting keep theirs (each gets at most two real attempts).
        const retryItem = item.kind === 'mic' && !item.retried;
        const keep = (retryItem ? [item] : []).concat(queue.filter(q => q.kind === 'mic'));
        for (const q of queue) if (!keep.includes(q)) runAfter(q);
        if (retryItem) item.retried = true;
        queue = keep;
        if (retryItem) continue;   // its after() runs when it is really done
      }
      runAfter(item);
    }
    if (my !== gen) return;
    speaking = false; audible = false; quiet(() => vad.setPlaybackActive(false));
    maybeReplyEnd();
    settle();
  }
  // listen.peak: for the line that played (its end or its cut), the highest speech probability the detector reported meanwhile, how many frames were at or above the
  // positive threshold in force, that threshold and the frames seen. Diagnostics only: nothing changes. iPhone / iPad (deps.echoGuard) only; nothing for a line with no frames.
  function peakFrame(probs) {
    const s = lineStat;
    if (!s || !current || !probs) return;
    const p = Number(probs.isSpeech);
    if (!Number.isFinite(p)) return;
    // the threshold in force comes from the detector; a detector that does not say is computed from the same inputs (the sensitivity, capped while a reply plays)
    let need = quiet(() => (typeof vad.threshold === 'function' ? vad.threshold() : null));
    if (!Number.isFinite(need)) need = quiet(() => voiceVadThresholds(Math.min(Number.isFinite(Number(prefs().interruptSensitivity)) ? Number(prefs().interruptSensitivity) : 50, VOICE_STRICT_TALKOVER_SENS), true).positiveSpeechThreshold);
    s.frames++; if (p > s.peak) s.peak = p;
    if (Number.isFinite(need)) { s.need = need; if (p >= need) s.over++; }
  }
  function flushPeak() {
    const s = lineStat; lineStat = null;
    if (!s || !s.frames) return;
    log('listen.peak', { peak: Math.round(s.peak * 100) / 100, over: s.over, need: s.need === null ? 0 : Math.round(s.need * 100) / 100, frames: s.frames });
  }
  // Cuts what is being read at once. True when part of a reply was cut (the rest of that reply is then skipped).
  // byPerson: the person's real speech cut it, so the thresholds drop at once (no echo hold-over over their own words), and the
  // microphone lines ('mic': lost / back / switched) are kept: they are about the call, not the reply, and are said when the person
  // stops (the words that cut them may be the last ones heard before the microphone went).
  function cancelSpeaking(byPerson) {
    const items = (current ? [current] : []).concat(queue);
    const hadReply = items.some(i => i.kind === 'reply');
    // a mic line that was PLAYING when cut is kept once (it is not replayed on every barge-in); waiting ones are kept as they are
    const keep = byPerson ? items.filter(i => i.kind === 'mic' && !i.again && !(i === current && i.retried)) : [];
    if (current && keep.includes(current)) current.retried = true;
    if (current && current.echo) { current.echo.open = false; current.echo.at = now(); }
    if (current) lastPlayEndAt = now();
    flushPeak();
    gen++; queue = keep; current = null;
    if (speaking) { speaking = false; audible = false; quiet(() => vad.setPlaybackActive(false, !!byPerson)); }
    quiet(() => d.cancelSpeech());
    items.filter(i => !keep.includes(i)).forEach(runAfter);
    return hadReply;
  }

  const readWords = () => prefs().detailsReadWords;   // 'Read short extra parts aloud' (undefined: the default, 40)
  // The reply text as it is spoken: after a sentence released at a tool (speakBeforeTool) a break is kept there, also when the text that
  // follows was joined straight onto it, so the released sentence stays complete and the next one starts fresh. Speech only: lastText
  // (saved and shown) is never changed.
  function withToolBreak(t) {
    if (toolBreakText === null || !t.startsWith(toolBreakText)) return t;
    let out = '', from = 0;
    for (const at of toolBreakAt) { out += t.slice(from, at) + (/^\s/.test(t.slice(at)) ? '' : '\n'); from = at; }   // every release in this reply, in order
    return out + t.slice(from);
  }
  function completeCount() { return voiceReplySentences(withToolBreak(lastText), false, readWords()).sentences.length; }
  // The whole reply is over, reported ONCE (ui.reply('end')) for the display's reaction: its text is complete AND nothing is read or waiting to be
  // read (so a gap between two sentences of a growing reply is not the end) AND the person is not speaking. With no speech (voice off, a failed
  // line) that is the moment the text is complete; otherwise right after the last line ended, before the call returns to listening.
  function maybeReplyEnd() {
    if (ended || replyEnded || !lastDone || awaitingReply || cutSkip || speaking || personSpeaking || current || queue.length) return;
    replyEnded = true;
    quiet(() => ui.reply('end'));
  }
  // The call log's record of the "details are in the chat" decision for a reply (once, when it is complete): how many sentences are read, how many are
  // held back for the chat, which rule decided, and whether a note about the rest is spoken. Counts and a token only, never the words.
  function logReplyRead(r) {
    if (typeof d.log !== 'function') return;
    quiet(() => {
      const text = withToolBreak(lastText);
      const all = voiceReplySentences(text, true, readWords(), true).sentences.length, read = r.sentences.length;
      // held = what stays in the chat: the sentences not read, and with a note at least the detail lines after the lead (a table's rows, a list's items, a code block's lines)
      const sp = voiceSpokenLead(text, true), restLines = sp.cut ? text.replace(/\r\n?/g, '\n').slice(sp.lead.length).split('\n').filter(l => l.trim()).length : 0;
      let rule;
      if (readFull) rule = 'read-full';
      else if (r.note) rule = 'note.' + (r.note === VOICE_NOTE_LIST.trim() ? 'list' : r.note === VOICE_NOTE_TABLE.trim() ? 'table' : r.note === VOICE_NOTE_CODE.trim() ? 'code' : 'details');
      else rule = sp.cut ? 'short-rest' : 'whole-reply';
      log('reply.read', { sentences: read, held: r.note ? Math.max(1, all - read, restLines) : Math.max(0, all - read), rule, note: !!r.note, cut: cutSkip });
    });
  }
  // Reply text so far (markdown) and whether the turn is over: speaks the complete sentences that are new.
  // turnId: the turn this text belongs to (the page knows it from the event / stream; undefined when it does not).
  function onReplyText(full, done, turnId) {
    if (ended) return;
    // merging: turn A (the fragment) may be replaced by a merged message: ITS latest text waits (replayed when the stop is refused, dropped when it is confirmed). Text of another
    // turn is handled normally; text whose turn is unknown counts as A's (A's late text is never spoken).
    if (merging && (turnId == null || turnId === '' || String(turnId) === mergeTurnId)) { mergeBuf = { full, done, turnId }; return; }
    if (lastFragment && (done || String(full == null ? '' : full).trim())) lastFragment = null;   // the agent began to answer it (or its turn is over): it is no fragment to complete any more
    lastText = String(full == null ? '' : full); lastDone = !!done;
    if (!done) replyRecorded = false;   // a reply is being written: its text is saved once, when complete
    if (!done && !awaitingReply && !cutSkip) { awaitingReply = true; replyEnded = false; }
    if (!done) doneSeen = false;   // a reply being written: a done seen before belonged to an earlier one
    const r = voiceReplySentences(withToolBreak(lastText), !!done, readWords(), readFull);
    // once a done was processed for this reply, a later one (the pref may have changed: fewer sentences) never lowers what was spoken;
    // nor does text that goes on from a sentence released at a tool (a guard: it cannot be taken back, and a reply is never read again from the start)
    const goesOn = toolBreakText !== null && lastText.startsWith(toolBreakText);
    if (!((doneSeen || goesOn) && r.sentences.length < spokenCount)) {
      if (r.sentences.length < spokenCount) spokenCount = 0;
      if (cutSkip) spokenCount = r.sentences.length;
      else { for (const s of r.sentences.slice(spokenCount)) enqueue(s, 'reply'); spokenCount = r.sentences.length; }
    }
    if (done) {
      if (!doneSeen) logReplyRead(r);
      if (recorder && !replyRecorded && lastText.trim()) { replyRecorded = true; quiet(() => d.recordReplyText(lastText)); }
      if (!cutSkip && r.note && !noteSpoken) enqueue(readOffer ? r.note : voicePlainNote(r.note), 'reply', null, null, false, true);
      noteSpoken = true; awaitingReply = false; doneSeen = true; toolBreakText = null;
      clearStill(); stopThinking(); quiet(() => ui.activity(''));
      if (!speaking) { maybeReplyEnd(); settle(); }
    }
  }
  // The hub says this reply must be READ IN FULL (the person asked to hear details): from now on every complete sentence of the whole reply is read, no note.
  // It may come before the reply's first text (the flag survives until the next turn / interjection begins), mid-reply, or after the reply is done
  // (a note still waiting is dropped and the rest is read; a note already playing is left to finish).
  function onReadFull() {
    if (ended || readFull) return;
    readFull = true;
    if (cutSkip) return;
    const hadNote = queue.some(i => i.kind === 'reply' && i.note);
    if (hadNote) queue = queue.filter(i => !(i.kind === 'reply' && i.note));
    if (lastText && ((doneSeen && lastDone) || !lastDone)) onReplyText(lastText, lastDone);
  }
  // The page learned the flag belongs to an older reply (a typed turn started): clear it. Never touches the queue or what is being spoken.
  function resetReadFull() { readFull = false; }
  // The agent's own tool started (a running 'tool' item): the model stopped writing to use it, and the text after it starts a new paragraph
  // (paragraphAfterTool), so the text before it is complete for now. Its last sentence is held back while streaming until more text follows
  // it, and on the gateway that text only comes after the tool, so a finished last sentence ("Let me check that for you.") is spoken now.
  // An unfinished one ("Let me check") or a lone list marker ("1.") stays held. Other activity (an interjection, a worker's progress, a tool
  // finishing) is no such boundary: the model may still be writing that sentence ("3." -> "3.5").
  function speakBeforeTool(item) {
    if (!item || item.kind !== 'tool' || item.status !== 'running') return;
    if (!awaitingReply || cutSkip || lastDone || !lastText || /\s$/.test(lastText) || lastText === toolBreakText) return;
    const lastLine = lastText.slice(lastText.lastIndexOf('\n') + 1);
    if (!/[.!?]["')\]*_]*$/.test(lastText) || /^[ \t]*(?:[-*+•◦▪‣`~#|_=]+|\d+[.)]?)$/.test(lastLine)) return;
    if (toolBreakText === null || !lastText.startsWith(toolBreakText)) toolBreakAt = [];   // a reply that does not go on from the last release starts afresh
    toolBreakText = lastText; toolBreakAt.push(lastText.length);
    onReplyText(lastText, false);
  }
  // A tool activity of the running turn: shown silently (ui.activity); spoken only when the page's speakActivity() says so.
  function onActivity(item) {
    if (ended) return;
    if (!awaitingReply && !quiet(() => d.isTurnRunning())) return;
    speakBeforeTool(item);
    quiet(() => ui.activity(voiceStatusLine(item)));
    if (state !== 'thinking' || speaking || personSpeaking || pendingAsk || pendingAnnounce) return;
    if (!quiet(() => d.speakActivity && d.speakActivity())) return;
    if (lastStatusAt !== null && now() - lastStatusAt < VOICE_CALL_STATUS_GAP_MS) return;
    lastStatusAt = now();
    enqueue(voiceStatusLine(item), 'status');
  }

  function onAsk(ask) {
    if (ended || !ask) return;
    const options = Array.from(ask.options || []).map(o => (typeof o === 'string' ? o : (o && (o.label || o.value || o.text)) || '')).filter(Boolean);
    pendingAsk = { id: ask.request_id, options, free: !options.length || ask.allow_free_text === true || ask.allow_other === true, reasked: false, tapped: false };
    if (standby && wake() && wake().local === true) { log('standby', { on: false }); standby = false; clearQuiet(); }   // the agent asks: the answer is listened for without the phrase (talk from before the question is still dropped)
    enqueue(String(ask.question || '') + (options.length ? ' Options: ' + voiceJoinOr(options) + '.' : ''), 'ask');
  }
  function onAskDone(id) { if (pendingAsk && (id == null || pendingAsk.id === id)) pendingAsk = null; }

  function showHeld() { quiet(() => ui.held(heldList.map(h => Object.assign({}, h)))); }
  function onHeld(item, quietFlag) {
    if (ended || !item || heldList.some(h => h.id === item.id)) return;
    const entry = Object.assign({}, item, { later: false, announced: false });
    heldList.push(entry); showHeld();
    if (!quietFlag && mode === 'announce') { announceQueue.push(entry); pumpAnnounce(); }
  }
  // The hub says an item was decided. 'later' keeps it (deferred: shown with "later", buttons stay, not announced again);
  // 'now' and 'skip' (or no choice) remove it.
  function onHeldDone(id, choice) {
    announceQueue = announceQueue.filter(h => h.id !== id);
    if (pendingAnnounce && pendingAnnounce.id === id) { quiet(() => d.clearTimer(pendingAnnounce.timer)); pendingAnnounce = null; }
    if (choice === 'later') { const e = heldList.find(h => h.id === id); if (e) { e.later = true; e.announced = true; } }
    else heldList = heldList.filter(h => h.id !== id);
    showHeld(); settle();
  }
  // The hub's list of held items (the start answer, every heartbeat answer): merged by id, a known item keeps its state.
  function hydrate(list) {
    if (ended || !Array.isArray(list)) return;
    let changed = false;
    for (const item of list) {
      if (!item || item.id == null) continue;
      const known = heldList.find(h => h.id === item.id);
      // 'allowed': the person said now and the producer runs it; 'done': it ran. Neither waits for a decision any more.
      if (item.state === 'done' || item.state === 'allowed') {
        if (known) { heldList = heldList.filter(h => h !== known); announceQueue = announceQueue.filter(h => h !== known); changed = true; }
        // decided elsewhere (another device, an admin) while it was being asked: the question is over, the next one may come
        if (pendingAnnounce && pendingAnnounce.id === item.id) { if (pendingAnnounce.timer !== null) quiet(() => d.clearTimer(pendingAnnounce.timer)); pendingAnnounce = null; changed = true; }
        continue;
      }
      if (known) { if (item.state === 'later' && !known.later) { known.later = true; known.announced = true; changed = true; } continue; }
      const later = item.state === 'later';
      const entry = Object.assign({}, item, { later, announced: later });
      heldList.push(entry); changed = true;
      if (!later && mode === 'announce') announceQueue.push(entry);
    }
    if (changed) { showHeld(); pumpAnnounce(); }
  }
  function decide(id, choice) {
    const entry = heldList.find(h => h.id === id);
    if (!entry || !['now', 'later', 'skip'].includes(choice)) return;
    announceQueue = announceQueue.filter(h => h.id !== id);
    if (pendingAnnounce && pendingAnnounce.id === id) { quiet(() => d.clearTimer(pendingAnnounce.timer)); pendingAnnounce = null; }
    if (choice === 'later') entry.later = true; else heldList = heldList.filter(h => h.id !== id);
    showHeld();
    const failed = () => { if (!linkLost) quiet(() => ui.toast('Could not send that choice.')); };
    try { Promise.resolve(server.decide(id, choice, callId)).catch(failed); } catch { failed(); }
    settle();
  }
  function pumpAnnounce() {
    if (pumpTimer !== null) { quiet(() => d.clearTimer(pumpTimer)); pumpTimer = null; }
    if (ended || state !== 'listening' || speaking || personSpeaking || sttPending || pendingAsk || pendingAnnounce || !announceQueue.length) return;
    const wait = speechEndAt === null ? 0 : VOICE_CALL_PAUSE_MS - (now() - speechEndAt);
    if (wait > 0) { pumpTimer = d.setTimer(() => { pumpTimer = null; pumpAnnounce(); }, wait); return; }
    const item = announceQueue.shift();
    item.announced = true;
    const me = { id: item.id, timer: null, heard: false };
    pendingAnnounce = me;
    const start = () => {
      if (pendingAnnounce !== me) return;
      me.timer = d.setTimer(() => { if (pendingAnnounce === me) decide(me.id, 'later'); }, VOICE_CALL_ANSWER_MS);
    };
    enqueue(voiceAnnounceLine(item), 'announce', start, () => { me.heard = true; });
  }
  function setMode(m) {
    if (m !== 'announce' && m !== 'dnd') return;
    mode = m;   // the thinking sound is not touched: do-not-disturb holds announcements, not the thinking sound
    if (m === 'dnd') announceQueue = [];
    else announceQueue = heldList.filter(h => !h.later && !h.announced && !(pendingAnnounce && pendingAnnounce.id === h.id));
    quiet(() => Promise.resolve(server.mode(m, callId)).catch(() => {}));
    pumpAnnounce();
  }

  // The first speech-like frame (vad-web onSpeechStart): the person may be starting to talk. Nothing new is started over
  // them, and an answer belongs to the announcement that was pending at this moment. A false start ends in onMisfire.
  // An answer belongs to an announcement only once its line started playing (talking over it to answer is fine) or was
  // read out (its answer timer runs from then); a line still waiting in the queue was not heard yet.
  const heardAnnouncement = () => (pendingAnnounce && pendingAnnounce.heard ? pendingAnnounce.id : null);   // heard: its line started playing
  // A first frame that is followed by nothing (the audio stopped: an incoming phone call, a suspended audio context)
  // must not leave the call deaf and mute: after 4 s without real speech, a misfire or an end, it is let go.
  let beginTimer = null;
  const clearBegin = () => { if (beginTimer !== null) { quiet(() => d.clearTimer(beginTimer)); beginTimer = null; } };
  // The frame watchdog (see VOICE_FRAME_GAP_MS). lastFrameAt: the last detector frame (0 = none yet this call: a detector that never sends frames is not watched).
  // pieceId counts the real-speech pieces, so a firing that was awaiting endPiece knows whether it is still the same piece afterwards.
  let lastFrameAt = 0, pieceStartAt = 0, watchTimer = null, pieceId = 0;
  const disarmWatch = () => { if (watchTimer !== null) { quiet(() => d.clearTimer(watchTimer)); watchTimer = null; } };
  function armWatch() {
    if (watchTimer !== null || ended) return;
    watchTimer = d.setTimer(() => {
      watchTimer = null;
      if (ended || muted || !personSpeaking) return;   // not speaking (or muted): nothing to watch; the next piece arms it again
      const t = now();
      if (lastFrameAt > 0 && t - lastFrameAt >= VOICE_FRAME_GAP_MS) { fireWatch('frames'); return; }
      if (t - pieceStartAt >= (press ? VOICE_PRESS_MAX_MS : VOICE_PIECE_MAX_MS)) { fireWatch('long'); return; }
      armWatch();
    }, VOICE_WATCHDOG_TICK_MS);
  }
  // Once per piece (the timer is gone first): say why, make the detector end the piece through the normal onSpeechEnd (what was heard is transcribed and
  // sent), and when no end or misfire came, let the piece go. After lost frames the microphone is also opened again (its result goes through onMicChange),
  // and so it is when the detector could not end the piece and listen again (endPiece false): the reopen restarts a detector left paused, or the call
  // says the microphone is lost, never "Listening" while nothing is heard.
  async function fireWatch(reason) {
    const id = pieceId;
    log('timeout', { what: reason === 'frames' ? 'mic-frames' : press ? 'press-max' : 'piece-max' });
    quiet(() => ui.toast(reason === 'frames' ? VOICE_FRAMES_LOST_LINE : press ? VOICE_PRESS_LONG_LINE : VOICE_PIECE_LONG_LINE));
    // Tap to talk: the press ends here, as if the person let go (the piece is cut and sent at once by Mute's path); the microphone is opened again after lost frames.
    if (press) {
      talk(false);
      if (reason === 'frames' && !ended) { try { await retryMic(); } catch { /* retryMic never throws */ } }
      return;
    }
    let listening = false;
    if (typeof vad.endPiece === 'function') { try { listening = (await vad.endPiece()) !== false; } catch { listening = false; } }
    if (!ended && !muted && personSpeaking && pieceId === id) dropSpeech();
    if ((reason === 'frames' || !listening) && !ended) { try { await retryMic(); } catch { /* retryMic never throws */ } }
  }
  // A new speech segment begins. When the previous one ended less than 2 s ago and its transcript is not sent yet (still
  // being transcribed, or waiting in line), the previous one is held back: it is joined with this segment into one message.
  function segmentStarting() {
    if (segActive) return;
    segActive = true;
    const c = lastSeg;
    // The earlier piece qualifies while its text is not sent yet (its transcript pending, held, or in the continue wait): one chain,
    // in order, however slow the transcription is, so a later stop word still wins over it.
    if (c && !c.done && !c.hold && !press) {   // (tap to talk: every press is its own message, never joined)
      let resolve; const promise = new Promise((r) => { resolve = r; });
      c.hold = { promise, resolve }; curCand = c;
      if (c.onJoin) { const f = c.onJoin; c.onJoin = null; quiet(f); }   // the wait for more is over: the next piece is coming
    } else curCand = null;
  }
  // The segment was a false start: the held one is sent on its own after all.
  function segmentDropped() {
    segActive = false;
    const c = curCand; curCand = null;
    if (c && c.hold) { c.hold.resolve(null); c.hold = null; }
  }
  // Tap to talk: ui.press(true) follows the admission of the press (the detector's start report for it), not the request (talk(true)). Once per press.
  function showPress() {
    if (!press || !pressing || pressShown) return;
    pressShown = true;
    quiet(() => { if (typeof ui.press === 'function') ui.press(true); });
  }
  function onSpeechBegin() {
    if (ended || personSpeaking || muted) return;
    sinceUnmute = true;
    personSpeaking = true; stopThinking(); clearQuiet();
    capWake = { sb: standby, seq: wakeSeq };
    speechAnn = heardAnnouncement();
    segLinkGen = linkLost ? -1 : linkGen;
    segEcho = echoAtBegin(); segPlay = segEcho !== null || playingNow();
    clearBegin();
    segmentStarting();
    recBegin();
    // Real speech, a misfire and an end all clear this timer, so when it fires no real start came: let the false start go.
    beginTimer = d.setTimer(() => { beginTimer = null; if (!ended && personSpeaking) { personSpeaking = false; speechAnn = null; capWake = null; recDrop(); segmentDropped(); settle(); } }, 4000);
  }
  // Real speech began (the VAD adapter calls this from onSpeechRealStart, so a cough or a click does not cut the reading).
  function onSpeechStart() {
    if (ended) return;
    const wasPlaying = playingNow();
    if (muted) { if (wasPlaying) log('barge.ignored', { reason: 'muted' }); return; }
    if (wasPlaying) { segPlay = true; log('speech.start', { playing: true, standby }); if (standby) log('barge.ignored', { reason: 'standby' }); }
    showPress();
    sinceUnmute = true;
    clearBegin();
    if (watchTimer === null) { pieceStartAt = now(); armWatch(); }   // real speech: the watchdog runs until the piece ends
    if (!personSpeaking) { speechAnn = heardAnnouncement(); segLinkGen = linkLost ? -1 : linkGen; segEcho = echoAtBegin(); }   // no onSpeechBegin came first
    if (!personSpeaking || !capWake) capWake = { sb: standby, seq: wakeSeq };
    personSpeaking = true; stopThinking(); clearQuiet();
    quiet(() => ui.reply('drop'));   // real speech: a reaction that has not played is dropped
    segmentStarting();
    recBegin();   // no onSpeechBegin came first (a begin already decided this speech)
    if (!standby) queue = queue.filter(i => !i.again);   // already repeating themselves: a queued "Say that again." is dropped, never read
    if (!standby && (speaking || queue.length)) {   // in standby a sound does not cut the reading ("<phrase>, stop" does, once heard)
      const items = (current ? [current] : []).concat(queue);   // a note (flagged when queued) is a reply item but not one of the counted sentences
      const n = items.filter(i => i.kind === 'reply' && !i.note).length;
      const noteCut = items.some(i => i.kind === 'reply' && i.note);   // a false start puts the note back too
      const cutReply = cancelSpeaking(true);
      const setSkip = cutReply && awaitingReply && !cutSkip;
      if (setSkip) cutSkip = true;
      if (cutReply) log('barge.cut', { reply: true, note: noteCut });
      if (cutReply) cutRec = { mark: Math.max(0, spokenCount - n), setSkip, noteCut };   // a cut of mic lines only keeps an earlier reply cut to resume
    }
    if (!standby) setState('hearing');   // in standby the person is not addressed until the phrase
  }
  // The VAD heard no real speech after all (a false start): the person is not speaking, and a reply that was cut by it is read on.
  function onMisfire() {
    if (ended || (muteEnd !== pieceId && (muted || !sinceUnmute))) return;
    dropSpeech();
  }
  // A piece whose transcript was the reply's echo or no words at all (onSpeechEnd): the reply it cut is read on, as dropSpeech does, unless the
  // person has begun to speak again or a new turn began since. -> true when it was resumed.
  function resumeCut(rec, turn) {
    if (!rec || ended || personSpeaking || segActive || turnAt !== turn) return false;
    quiet(() => ui.reply('resume'));
    if (rec.setSkip) cutSkip = false;
    spokenCount = rec.mark;
    if (rec.noteCut) noteSpoken = false;
    onReplyText(lastText, lastDone);
    return true;
  }
  function dropSpeech() {
    clearBegin(); disarmWatch(); pieceId++; segmentDropped(); recDrop();
    personSpeaking = false; speechAnn = null; capWake = null; segEcho = null;
    if (segPlay) { segPlay = false; log('barge.ignored', { reason: 'misfire' }); }
    quiet(() => ui.reply('resume'));
    const rec = cutRec; cutRec = null;
    if (rec) {
      if (rec.setSkip) cutSkip = false;
      spokenCount = rec.mark;
      if (rec.noteCut) noteSpoken = false;
      onReplyText(lastText, lastDone);
    }
    settle();
  }
  // Text decides; the optional end-of-turn model (deps.turnModel, audio -> probability finished, or null) can only add doubt:
  // a text that sounds finished is sent when the model says finished or is unsure, and waits when the model says it is not.
  async function soundsUnfinished(text, audio) {
    if (voiceSoundsUnfinished(text)) return true;
    if (!d.turnModel) return false;
    let p = null;
    try { p = await d.turnModel(audio); } catch { p = null; }
    return typeof p === 'number' && Number.isFinite(p) && p < 0.35;
  }
  function onSpeechEnd(audio) {
    // Muted: nothing is heard, except the piece Mute ended at the tap (muteEnd), which is sent. Just unmuted: an end with no speech begun since is a stray fragment.
    const atMute = muteEnd === pieceId;
    if (ended || (!atMute && (muted || !sinceUnmute))) { if (!ended && playingNow()) log('barge.ignored', { reason: muted ? 'muted' : 'stray-end' }); return Promise.resolve(); }
    if (atMute) muteEnd = -1;
    clearBegin(); disarmWatch(); pieceId++;
    // The recorded audio of this speech (null when it was not recorded: standby, paused, no recorder): its transcript is saved below.
    const recHandle = recOn ? quiet(() => recorder.end()) || null : null;
    recOn = false; recDecided = false;
    personSpeaking = false; speechEndAt = now();
    // The reply this piece cut (if any) and the text spoken while it began: an echo of the reply, or a transcript with no words, reads the reply on (resumeCut).
    const cut = cutRec, cutTurn = turnAt, echoText = segEcho; cutRec = null; segEcho = null;
    const wasPlay = segPlay || echoText !== null || !!cut; segPlay = false;
    if (wasPlay) log('speech.end', { playing: playingNow(), ms: pieceStartAt ? Math.max(0, now() - pieceStartAt) : 0 });
    // sb and seq: was this said in standby (when it began, or now), and how many wakes had there been. Said in standby, it needs the phrase unless a wake came
    // in between (the phrase said alone, then this): so neither a switch-off nor a lost recognizer check can release it.
    const cap = capWake || { sb: standby, seq: wakeSeq }; capWake = null;
    const mine = { endAt: now(), ann: speechAnn, carry: '', done: false, hold: null, waiting: false, onJoin: null, sb: cap.sb || standby, seq: cap.seq, muteSeq,
      linkGen: segLinkGen === linkGen && !linkLost ? linkGen : -1 };
    const linkHit = () => linkLost || mine.linkGen !== linkGen;   // the link was lost now, or an outage began since / was going when this piece began
    speechAnn = null; segActive = false;
    const cand = curCand; curCand = null;
    if (cand && cand.hold) cand.hold.resolve(mine);   // the earlier piece hands its text to this one
    lastSeg = mine;
    sttPending++;
    settle();
    sttChain = sttChain.then(async () => {
      let counted = false;
      try {
        let text = '', failed = false;
        const mustMatch = () => standby || (mine.sb && mine.seq === wakeSeq);
        const w0 = wake();
        if (mustMatch() && !(w0 && w0.local === true)) return;   // standby without a recognizer known to be local: not even transcribed
        const dropLong = mustMatch() && !!audio && audio.length > 30 * 16000;   // a long stretch of talk in standby is not transcribed at all
        try { text = dropLong ? '' : await d.stt(audio); } catch {
          failed = true;
          if (!mustMatch()) {
            if (!linkHit()) quiet(() => ui.toast('Could not transcribe that.'));   // during an outage: no error line
            else if (linkLost) linkDropped = true;   // its words really did not get through: "Say that again." follows "Reconnected."
            else if (!ended) enqueue('Say that again.', 'mic', undefined, undefined, true);   // the link is already back
          }
        }
        const raw = String(text || '').trim();
        // Only tags ('(buzzing)', '[BLANK_AUDIO]'): no words, as an empty transcript. Begun during playback (or its echo hold) and matching what was
        // just spoken: the reply's own echo. Neither is the person's words.
        const nonSpeech = !failed && !!raw && voiceIsNonSpeech(raw);
        const echoed = !failed && !nonSpeech && !!raw && echoText !== null && echoPlausible() && voiceEchoMatch(raw, echoText);
        // No words at all ('' : the server strips a tag-only '(buzzing)' to '') for a piece that began during playback or its echo hold and cut a
        // reply: the reply's own sound cut it, as for a tag-only transcript. A piece begun in quiet keeps the empty-transcript handling.
        // (cut is set only when this piece cut a reply, also one whose audio was still on its way, so echoText may be null), only where an echo is
        // plausible (iOS, or a microphone without echo cancellation): elsewhere an empty 'stop' keeps the reply cut.
        const emptyOver = !failed && !raw && !!cut && echoPlausible();
        // The person's words for this piece, as the recognizer gave them, are saved with its audio (also a filler or text that is not sent).
        if (recHandle && !failed && !dropLong && raw && !nonSpeech && !echoed) quiet(() => d.recordTranscript(recHandle.seq, raw));
        if (ended) return;
        const own = nonSpeech || echoed ? '' : raw, n = voiceCallNorm(own);
        const ownOk = !failed && !(n.length < 2 || n.split(' ').every(w => VOICE_CALL_FILLERS.has(w)));
        let t = ownOk ? own : '';
        if (mine.carry) t = ownOk ? (voiceIsStopCommand(own) || (wakeMode && voiceIsSleepCommand(own)) ? own : joinPieces(mine.carry, own)) : mine.carry;   // a stop or sleep command in this piece wins over the earlier one
        // A real stretch of sound (1 s or more) that the recognizer answered with no words at all: say so, nothing is spoken. A filler ('um'), a failed
        // recognizer (it has its own line), standby, and text carried from an earlier piece stay as they were.
        if (!t && !failed && !dropLong && !echoed && !emptyOver && !mustMatch() && !mine.carry && n === '' && audio && audio.length >= 16000) quiet(() => ui.toast(VOICE_EMPTY_LINE));
        if (!t && (nonSpeech || echoed || emptyOver)) { if (wasPlay) log('barge.echo', { reason: echoed ? 'text-match' : nonSpeech ? 'non-speech' : 'empty-cut', resumed: !!cut }); resumeCut(cut, cutTurn); return; }   // the reply it cut is read on, as after a misfire
        if (!t) { if (wasPlay && !mustMatch()) log(failed ? 'barge.ignored' : 'barge.short', failed ? { reason: 'stt-failed' } : { chars: raw.length }); return; }
        if (wasPlay && !mustMatch()) log('barge.accepted', { chars: t.length });
        if (mustMatch()) {   // only the wake phrase is listened for: anything else is dropped (not shown, not sent, nothing kept)
          const w = wake();
          if (!(w && w.local === true)) return;   // switched off, or the check failed, while this was waiting: what was said in standby stays dropped
          const m = voiceWakeMatch(t, w.phrase);
          if (!m.match) return;
          log('standby', { on: false }); standby = false; wakeSeq++;
          playChime();
          if (!m.rest) { settle(); return; }   // the next utterance is the message
          t = m.rest;
        }
        const sleepy = wakeMode && voiceIsSleepCommand(t);
        if (sleepy) { mine.done = true; enterStandby(); return; }   // 'that's all': back to standby at once, not shown, not sent, never joined to what follows
        // Does it sound unfinished? Then it is not sent yet: it waits up to the 'Wait for me to go on' time for the next piece,
        // which takes this text along. Not for a stop command, an answer to a question or an announcement, or when the wait is 0.
        let waited = false, waitStart = 0, ms = 0;
        const waitMore = async (len) => {
          mine.waiting = true;
          let waitTimer = null;
          await new Promise((resolve) => { mine.onJoin = resolve; waitTimer = d.setTimer(resolve, len); });
          if (waitTimer !== null) quiet(() => d.clearTimer(waitTimer));
          mine.waiting = false; mine.onJoin = null;
        };
        // Mute was tapped (now, or while the end-of-turn model decided): sent as it is, no wait for more.
        const mutedSince = () => muted || muteSeq !== mine.muteSeq;   // counted from the end of this piece, before its transcription
        if (!mine.hold && !ended && !atMute && !mutedSince() && !voiceIsStopCommand(t) && !sleepy && !pendingAsk && mine.ann == null && !pendingAnnounce) {
          ms = continueWait();
          if (ms > 0 && await soundsUnfinished(t, audio) && !mutedSince()) {
            if (voiceSoundsUnfinished(t)) ms = unfinishedWait(ms);   // the words themselves are cut off: a pause to think is longer than a breath (only the end-of-turn model in doubt: the setting)
            waited = true; waitStart = now();
            await waitMore(ms);
            if (ended) return;
          }
        }
        // A later piece started (within 2 s, or while this one waited): it takes this text along (unless this one is a stop command: stop wins at once).
        while (mine.hold && !voiceIsStopCommand(t)) {
          // At most 5 s (20 s after a wait for more, which a long next piece may need): a later piece whose end never comes
          // (audio interrupted) must not block this text and every one after it.
          let holdTimer = null, timedOut = false;
          const next = await Promise.race([mine.hold.promise, new Promise((r) => { holdTimer = d.setTimer(() => { timedOut = true; r(null); }, Math.max(waited ? VOICE_CALL_WAIT_HOLD_MS : VOICE_CALL_HOLD_MS, ms)); })]);   // never shorter than the wait itself
          if (holdTimer !== null) quiet(() => d.clearTimer(holdTimer));
          if (ended) return;
          if (next) { next.carry = t; if (next.ann == null) next.ann = mine.ann; return; }
          if (timedOut || !waited) break;
          // A misfire (cough, click) ended the wait early: the rest of the wait goes on.
          const left = ms - (now() - waitStart);
          if (left <= 0 || mutedSince()) break;
          await waitMore(left);
          if (ended) return;
        }
        mine.done = true;
        heardShown = true; quiet(() => ui.heard(t));
        sttPending--; counted = true;   // the transcript is out of the queue: the thinking sound may arm while the turn runs
        await route(t, mine.ann);
      } finally { mine.done = true; if (!counted) sttPending--; settle(); }
    });
    return sttChain;
  }
  async function route(t, ann) {
    if (voiceIsStopCommand(t)) {
      if (bgWords.length || (!awaitingReply && bgBusy())) { bgDrop(); bgUnsay(); cancelSpeaking(); settle(); return; }   // waiting for the background work, or only a hub-started turn runs: the kept words are dropped, nothing more is said and the work itself is not stopped
      cancelSpeaking(); cutSkip = true; awaitingReply = false; stopThinking(); clearStill();
      let stopRes = null; try { stopRes = d.stop(); } catch { stopRes = Promise.reject(new Error('stop threw')); }   // a throwing stop is a failure, never a claim of 'Stopped.'   // the page's stop helper: a promise of the hub's answer ({ stopped: true, turnId } or { stopped: false, message? }) or nothing on an older page
      if (stopRes && typeof stopRes.then === 'function') {
        enqueue('Stopping…', 'stop');   // said at once; the answer decides what follows (an awaited answer never holds the call: d.stop() resolves, never rejects)
        let ans = null; try { ans = await stopRes; } catch { ans = null; }   // a rejecting stop (it never should): the failure is said, never a claim of 'Stopped.'
        if (ended) return;
        if (ans && ans.stopped === true) { enqueue('Stopped.', 'stop'); settle(); return; }   // the same as before: the reply-skip flags are already set, settle() as today
        if (ans && ans.stopped === false && ((typeof ans.message === 'string' && /already (finished|ended|done)/.test(ans.message)) || ans.reason === 'ended')) { enqueue('That reply had already finished.', 'stop'); settle(); return; }   // the reply had already ended: do not claim it was stopped
        enqueue('Could not stop that reply.', 'stop'); settle(); return;   // any other answer or failure: never say 'Stopped.'
      }
      enqueue('Stopped.', 'stop'); settle();   // an older page's stop says nothing back: keep today's behaviour
      return;
    }
    if (pendingAnnounce && ann != null && pendingAnnounce.id === ann) {   // only the announcement pending when the speech began
      const id = pendingAnnounce.id, w = voiceDecisionWord(t);
      decide(id, w || 'later');
      if (w) return;
    }
    if (pendingAsk) {
      const a = pendingAsk, label = voiceMatchChoice(t, a.options);
      if (label !== null || a.free) { pendingAsk = null; quiet(() => d.answerAsk(a.id, label !== null ? label : t)); return; }
      if (!a.reasked) { a.reasked = true; enqueue('Please say one of: ' + voiceJoinOr(a.options) + '.', 'ask'); }
      else if (!a.tapped) { a.tapped = true; enqueue('Please tap one of the options on the screen.', 'ask'); }
      return;
    }
    // A turn the hub started runs and none of his own: his words are kept and sent as his own message when it is over (not interjected into it).
    if (bgWords.length || (!awaitingReply && bgBusy())) { bgKeep(t); return; }
    // The last text sent as a new turn sounded unfinished (a pause to think) and the agent has not begun to answer it: this piece completes it. While that turn
    // still runs it is stopped (d.stopTurn, the page's Stop) and ONE message, the fragment and this piece, is sent instead; the fragment gets no reply of its own.
    // Without a d.stopTurn, or when the stop fails, nothing changes: the piece is interjected as before (and when that finds the turn over, it is merged too).
    const fragment = () => lastFragment && lastFragment.unfinished && now() - lastFragment.at <= VOICE_CALL_FRAGMENT_MS ? lastFragment : null;
    try {
      const frag = fragment();
      // The automatic Stop is only for the turn the fragment's own send started: its id is known and it is the latest own turn (a later turn B is never stopped).
      if (frag && frag.turnId && frag.turnId === ownTurnId && typeof d.stopTurn === 'function' && quiet(() => d.isTurnRunning())) {
        merging = true; mergeBuf = null; mergeTurnId = frag.turnId;
        let stopped = false;
        try { const r = await d.stopTurn(frag.turnId); stopped = r === true || !!(r && r.stopped === true); } catch { stopped = false; }
        if (ended) { merging = false; mergeBuf = null; quiet(() => d.keepWords && d.keepWords(joinPieces(frag.text, t))); return; }
        if (stopped) {
          mergeBuf = null;
          cancelSpeaking();   // whatever of the dropped turn was queued (a status line) is not said
          const joined = joinPieces(frag.text, t);
          try { await sendOwn(joined); }
          catch { merging = false; sendFailed(); quiet(() => d.keepWords && d.keepWords(joined, 'That did not go through. What you said is in the message box.')); }   // an editable draft, never resent
          return;
        }
        merging = false;
        const buf = mergeBuf; mergeBuf = null;
        if (buf) onReplyText(buf.full, buf.done, buf.turnId);   // the stop was refused: what turn A said meanwhile is heard now, and the fragment counts as answered
      }
      if (quiet(() => d.isTurnRunning())) {
        if (cutSkip) { cutSkip = false; spokenCount = completeCount(); }
        doneSeen = false; noteSpoken = false; readFull = false;   // what follows an interjection is a new reply: its done is processed afresh and it says its own note once
        awaitingReply = true; replyEnded = false; replyRecorded = false; turnAt = now(); stillSaid = false; quiet(() => ui.reply('start')); setState('thinking'); armStill(); armThinking();
        const res = await d.interject(t);
        // The turn had just ended ({ notRunning: true }: the page left the words unsent): they go as a new message, joined to an unfinished fragment that got no answer.
        if (res && res.notRunning === true) {
          const f2 = fragment(), words = f2 ? joinPieces(f2.text, t) : t;
          if (ended) { quiet(() => d.keepWords && d.keepWords(words)); return; }   // hung up meanwhile: never sent; the message box keeps them
          await sendOwn(words);
        }
      } else await sendOwn(t);
    } catch { merging = false; sendFailed(); }
  }
  // Sends text as a new turn of the person's own. The text is remembered as the last fragment (route may join the next piece to it).
  async function sendOwn(text) {
    beginOwnTurn(); merging = false; mergeBuf = null;
    // The fragment candidate exists BEFORE the send: a reply callback that runs before the send settles invalidates it (lastFragment = null), and it is only kept then.
    const cand = { text, at: now(), unfinished: voiceSoundsUnfinished(text), turnId: null, token: 'send-' + (++sendN), superseded: false };
    lastFragment = cand;
    try { await d.send(text, { token: cand.token }); }   // the page reports onOwnTurn(turnId, token) for the turn this very send started, and only for it
    catch (e) {
      if (lastFragment === cand) lastFragment = null;
      // The hub refused it as busy (a turn it started had just begun and the page had not seen it yet): his words are kept and sent
      // when that work is over, as if he had spoken during it; never dropped.
      if (ended) { quiet(() => d.keepWords && d.keepWords(text)); return; }   // hung up while it was being sent: never dropped, never resent; the message box keeps them
      if (e && e.refused === true) { awaitingReply = false; clearStill(); stopThinking(); quiet(() => ui.activity('')); quiet(() => ui.reply('drop')); bgKeepRefused(text); return; }
      throw e;
    }
    if (lastFragment === cand) cand.at = now();
  }
  // The page reports the id of an own turn it learned (the hub's turn_start of the person's own message). token: the one d.send was given, passed back ONLY for the turn
  // that exact send started; typed turns and the turns of other sends come without it. Only a turn with the fragment's own token binds to the fragment (so only that turn is
  // ever stopped for a merge); any own turn is the latest one (ownTurnId), so a fragment whose turn is no longer the latest is over.
  function onOwnTurn(turnId, token) {
    const id = turnId ? String(turnId) : null;
    if (!id) return;
    ownTurnId = id;
    const f = lastFragment;
    if (!f) return;
    if (token && f.token === token && !f.turnId && !f.superseded) f.turnId = id;
    else if (f.turnId) { if (f.turnId !== id) lastFragment = null; }
    else if (!token || f.token !== token) f.superseded = true;   // another turn began first: this fragment's own turn, when it comes, is not the latest
  }
  // Words the hub refused as busy: kept like words spoken during background work (the line, the state, the 30 s check), whatever the page
  // knows about the agent yet; the check or the idle hook sends them.
  function bgKeepRefused(t) {
    const first = !bgWords.length;
    if (first) bgRefusals = 1;   // this refusal counts toward BG_MAX_REFUSALS: three refusals in all
    bgWords.push(t);
    if (first) { if (bgMode() === 'say') enqueue(VOICE_BACKGROUND_LINE, 'status'); bgArm(); }
    settle();
  }
  function beginOwnTurn() {
    awaitingReply = true; replyEnded = false; replyRecorded = false; cutSkip = false; spokenCount = 0; noteSpoken = false; readFull = false; doneSeen = false; lastText = ''; toolBreakText = null; lastDone = false; turnAt = now(); stillSaid = false; stillUsed = [];
    quiet(() => ui.reply('start')); setState('thinking'); armStill(); armThinking();
  }
  function sendFailed() {
    awaitingReply = false; clearStill(); stopThinking(); quiet(() => ui.activity(''));
    if (!linkLost) { quiet(() => ui.toast('Could not send that.')); enqueue('That did not go through.', 'status'); }   // a lost connection is reported by the link watch, not as an error line
    settle();
  }
  // ── hub-started turns: the person's words wait for his own turn (VOICE_BACKGROUND_LINE); the cue when one needs him ──
  const bgMode = () => { const v = prefs().backgroundCue; return v === 'off' || v === 'show' ? v : 'say'; };   // 'While I finish something in the background' (default 'say')
  const bgBusy = () => !!(d.backgroundBusy && quiet(() => d.backgroundBusy()));
  function bgClearTimer() { if (bgTimer !== null) { quiet(() => d.clearTimer(bgTimer)); bgTimer = null; } }
  function bgDrop() { bgWords = []; bgClearTimer(); }
  // The line is repeated at most every 30 s, only while the background turn still runs.
  // The timer runs in every mode (it re-checks that the background turn still runs, so words are never stranded by a missed turn_end); it only SAYS the line in 'say'.
  function bgArm() {
    bgClearTimer();
    if (ended || !bgWords.length) return;
    bgTimer = d.setTimer(() => {
      bgTimer = null;
      if (ended || !bgWords.length) return;
      if (!bgBusy()) { backgroundDone(); return; }
      if (bgMode() === 'say') enqueue(VOICE_BACKGROUND_LINE, 'status');
      bgArm();
    }, VOICE_BACKGROUND_REPEAT_MS);
  }
  // A background line still queued (not yet spoken) is dropped when the work is over or the words are dropped.
  function bgUnsay() { for (let i = queue.length - 1; i >= 0; i--) if (queue[i].text === VOICE_BACKGROUND_LINE) queue.splice(i, 1); }
  function bgKeep(t) {
    const first = !bgWords.length;
    bgWords.push(t);
    if (!bgBusy()) { backgroundDone(); return; }   // it ended while the words were being heard
    if (first) { if (bgMode() === 'say') enqueue(VOICE_BACKGROUND_LINE, 'status'); bgArm(); }
    settle();
  }
  // The page: no hub-started turn runs any more (its turn_end, or the agent went idle). The kept words go out as his own message (voice: true).
  function backgroundDone() {
    if (ended) return Promise.resolve();
    bgClearTimer();
    if (!bgWords.length) { settle(); return Promise.resolve(); }
    bgUnsay();
    const kept = bgWords; bgWords = [];
    return (async () => { try { beginOwnTurn(); await d.send(kept.join(' ')); bgRefusals = 0; } catch (e) { bgBack(kept, e); } })();
  }
  // The hub did not take the kept words. Only a confirmed refusal (err.refused === true: an HTTP answer that is not accepted, such as 409 busy) puts them back at the front of
  // what is kept to wait for the next idle, nothing extra said; after the third refusal they go to the message box. An uncertain delivery (a network error, anything before an
  // answer) may have reached the hub: they are never sent again, they go to the message box. Hung up meanwhile: they go to the message box.
  const BG_MAX_REFUSALS = 3;
  function bgBack(kept, err) {
    awaitingReply = false; clearStill(); stopThinking(); quiet(() => ui.activity(''));
    const words = kept.join(' ');
    if (ended) { quiet(() => d.keepWords && d.keepWords(words)); return; }
    if (err && err.refused === true && ++bgRefusals < BG_MAX_REFUSALS) {
      bgWords = kept.concat(bgWords);
      bgArm(); settle();
      return;
    }
    const refused = !!(err && err.refused === true);
    bgRefusals = 0;
    quiet(() => d.keepWords && (refused ? d.keepWords(words) : d.keepWords(words, 'I couldn\'t confirm that went through. What you said is in the message box.')));
    enqueue(refused ? 'That did not go through. It\'s in the message box.' : 'That may not have gone through. It\'s in the message box.', 'status');
    settle();
  }
  // A hub-started turn that needs the person ended (the page: for_owner). The pref hubCue: 'off' nothing, 'chime' the soft chime, 'cue' the chime and one spoken line.
  // At most one per 30 s; never over the person speaking or a reply being read: it waits (settle) until that is over.
  function onHubOwner() {
    if (ended) return;
    const v = prefs().hubCue, mode = v === 'off' || v === 'chime' ? v : 'cue';
    if (mode === 'off') return;
    const t = now();
    if (cueAt !== null && t - cueAt < VOICE_HUB_CUE_GAP_MS) return;
    cueAt = t; cuePending = mode; cuePendingAt = t;
    tryCue();
  }
  function tryCue() {
    if (!cuePending || ended) return;
    if (now() - cuePendingAt > VOICE_HUB_CUE_EXPIRE_MS) { cuePending = ''; return; }   // too old to be of use: dropped
    if (personSpeaking || speaking || current || queue.length || awaitingReply || sttPending || pendingAsk) return;
    const mode = cuePending; cuePending = '';
    playChime();
    if (mode === 'cue') enqueue(VOICE_HUB_CUE_LINE, 'cue');
  }
  // The connection to the server was lost (on) or is back (!on). While lost no error is spoken or shown; what is heard is still transcribed and a
  // transcript that arrives is handled as usual (see linkGen above). When it is back after a real outage, "Reconnected." is spoken (kind 'mic':
  // a barge-in does not drop it), followed by "Say that again." when a piece's transcription failed during the outage (linkDropped).
  function setLinkLost(on) {
    if (ended) return;
    if (on) {
      if (!linkLost) { linkDropped = false; linkGen++; }   // a new outage begins
      linkLost = true; linkWasLost = true; return;
    }
    if (!linkLost) return;
    linkLost = false;
    primeDue = true;   // the output may have gone with the link: the next line primes it first
    // A line that started before this reconnect, still plays and was NEVER heard (speakConfirms: its onPlaying never came) is stuck on the lost link:
    // it is cut (not a barge-in: nothing is skipped, no after() runs) and put back at the front, behind 'Reconnected.'. A line that is playing
    // (heard) goes on: its audio is already here. Without speakConfirms nothing tells a stuck line from a playing one: it is never cut.
    const stuck = d.speakConfirms === true && speaking && current && current.backSeq === backSeq && !current.heard ? current : null;
    backSeq++;
    if (stuck) {
      if (stuck.echo) { stuck.echo.open = false; stuck.echo.at = now(); }
      const rest = queue;
      gen++; current = null; queue = [];
      speaking = false; audible = false; quiet(() => vad.setPlaybackActive(false));
      quiet(() => d.cancelSpeech());
      stuck.prefetched = false; stuck.echo = null;
      queue = [stuck].concat(rest);
    }
    if (linkWasLost) {
      linkWasLost = false;
      if (stuck) queue.unshift({ text: 'Reconnected.', kind: 'mic', note: false });
      else enqueue('Reconnected.', 'mic');
      if (linkDropped) enqueue('Say that again.', 'mic', undefined, undefined, true);
    }
    linkDropped = false;
    if (stuck && !speaking && !personSpeaking) runQueue();
  }

  // The microphone (from the VAD adapter): onMicInfo shows which one is open; onMicChange says a reopen after the microphone ended or
  // changed (Bluetooth connected or dropped, a car started) worked or failed. A lost microphone does not end the call: the heartbeat, held
  // items and the reading of replies go on, and a tap (retryMic) tries again. Nothing is retried on its own.
  let micOpened = false;
  function onMicInfo(info) {
    if (ended) return;
    const i = info && typeof info === 'object' ? info : {};
    log(micOpened ? 'mic.reopen' : 'mic.open', { echoCancellation: i.echoCancellation, noiseSuppression: i.noiseSuppression, autoGainControl: i.autoGainControl, sampleRate: i.sampleRate, channelCount: i.channelCount, fallback: i.fallback === true, bluetooth: i.bluetooth === true });
    micOpened = true;
    quiet(() => ui.mic(info));
  }
  function onMicChange(ev) {
    if (ended || !ev) return;
    micError = ev.ok === false ? (ev.error || null) : null;   // why the microphone is not there (micError()): the page's plain guidance on a retry that fails
    if (ev.ok === false) {
      if (micLost) return;   // already said: a burst of device events while it is lost is not announced again
      log('mic.lost', { reason: voiceMicReason(ev.reason) });
      micLost = true; quiet(() => ui.micLost(true));
      if (press && pressing) talk(false);   // Tap to talk: a press with no microphone hears nothing; it ends (what was heard is sent) and the button is let go
      enqueue(VOICE_MIC_LOST_LINE, 'mic');
      return;
    }
    if (micLost) {
      log('mic.back', { reason: voiceMicReason(ev.reason) });
      micLost = false; quiet(() => ui.micLost(false));
      queue = queue.filter(q => !(q.kind === 'mic' && q.text === VOICE_MIC_LOST_LINE));   // a lost line still waiting is no longer true
      enqueue('The microphone is back.', 'mic'); return;
    }
    if (ev.changed) { log('mic.changed', { reason: voiceMicReason(ev.reason) }); enqueue('I\'ve switched microphones.', 'mic'); }
  }
  // Tries to open the microphone again (the answer arrives through onMicChange); the promise says whether it worked.
  let micError = null;
  function retryMic() {
    if (ended || typeof vad.reopen !== 'function') return Promise.resolve(false);
    log('mic.retry', {});
    try { return Promise.resolve(vad.reopen()).then((r) => !!r, () => false); } catch { return Promise.resolve(false); }
  }

  // Mute: the agent hears nothing said after the tap. The microphone tracks are switched off (vad.setMuted: the speech detector, the recognizer and the
  // recorder get digital silence, also from a microphone opened again while muted) and new speech events are ignored here. Speech under way when Mute is
  // tapped ENDS at the tap and is sent, as if the person had paused (endAtMute): everything said before the tap reaches the agent, and is recorded when the
  // call is. A piece waiting for more ('Wait for me to go on') is sent at once; pieces being transcribed or in line go on as usual. The agent's reply is
  // read while muted. After unmute, only speech that begins after it counts. The agent's own speech, the thinking sound, the keep-alive and the music
  // focus are not touched. Every call starts unmuted; the end of the call clears it. -> muted.
  function setMuted(on) {
    const want = !!on;
    if (ended || want === muted) return muted;
    muted = want; log('mute', { on: want });
    quiet(() => { if (typeof vad.setMuted === 'function') vad.setMuted(want); });
    if (want) {
      sinceUnmute = false; disarmWatch(); muteSeq++;
      if (personSpeaking || segActive) {
        if (!muteEnding) endAtMute();
        else if (pieceId === muteCut) muteEnd = pieceId;   // a second tap on the piece being cut: that cut covers it
        else muteAgain = true;   // a newer piece (begun after a quick unmute): cut it when the running cut is done
      }
      const w = lastSeg;
      if (w && w.waiting && w.onJoin && !segActive) { const f = w.onJoin; w.onJoin = null; quiet(f); }   // waiting for more that will not come: sent now
    }
    return muted;
  }
  // The piece under way when Mute was tapped: the detector ends it now (vad.endPiece, as the frame watchdog does), so what was heard up to the tap is
  // transcribed and sent through the normal onSpeechEnd (muteEnd lets that one end through). A detector without endPiece ends it on the silence that
  // follows (within VOICE_MUTE_END_MS). When no end or misfire came, the piece is let go; a detector that could not listen again is opened again.
  async function endAtMute() {
    const id = pieceId;
    muteEnd = id; muteEnding = true; muteCut = id; muteAgain = false;
    let listening = true, asked = false;
    try {
      if (typeof vad.endPiece === 'function') { asked = true; try { listening = (await vad.endPiece()) !== false; } catch { listening = false; } }
      else await new Promise((r) => { d.setTimer(r, VOICE_MUTE_END_MS); });
    } finally { muteEnding = false; muteCut = -1; }
    if (muteEnd === id) muteEnd = -1;
    if (!ended && personSpeaking && pieceId === id) dropSpeech();
    if (asked && !listening && !ended) { try { await retryMic(); } catch { /* retryMic never throws */ } }
    if (muteAgain) { muteAgain = false; if (!ended && muted && (personSpeaking || segActive)) await endAtMute(); }
  }
  // Tap to talk (press mode only; false and nothing done in any other call). talk(true): the microphone opens and a piece begins at once (the adapter reports it
  // from setMuted(false); a detector that does not gets it from here), so a reply being read is cut as when the person speaks over it. talk(false): the
  // microphone closes, which ends the piece and sends it at once (Mute's endAtMute: no wait for more, no joining). Idempotent. -> the pressing state.
  function talk(on) {
    if (!press) return false;
    const want = !!on;
    if (ended || !started || state === 'starting' || want === pressing) return pressing;
    if (want && micLost) return pressing;   // no press while the microphone is lost: it would show Listening with nothing to hear
    pressing = want;
    if (want) {
      setMuted(false);
      if (!vad.manual) { if (!personSpeaking) { onSpeechBegin(); onSpeechStart(); } else showPress(); }   // only a detector that cannot report the start (a manual one reports it itself, up to a press tail later, and ui.press(true) follows that report)
    } else {
      pressShown = false; setMuted(true);
      quiet(() => { if (typeof ui.press === 'function') ui.press(false); });
    }
    return pressing;
  }
  // The Interrupt button while muted (the Talk floor asks this instead of taking the floor: nothing is listened for while muted): the reply being read
  // stops and the rest of this turn's reply is not read, as when the person cuts it by speaking. -> true when something was stopped.
  function interrupt() {
    if (ended || !muted || (!speaking && !queue.length)) return false;
    quiet(() => ui.reply('drop'));   // a reaction that has not played is dropped, as for a cut by speech
    const cutReply = cancelSpeaking(true);
    if (cutReply && awaitingReply && !cutSkip) cutSkip = true;
    settle();
    return true;
  }
  // The Stop button (all devices): the reply being read stops and the rest of this turn's reply is not read, the same as a spoken cut, muted or not.
  // -> true when something was stopped; false when nothing is playing or waiting.
  function stopReply() {
    if (ended || hiddenHold || (!speaking && !queue.length)) return false;
    quiet(() => ui.reply('drop'));
    const cutReply = cancelSpeaking(true);
    if (cutReply && awaitingReply && !cutSkip) cutSkip = true;
    settle();
    return true;
  }
  // The page was hidden (iPhone / iPad, any page that cannot stay hidden): the call is kept, not ended. The line that plays is stopped cleanly and put back at the front of
  // the queue (to be read again from its start when the call resumes, as a line stuck on a lost link is), the thinking sound stops, and nothing is read until pageBack.
  function pageHidden() {
    if (ended || hiddenHold) return false;
    hiddenHold = true; hiddenAt = now();
    stopThinking();
    flushPeak();
    if (speaking || current) {
      const cur = current, rest = queue;
      if (cur && cur.echo) { cur.echo.open = false; cur.echo.at = now(); }
      if (cur) lastPlayEndAt = now();
      gen++; current = null; queue = [];
      speaking = false; audible = false; quiet(() => vad.setPlaybackActive(false));
      quiet(() => d.cancelSpeech());
      if (cur) { cur.prefetched = false; cur.echo = null; cur.heard = false; }
      queue = (cur ? [cur] : []).concat(rest);
      setState(standby ? 'standby' : awaitingReply ? 'thinking' : 'listening');
    }
    return true;
  }
  // The page is visible again (secs hidden). The microphone track is checked (ended or muted for good: opened again by the same path as "Try the microphone again"); then
  // the output primes again, 'Back.' is said when it was hidden over 2 s, and what was cut is read on. -> Promise of true; false when the microphone could not be opened again.
  async function pageBack(secs) {
    if (ended) return false;
    if (!hiddenHold) return true;
    try { if (typeof vad.resumeContext === 'function') await vad.resumeContext(1000); } catch { /* the track check below finds a dead microphone */ }   // iOS may have suspended the detector's context while hidden
    if (ended) return false;
    let state = quiet(() => (typeof vad.trackState === 'function' ? vad.trackState() : 'live'));
    if (state === 'muted') {   // a muted source can come back by itself in a moment
      await new Promise((resolve) => { d.setTimer(resolve, 1000); });
      if (ended) return false;
      state = quiet(() => (typeof vad.trackState === 'function' ? vad.trackState() : 'live'));
    }
    if (state === 'ended' || state === 'none' || state === 'muted') {
      log('mic.recover', { was: state });
      const ok = await retryMic();
      if (ended) return false;
      if (!ok) return false;
    }
    hiddenHold = false;
    primeDue = true; backSeq++;
    if (Number(secs) > 2) queue.unshift({ text: 'Back.', kind: 'mic', note: false });
    log('resume', { queued: queue.length, back: Number(secs) > 2 });
    settle();
    return true;
  }
  function beat() {
    hbTimer = d.setTimer(() => {
      hbTimer = null;
      if (ended) return;
      Promise.resolve().then(() => server.heartbeat(callId)).then((r) => { if (!ended && r) hydrate(r.held); }).catch(() => {});
      beat();
    }, VOICE_CALL_HEARTBEAT_MS);
  }
  async function start() {
    if (started) return !ended;
    started = true; setState('starting');
    if (d.keepAlive) { keepAliveOn = true; quiet(() => d.keepAlive.start()); }   // inside the tap, before anything is awaited (the first line waits for deps.prime, not a fixed lead-in)
    const fail = async (msg, long) => { quiet(() => ui.toast(msg, long ? { long: true } : undefined)); teardown(); await Promise.resolve().then(() => (callId ? server.end(callId) : null)).catch(() => {}); return false; };   // no id: never end another call of this person
    // Standby is decided before the microphone opens, so nothing said while the call starts gets past it.
    const w0 = wake();
    wakeMode = !!(w0 && w0.local === true); standby = wakeMode;
    if (w0 && !wakeMode) quiet(() => ui.toast('The wake phrase is not in use on this call: speech recognition is not known to run on this computer.'));
    // The microphone starts first, still inside the tap that began the call (iOS needs that for audio); the server next.
    let vadErr = null;
    let vadStarting;
    try {
      vadStarting = Promise.resolve(vad.start({
        onSpeechBegin, onSpeechStart, onMisfire, onSpeechEnd,
        onFrame: (db, probs) => { lastFrameAt = now(); peakFrame(probs); quiet(() => ui.level(db, probs)); },   // the watchdog's sign of life (lastFrameAt)
        onMicInfo, onMicChange,
      })).catch((e) => { vadErr = e || new Error('no microphone'); });
    } catch (e) { vadErr = e || new Error('no microphone'); vadStarting = Promise.resolve(); }
    // The call's id comes with the answer; a hang-up while the server is still starting ends that call once the id is known.
    startP = (async () => server.start(mode))().then((r) => { if (r && r.callId) callId = r.callId; if (r && r.readDetails === false) readOffer = false; return r; });
    let startRes;
    try { startRes = await startP; } catch (e) { await vadStarting; quiet(() => vad.stop()); return fail('Could not start the call: ' + (e && e.message || e)); }
    await vadStarting;
    if (ended) { quiet(() => vad.stop()); return false; }   // hung up while starting: a microphone that came up late is let go
    if (vadErr) {
      quiet(() => { if (typeof voiceMicTroubleDetail === 'function') console.warn('[voice] the microphone did not start:', voiceMicTroubleDetail(vadErr)); });
      // the plain guidance only for an error of the capture itself (marked by voiceOpenMicStream); an AudioContext, the detector's scripts or the detector keep their words
      const capture = vadErr && vadErr.voiceMicCapture === true && typeof voiceMicTroubleText === 'function';
      return fail(capture ? voiceMicTroubleText(vadErr) : 'Could not start the microphone: ' + (vadErr.message || vadErr), true);   // plain guidance, as tap to talk (lib/ui-voice.js), shown long enough to read
    }
    if (press) { setMuted(true); quiet(() => { if (typeof ui.press === 'function') ui.press(false); }); }   // tap to talk: the microphone is off until the first press
    hydrate(startRes && startRes.held);
    beat();
    if (!wake()) { wakeMode = false; standby = false; }   // switched off while the call started (wakeChanged waits for the start)
    if (standby) enterStandby();   // (a phrase heard while the call started has already woken it)
    settle();
    return true;
  }
  // Everything the call holds is let go at once: timers, the thinking sound, the microphone and the speaking.
  function teardown() {
    ended = true; capWake = null;
    if (press && (pressing || pressShown)) { pressing = false; pressShown = false; quiet(() => { if (typeof ui.press === 'function') ui.press(false); }); }   // a Tap to talk call ends while pressing: the button and the display leave the listening look, once
    const kept = bgWords.join(' '); bgDrop(); cuePending = '';   // words kept for the background work are never sent: they are put in the chat's message box below
    for (const t of [hbTimer, pumpTimer, quietTimer, chimeTimer, pendingAnnounce && pendingAnnounce.timer]) if (t) quiet(() => d.clearTimer(t));
    hbTimer = pumpTimer = quietTimer = chimeTimer = null; pendingAnnounce = null; pendingAsk = null; announceQueue = []; clearBegin(); disarmWatch(); clearStill(); stopThinking();
    for (const s of [lastSeg, curCand]) if (s) { if (s.hold) s.hold.resolve(null); if (s.onJoin) { const f = s.onJoin; s.onJoin = null; quiet(f); } }   // a held or waiting transcript is let go with the call
    if (muted) { muted = false; quiet(() => { if (typeof vad.setMuted === 'function') vad.setMuted(false); }); }
    log('mic.close', {});
    quiet(() => vad.stop()); cancelSpeaking(); setState('ended');
    if (recorder) { recOn = false; quiet(() => recorder.stop()); }
    if (keepAliveOn) { keepAliveOn = false; quiet(() => d.keepAlive.stop()); }
    if (kept) quiet(() => { if (typeof d.keepWords === 'function') d.keepWords(kept); });   // the page puts them in the message box (and says so): a busy agent would refuse or interject them
  }
  // Immediate hang-up, for a page that is being hidden, frozen or closed (reason: 'hidden', 'pagehide', 'freeze', ...): everything is
  // released now and the server is told in the background; nothing is waited for and nothing is read out.
  function release(reason) {
    if (endPromise) return endPromise;
    teardown();
    const tell = () => { if (callId) quiet(() => Promise.resolve(server.end(callId)).catch(() => {})); };
    if (callId || !startP) tell(); else startP.then(tell, () => {});   // the id may still be on its way
    endPromise = Promise.resolve([]);
    return endPromise;
  }
  // Hangs up: stops listening and speaking, tells the server and shows what came in while we talked. After Hang up nothing is
  // spoken: the person asked for silence, and the labels of held jobs and tasks read badly aloud.
  function hangUp() {
    if (endPromise) return endPromise;
    teardown();
    const idKnown = callId || !startP ? Promise.resolve() : startP.catch(() => {});   // hanging up while the start is in flight waits for the id
    endPromise = idKnown.then(() => (callId ? server.end(callId) : { held: [] })).then(r => (r && Array.isArray(r.held) ? r.held : []), () => []).then((held) => {
      if (held.length) {
        const label = (h) => String(h.label || h.kind || 'something').replace(/[.!?\s]+$/, '');
        const n = held.length, ran = held.filter(h => h.state === 'done'), runs = held.filter(h => h.state !== 'done');
        let tail;
        if (!ran.length) tail = n === 1 ? 'It runs now.' : 'They run now.';
        else if (!runs.length) tail = n === 1 ? 'It already ran.' : 'They already ran.';
        else tail = 'Already ran: ' + ran.map(label).join(', ') + '. Running now: ' + runs.map(label).join(', ') + '.';
        const text = 'While we talked: ' + (n === 1 ? '1 thing came in' : n + ' things came in') + ': ' + held.map(label).join(', ') + '. ' + tail;
        quiet(() => ui.summary(text));   // shown only, never spoken
      }
      return held;
    });
    return endPromise;
  }
  // The page calls this when the wake setting or the recognizer check may have changed (also on routine refreshes: nothing that is
  // unchanged may move the call). Switched off: an ordinary call. Switched on (with a local recognizer): standby now if idle, else after
  // the quiet time. Anything else (a new phrase or quiet time, a check that failed) leaves the mode and the state as they are.
  function wakeChanged() {
    if (press || ended || !started || state === 'starting') return;   // (tap to talk: no wake phrase)
    const w = wake();
    if (!w) { wakeMode = false; if (standby) leaveStandby(); else settle(); return; }
    if (!wakeMode && w.local === true) { wakeMode = true; if (!standby && wakeIdle()) enterStandby(); }
    settle();
  }
  return {
    get pressing() { return pressing; },
    start, hangUp, release, wakeChanged, isStandby: () => standby, setMuted, isMuted: () => muted, talk, interrupt, stopReply, pageHidden, pageBack, setPrefs, retryMic, micError: () => micError, setLinkLost, onSpeechBegin, onSpeechStart, onMisfire, onSpeechEnd, onReplyText, onOwnTurn, onReadFull, resetReadFull, onActivity, onAsk, onAskDone, onHeld, onHeldDone, decide, setMode, onHubOwner, backgroundDone,
    get background() { return bgWords.length > 0; },
    get press() { return press; },
    get state() { return state; }, get callId() { return callId; }, get mode() { return mode; }, get held() { return heldList.map(h => Object.assign({}, h)); },
  };
}
// The link watch of a call: is the server reachable? o = { probe: (opts) => Promise<true|'down'|false|null> , setTimeout, clearTimeout, onLost(), onBack(),
// onGiveUp(), everyMs = 5000, lostEveryMs = 1000, giveUpMs = 10000, now = Date.now }.
// probe(opts) resolves true (reachable), 'down' (a HARD failure: the request failed with a network error, or a 5xx such as a proxy's 502 for a dead hub),
// false (it TIMED OUT with no transfer of ours in flight: slow or silent) or null/undefined (UNKNOWN: it timed out behind our own upload, so it proves
// nothing either way). opts is { confirm: true } for the probe that confirms a first false (the page then gives it a shorter limit), else {}.
// While the link is fine it probes every everyMs (the pages pass 2500). 'down' is a failed probe like false, it just arrives at once: its confirming probe (sent at
// once) settles a refused link within milliseconds, and a single blip (a network switch) is not an outage.
// ONE false does not mark the link lost: it makes the watch SUSPECT and it probes again AT ONCE (confirm probe, { confirm: true }); a SECOND consecutive
// false marks it LOST (onLost, once per outage). A successful probe or alive() clears the suspicion. So with no transfer of ours in flight a refused
// connection is found at the first probe (within everyMs, 2.5 s on the pages), and a silently dead link within everyMs + the probe limit + the confirm
// limit (2.5 + 4 + 2.5 = 9 s on the pages: no slower than one 4 s probe every 5 s).
// An unknown result changes nothing while the link was last known good recently: it never marks lost, never clears the suspicion (the failure count stays)
// and never counts as back; the next probe follows after lostEveryMs while suspect or lost, else everyMs. A probe that failed while a real response arrived
// (alive()) after it left counts as unknown. But a hung upload must not hide a real outage: lastGood = the time of start(), of every successful probe and of
// every alive(); an unknown result when clock() - lastGood > unknownGraceMs (default 12000) counts as a FAILED probe (false: the same two-in-a-row rule,
// the same confirm probe).
// report() (a hard network error on one of the call's own requests) and offline() mark it LOST at once. Lost, it probes every lostEveryMs. A probe that
// succeeds within giveUpMs of the loss -> onBack (once) and the normal rhythm; no success within giveUpMs -> onGiveUp (once), and nothing runs any more
// (the deadline runs from the moment of loss). alive(): a real response from the server just arrived on one of the call's own requests: not lost -> clears the
// suspicion and pushes the next routine probe to everyMs from now; lost (within giveUpMs) -> back at once (onBack, normal rhythm), even if the request was sent
// before the loss (a response arriving now proves the server answers now); after give-up or stop() -> nothing.
// One probe is in flight at a time; after stop() nothing fires, and a probe that resolves late is ignored.
// -> { start(), stop(), report(), offline(), online() (probe at once), alive(), progress() (a transfer of the call started: the grace counts from now), get lost() }
function voiceCreateLinkWatch(o) {
  const c = o || {};
  const setT = c.setTimeout, clrT = c.clearTimeout, clock = typeof c.now === 'function' ? c.now : Date.now;
  const every = Number.isFinite(Number(c.everyMs)) ? Number(c.everyMs) : 5000;
  const lostEvery = Number.isFinite(Number(c.lostEveryMs)) ? Number(c.lostEveryMs) : 1000;
  const giveUp = Number.isFinite(Number(c.giveUpMs)) ? Number(c.giveUpMs) : 10000;
  const grace = Number.isFinite(Number(c.unknownGraceMs)) ? Number(c.unknownGraceMs) : 12000;
  let lastGood = 0; // the last time the server was known to answer (start, a successful probe, alive()), moved later by progress() up to one grace past lastAnswer
  let lastAnswer = 0;   // the last real answer (start, a successful probe, alive()): progress() may never push lastGood more than one grace past it
  let running = false, lost = false, lostAt = 0, probing = false, gen = 0, timer = null, giveTimer = null;
  let outage = 0;   // each loss adds one: only a probe started after the loss can say the link is back
  let fails = 0;    // consecutive failed probes while the link is not lost (1 = suspect; 2 = lost)
  let confirmNext = false;   // the next probe is the confirming one after a first false: probe({ confirm: true })
  let aliveSeq = 0; // each alive() adds one: a probe that failed although a real response arrived after it left proves nothing
  const say = (f) => { try { if (typeof f === 'function') f(); } catch { /* a listener must not break the watch */ } };
  const clear = (t) => { if (t !== null) { try { clrT(t); } catch { /* gone */ } } return null; };
  function schedule(ms) {
    timer = clear(timer);
    if (running) timer = setT(() => { timer = null; probeNow(); }, ms);
  }
  function markLost() {
    if (!running || lost) return;
    lost = true; lostAt = clock(); outage++; fails = 0; confirmNext = false;
    giveTimer = clear(giveTimer);
    giveTimer = setT(() => {
      giveTimer = null;
      if (!running || !lost) return;
      running = false; gen++; probing = false;   // a probe still out is ignored
      timer = clear(timer);
      say(c.onGiveUp);
    }, giveUp);
    schedule(lostEvery);
    say(c.onLost);
  }
  function comeBack() {
    lost = false; fails = 0; confirmNext = false; giveTimer = clear(giveTimer);
    if (!probing) schedule(every);
    say(c.onBack);
  }
  function probeNow() {
    if (!running || probing) return;
    probing = true;
    timer = clear(timer);
    const my = gen, myOutage = outage, myAlive = aliveSeq, confirm = confirmNext;
    confirmNext = false;
    let p;
    try { p = Promise.resolve(confirm ? c.probe({ confirm: true }) : c.probe({})); } catch { p = Promise.resolve(false); }
    p.then((r) => (r === true ? true : r === 'down' ? 'down' : r === false ? false : null), () => false).then((ok) => {
      if (my !== gen || !running) return;
      probing = false;
      if ((ok === false || ok === 'down') && myAlive !== aliveSeq) ok = null;   // a real response came in while it was out: its failure is not trusted
      else if (ok === null && myAlive === aliveSeq && clock() - lastGood > grace) ok = false;   // unknown for too long: a hung upload must not hide an outage
      if (ok === 'down') ok = false;   // a hard failure (network error, 5xx) is a failed probe like a timeout; it just arrives at once, so its confirming probe
                                       // (sent at once) settles a refused link within milliseconds, and one blip (a network switch) does not drop the call
      if (ok === true) {
        lastGood = lastAnswer = clock();
        if (lost) {
          if (myOutage !== outage) { schedule(0); return; }   // it left before the loss: it proves nothing, so ask again at once (the deadline stands)
          if (clock() - lostAt > giveUp) return;   // too late: the give-up timer ends the call
          comeBack();
        } else { fails = 0; schedule(every); }
      } else if (ok === false) {
        if (lost) schedule(lostEvery);
        else if (++fails >= 2) markLost();
        else { confirmNext = true; schedule(0); }   // suspect: confirm at once (a shorter limit on the pages)
      } else schedule(lost || fails > 0 ? lostEvery : every);   // unknown: nothing changes
    });
  }
  return {
    start() { if (running) return; running = true; lost = false; fails = 0; confirmNext = false; probing = false; gen++; lastGood = lastAnswer = clock(); schedule(every); },
    stop() { running = false; gen++; probing = false; lost = false; fails = 0; confirmNext = false; timer = clear(timer); giveTimer = clear(giveTimer); },
    report() { markLost(); },
    offline() { markLost(); },
    online() { if (running) probeNow(); },
    alive() {
      if (!running) return;
      aliveSeq++; lastGood = lastAnswer = clock();
      if (lost) { if (clock() - lostAt <= giveUp) comeBack(); return; }
      fails = 0; confirmNext = false;
      if (!probing) schedule(every);
    },
    // progress(): one of the call's own transfers just started. While the link is not lost the unknown grace counts from now, so one long upload on a
    // slow link is not taken for an outage; a transfer that then hangs still runs out the grace from its start. Transfers that keep starting while nothing
    // answers move it at most one grace past the last real answer, so a dead link is still found. Lost: nothing (only an answer brings it back).
    progress() { if (running && !lost) lastGood = Math.max(lastGood, Math.min(clock(), lastAnswer + grace)); },
    get lost() { return lost; },
  };
}
// Two short soft tones on the call's own audio context: descending (660 then 440 Hz) = the connection was lost, rising (440 then 660 Hz) = it is back.
// Nothing happens without a context; it never throws.
function voiceLinkTone(ctx, up) {
  try {
    if (!ctx || typeof ctx.createOscillator !== 'function' || typeof ctx.createGain !== 'function') return false;
    if ((ctx.state !== 'running' && ctx.state !== 'closed') && typeof ctx.resume === 'function') { try { Promise.resolve(ctx.resume()).catch(() => {}); } catch { /* not resumable */ } }
    const t0 = (Number(ctx.currentTime) || 0) + 0.02, freqs = up ? [440, 660] : [660, 440], len = 0.16;
    freqs.forEach((hz, i) => {
      const osc = ctx.createOscillator(), g = ctx.createGain(), s = t0 + i * len;
      osc.type = 'sine'; osc.frequency.value = hz;
      g.gain.setValueAtTime(0, s); g.gain.linearRampToValueAtTime(0.12, s + 0.015); g.gain.linearRampToValueAtTime(0, s + len);
      osc.connect(g); g.connect(ctx.destination);
      osc.start(s); osc.stop(s + len + 0.02);
    });
    return true;
  } catch { return false; }
}
// Every microphone track the adapter makes is counted until it is stopped (voiceLiveTracks: a test hook, and a way to prove nothing is left holding the microphone).
const VOICE_LIVE_TRACKS = new Set();
function voiceTrackLive(stream) { try { for (const tr of stream.getTracks()) VOICE_LIVE_TRACKS.add(tr); } catch { /* not a stream */ } }
function voiceStopStream(stream) {
  try { for (const tr of stream.getTracks()) { try { tr.stop(); } catch { /* already stopped */ } VOICE_LIVE_TRACKS.delete(tr); } } catch { /* no stream */ }
}
function voiceLiveTracks() {
  let n = 0;
  for (const tr of Array.from(VOICE_LIVE_TRACKS)) { if (tr && tr.readyState === 'ended') VOICE_LIVE_TRACKS.delete(tr); else n++; }
  return n;
}
// The constraint ladder that opens the microphone (the VAD adapter and the Car or Bluetooth check use it): echo cancellation, noise suppression and
// auto gain first, exactly as ever. A refusal by the person or the browser (NotAllowedError, SecurityError, AbortError) ends it; any other failure
// (OverconstrainedError, NotReadableError, TypeError, NotSupportedError, NotFoundError: some Bluetooth and car inputs cannot do those) gets ONE more
// try with plain { audio: true }; when that fails too, that try's own error is thrown. -> Promise of { stream, fallback }.
// Every error out of the opener is marked as the capture call's own (voiceMicMark): the pages give the microphone guidance only to those.
// o.unprocessed (a call whose voice is recorded, mic 'unprocessed'): the first try asks for echo cancellation, noise suppression and auto gain OFF; the ladder is the same after that.
// o.deviceId (a string): the choice of microphone. On Android Chrome the microphone opened with processing is also the call's "communication device", and the
// sound output follows it. The ladder with a deviceId: (1) processing plus deviceId { exact }; (2) a refusal throws at once; (3) any other failure tries { deviceId: { exact } }
// alone (the browser's default processing: fallback true, deviceFallback false); (4) when that fails too (a refusal throws) the ladder above starts again WITHOUT deviceId and the
// result has deviceFallback: true; (5) when all of it fails the FIRST error is thrown. With a deviceId the result always has deviceFallback.
async function voiceOpenMicStream(nav, o) {
  try { return await voiceOpenMicTry(nav, o); } catch (e) { throw voiceMicMark(e); }
}
// voiceMicMark(e): e, marked as an error of the microphone capture itself (e.voiceMicCapture); a frozen error is left as it is. -> e
function voiceMicMark(e) { try { if (e && typeof e === 'object') e.voiceMicCapture = true; } catch { /* frozen */ } return e; }
async function voiceOpenMicTry(nav, o) {
  const md = nav.mediaDevices, on = !(o && o.unprocessed);
  const dev = o && typeof o.deviceId === 'string' && o.deviceId ? o.deviceId : '';
  const audio = { echoCancellation: on, noiseSuppression: on, autoGainControl: on };
  if (dev) audio.deviceId = { exact: dev };
  const refusal = (e) => { const n = e && e.name; return n === 'NotAllowedError' || n === 'SecurityError' || n === 'AbortError'; };
  try {
    const r = { stream: await md.getUserMedia({ audio }), fallback: false };
    if (dev) r.deviceFallback = false;
    return r;
  } catch (first) {
    if (refusal(first)) throw first;
    if (dev) {
      // Step 3: the device alone uses the browser's default processing for an unprocessed call too, like the plain { audio: true } fallback.
      try { return { stream: await md.getUserMedia({ audio: { deviceId: { exact: dev } } }), fallback: true, deviceFallback: false }; } catch (e2) { if (refusal(e2)) throw e2; }
      try {
        const r = await voiceOpenMicStream(nav, { unprocessed: !on });
        r.deviceFallback = true;
        return r;
      } catch (e3) {
        // A device-lookup error means the chosen device is gone: report the first error. Any other (the default microphone is busy, say) is the news.
        const n3 = e3 && e3.name;
        if (refusal(e3) || !(n3 === 'OverconstrainedError' || n3 === 'NotFoundError')) throw e3;
        throw first;
      }
    }
    // The plain try's own error is what stands (a refusal, a busy or missing microphone): the first try may have failed only on its constraints.
    return { stream: await md.getUserMedia({ audio: true }), fallback: true };
  }
}
// Is a device label a Bluetooth / car / hands-free device? Chrome's Android labels: "Bluetooth headset", "Speakerphone", "Wired headset", "Headset earpiece", "USB audio".
// One rule for the library: it also covers every label voiceOutputKind (lib/ui-voice.js) calls 'bluetooth' (bluetooth, hands-free, hfp, airpods, car, car audio), so the two never disagree
// about a label; the words of a wired or phone-built-in device win.
function voiceIsBluetoothLabel(label) {
  if (typeof label !== 'string' || !label) return false;
  if (/wired|earpiece|speakerphone|usb/i.test(label)) return false;
  return /bluetooth|hands-?free|hands free|\bhfp\b|airpods|\bbuds\b|\bbt\b|le audio|car ?kit|\bcar\b|car audio/i.test(label);
}
// The audio devices as the page needs them, from an enumerateDevices() list. inUseId marks the input that is open. 'default' and 'communications' are kept with pseudo: true and are
// never the bluetoothInput. Never throws. -> { inputs: [{ id, label, groupId, bluetooth, inUse, pseudo? }], outputs: [{ id, label, groupId, bluetooth, pseudo? }], bluetoothInput }
function voiceAudioRoutes(list, inUseId) {
  const out = { inputs: [], outputs: [], bluetoothInput: null };
  try {
    for (const d of Array.from(list || [])) {
      if (!d || (d.kind !== 'audioinput' && d.kind !== 'audiooutput')) continue;
      const id = typeof d.deviceId === 'string' ? d.deviceId : '', label = typeof d.label === 'string' ? d.label : '';
      const e = { id, label, groupId: typeof d.groupId === 'string' ? d.groupId : '', bluetooth: voiceIsBluetoothLabel(label) };
      if (id === 'default' || id === 'communications') e.pseudo = true;
      if (d.kind === 'audioinput') {
        e.inUse = inUseId !== undefined && inUseId !== null && id === inUseId;
        out.inputs.push(e);
        if (!out.bluetoothInput && e.bluetooth && !e.pseudo && id) out.bluetoothInput = e;
      } else out.outputs.push(e);
    }
  } catch { return { inputs: [], outputs: [], bluetoothInput: null }; }
  return out;
}
// The recording of the 'Car or Bluetooth check'. The test chirp is played three times (opts.at, seconds after the start; default VOICE_CAR_AT) and the
// microphone is recorded until opts.seconds (default VOICE_CAR_END) on the audio clock. WHY ONE PROCESSOR AND A REFERENCE CHANNEL: the delay is the
// time between the chirp leaving and its echo arriving, and two clocks (a timestamp of the played sound, one of the microphone block) never agree:
// the first version dated blocks with AudioProcessingEvent.playbackTime (the OUTPUT buffer's time) and every delay came out about one buffer too
// long. So no timestamps are used: every chirp is played twice at the same scheduled time, once to the speakers (ctx.destination) and once into
// input 1 of a ChannelMerger whose input 0 is the microphone; the merger feeds ONE ScriptProcessor, so a block holds the microphone (channel 0)
// and an exact copy of the chirp (channel 1, silence elsewhere) at the same sample positions, and the delay is the distance between the chirp
// in channel 1 and its echo in channel 0 (voiceCarAnalyse). WHY 1.5 s SPACING AND A 1.2 s SEARCH: the three chirps are identical, so an echo found
// in the window of one chirp could be the echo of the next; the chirps are 1.5 s apart and the search stops at VOICE_CAR_MAX_DELAY_MS (1.2 s), so
// a window never reaches the next chirp's echo. The processor only runs while connected to the destination, hence the 0-gain node at the end.
// opts: { ctx (made and resumed by the page inside the tap; NOT closed here), nav, chirp (Float32Array at ctx.sampleRate), micLevel (the Mic level
// slider, applied to the microphone channel as in a call; default 50 = 0 dB), at, seconds, setTimer,
// clearTimer, now (ms clock), wallMs (default 12000: the audio clock must start within this, else the error code is 'audio_not_started') }.
// -> { done: Promise of { mic, ref, rate, fallback }, cancel() }; cancel() rejects with an Error whose code is 'cancelled'. However it ends
// (result, error, cancel, an exception while building) every source is stopped and disconnected, the processor's handler is removed, the
// microphone stream is stopped and the timer is cleared.
function voiceCarRecord(opts) {
  const o = opts || {}, ctx = o.ctx;
  const at = Array.isArray(o.at) ? o.at : VOICE_CAR_AT;
  const seconds = Number.isFinite(Number(o.seconds)) ? Number(o.seconds) : VOICE_CAR_END;
  const wallMs = Number.isFinite(Number(o.wallMs)) ? Number(o.wallMs) : 12000;
  const micChunks = [], refChunks = [], bufSources = [];
  let finished = false, stream = null, timer = null, micSource = null, micGain = null, merger = null, proc = null, gain = null, resolveF, rejectF;
  const done = new Promise((resolve, reject) => { resolveF = resolve; rejectF = reject; });
  const fail = (code, message) => { const e = new Error(message); e.code = code; return e; };
  const concat = (chunks) => {
    let n = 0; for (const c of chunks) n += c.length;
    const out = new Float32Array(n);
    let at0 = 0; for (const c of chunks) { out.set(c, at0); at0 += c.length; }
    return out;
  };
  function cleanup() {
    if (timer !== null) { try { o.clearTimer(timer); } catch { /* gone */ } timer = null; }
    if (proc) { try { proc.onaudioprocess = null; } catch { /* gone */ } }
    for (const s of bufSources) { try { s.stop(); } catch { /* not started */ } try { s.disconnect(); } catch { /* gone */ } }
    for (const n of [micSource, micGain, merger, proc, gain]) { if (n) { try { n.disconnect(); } catch { /* gone */ } } }
    if (stream) voiceStopStream(stream);
  }
  function finish(ok, value) {
    if (finished) return;
    finished = true;
    cleanup();
    if (ok) resolveF(value); else rejectF(value);
  }
  (async () => {
    let opened;
    try { opened = await voiceOpenMicStream(o.nav); } catch (e) { finish(false, e); return; }
    stream = opened.stream; voiceTrackLive(stream);
    if (finished) { voiceStopStream(stream); return; }   // cancelled while the microphone was opening: let go of it
    // iOS can suspend or interrupt the context when the microphone starts (or after the first permission prompt): resume it, waiting at most 3 s.
    if (ctx.state && ctx.state !== 'running' && typeof ctx.resume === 'function') {
      let wait = null;
      try { await Promise.race([Promise.resolve(ctx.resume()), new Promise((r) => { wait = o.setTimer(r, 3000); })]); } catch { /* the wall-clock limit below reports it */ }
      finally { if (wait !== null) { try { o.clearTimer(wait); } catch { /* gone */ } } }
      if (finished) return;
    }
    let t0, startMs;
    try {
      micSource = ctx.createMediaStreamSource(stream);
      merger = ctx.createChannelMerger(2);
      // The microphone goes through the person's Mic level, exactly as in a call (the VAD hears it after that gain); the reference does not.
      micGain = ctx.createGain(); micGain.gain.value = voiceGainFromSlider(o.micLevel);
      micSource.connect(micGain); micGain.connect(merger, 0, 0);
      proc = ctx.createScriptProcessor(4096, 2, 1);
      proc.onaudioprocess = (ev) => {
        if (finished) return;
        const ib = ev.inputBuffer, mic = ib.getChannelData(0);
        micChunks.push(new Float32Array(mic));
        refChunks.push(ib.numberOfChannels > 1 ? new Float32Array(ib.getChannelData(1)) : new Float32Array(mic.length));
      };
      merger.connect(proc);
      gain = ctx.createGain(); gain.gain.value = 0;
      proc.connect(gain); gain.connect(ctx.destination);
      t0 = ctx.currentTime;
      const buffer = ctx.createBuffer(1, o.chirp.length, ctx.sampleRate);
      buffer.getChannelData(0).set(o.chirp);
      for (const a of at) {
        const toSpeakers = ctx.createBufferSource(); bufSources.push(toSpeakers);
        toSpeakers.buffer = buffer; toSpeakers.connect(ctx.destination); toSpeakers.start(t0 + a);
        const toMerger = ctx.createBufferSource(); bufSources.push(toMerger);
        toMerger.buffer = buffer; toMerger.connect(merger, 0, 1); toMerger.start(t0 + a);
      }
      startMs = o.now();
    } catch (e) { finish(false, e); return; }
    const tick = () => {
      timer = null;
      if (finished) return;
      try {
        if (ctx.currentTime >= t0 + seconds) { finish(true, { mic: concat(micChunks), ref: concat(refChunks), rate: ctx.sampleRate, fallback: !!opened.fallback }); return; }
        if (o.now() - startMs > wallMs) { finish(false, fail('audio_not_started', 'the audio did not start')); return; }
        timer = o.setTimer(tick, 100);
      } catch (e) { finish(false, e); }
    };
    try { timer = o.setTimer(tick, 100); } catch (e) { finish(false, e); }
  })();
  return { done, cancel() { finish(false, fail('cancelled', 'cancelled')); } };
}
// The thinking sound: quiet random pop clusters made with Web Audio only (no files). The plan (how many pops, when, how high, the gaps) is
// DATA from lib/ui-voice-thinking.js (voiceThinkingCluster, seeded); this function only plays an event's pops: each pop is a sine with a
// few-ms attack and a 30-60 ms decay (a little glide), through a low-pass below 2 kHz, the whole cluster fades in and out. Peak = volume x
// 0.3170 (voiceThinkingPeak(volume) from lib/ui-voice-thinking.js when present; volume 0.5, the default, is -16 dBFS). start(), stop() (a 0.1 s fade), setVolume(0..1). pulse(event) schedules ONE cluster at
// ctx.currentTime + 0.02 and moves event.at to the moment that cluster is HEARD (the audio output clock mapped to performance.now():
// getOutputTimestamp when valid, else now + the scheduling lead + the output or base latency); it returns the same event, or false when
// the context is not running (nothing was claimed, event.at is untouched). An event without pops (or no event) plays a cluster of a fresh
// random seed. start() plays one now and another every 6.5 s (the old adapters without a clock of their own).
// opts: { ctx, volume, variant, seed (a fixed seed for the clusters it makes itself), out (an AudioNode, or (ctx) => AudioNode, that the master gain connects to
// instead of ctx.destination, e.g. the speech's loudness chain; ctx.destination when absent, it throws or it gives nothing usable), setInterval, clearInterval, perfNow } (the last four for tests).
function voiceCreateThinkingSound(opts) {
  const o = opts || {}, ctx = o.ctx;
  const perf = o.perfNow || (() => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : NaN));
  const setIv = o.setInterval || ((f, ms) => setInterval(f, ms)), clearIv = o.clearInterval || ((id) => clearInterval(id));
  const clamp = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.5; };
  let vol = clamp(o.volume === undefined ? 0.5 : o.volume), master = null, timer = null, running = false, active = [], own = 0;
  const peak = () => (typeof voiceThinkingPeak === 'function' ? voiceThinkingPeak(vol) : vol * 2 * Math.pow(10, -16 / 20));   // volume 0.5 = -16 dBFS
  // the master gain, connected to opts.out (a node, or (ctx) => node) when that is usable, else to ctx.destination
  const makeMaster = () => {
    const m = ctx.createGain(); m.gain.value = peak();
    let dest = null;
    try { const t = typeof o.out === 'function' ? o.out(ctx) : o.out; if (t && typeof t.connect === 'function') dest = t; } catch { /* the speakers */ }
    m.connect(dest || ctx.destination);
    return m;
  };
  // performance.now() time at which the sample scheduled for context time t0 comes out of the speakers; null when it cannot be told.
  function heardAt(ct, t0) {
    const now = Number(perf());
    if (!Number.isFinite(ct) || !Number.isFinite(now)) return null;
    const sane = (m) => Number.isFinite(m) && m >= 0 && m >= now - 5 && m <= now + 1500;   // never in the past, never far ahead
    try {
      const ts = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null;
      if (ts && Number.isFinite(ts.contextTime) && Number.isFinite(ts.performanceTime) && ts.contextTime >= 0 && ts.performanceTime > 0) {
        const m = ts.performanceTime + (t0 - ts.contextTime) * 1000;
        if (sane(m)) return m;
      }
    } catch { /* no output timestamp: the latency estimate below */ }
    const l = Number(ctx.outputLatency) > 0 ? Number(ctx.outputLatency) : (Number(ctx.baseLatency) > 0 ? Number(ctx.baseLatency) : 0);
    const m = now + (t0 - ct) * 1000 + l * 1000;
    return sane(m) ? m : null;
  }
  function pulse(ev) {
    if (!running || !master) return;
    const ct = ctx.currentTime, t0 = ct + 0.02;
    if (ev && typeof ev === 'object') { const m = heardAt(ct, t0); if (m !== null) ev.at = m; }
    // the plan: the event's own pops, else a cluster of a fresh random seed (nothing without lib/ui-voice-thinking.js)
    let plan = ev && typeof ev === 'object' && Array.isArray(ev.pops) && ev.pops.length ? ev : null;
    if (!plan && typeof voiceThinkingCluster === 'function') plan = voiceThinkingCluster({ seed: Number.isFinite(Number(o.seed)) ? Number(o.seed) : Math.floor(Math.random() * 4294967296), index: own++, variant: o.variant });
    if (!plan || !Array.isArray(plan.pops) || !plan.pops.length) return;
    const dur = Math.max(0.05, (Number(plan.durationMs) || 1500) / 1000);
    const fin = Math.min(dur, Math.max(0.004, (Number(plan.fadeInMs) || 0) / 1000)), fout = Math.min(dur - fin, Math.max(0.01, (Number(plan.fadeOutMs) || 0) / 1000));
    const env = ctx.createGain();   // the cluster's fade in and out
    env.gain.setValueAtTime(0, t0);
    env.gain.linearRampToValueAtTime(1, t0 + fin);
    env.gain.setValueAtTime(1, t0 + dur - fout);
    env.gain.linearRampToValueAtTime(0, t0 + dur);
    env.connect(master);
    let sink = env;
    if (typeof ctx.createBiquadFilter === 'function') {   // the low-pass: nothing above 2 kHz
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass'; lp.frequency.value = Math.min(1990, Number(plan.lowpassHz) || 1600); if (lp.Q) lp.Q.value = 0.5;
      lp.connect(env); sink = lp;
    }
    let left = plan.pops.length;
    const done = () => { if (--left === 0) { try { sink.disconnect(); } catch { /* gone */ } try { env.disconnect(); } catch { /* gone */ } } };
    for (const p of plan.pops) {
      const tp = t0 + Math.max(0, Number(p.tMs) || 0) / 1000, dec = Math.max(0.03, Math.min(0.06, (Number(p.decayMs) || 45) / 1000));
      const freq = Math.max(60, Math.min(1900, Number(p.freqHz) || 300)), level = Math.max(0, Math.min(1, Number(p.strength))), glide = Number(p.glide) > 0 ? Number(p.glide) : 1;
      const osc = ctx.createOscillator(), g = ctx.createGain();
      osc.type = 'sine'; osc.frequency.value = freq;
      if (glide !== 1 && osc.frequency.setValueAtTime) { osc.frequency.setValueAtTime(freq, tp); osc.frequency.linearRampToValueAtTime(Math.min(1900, freq * glide), tp + dec); }
      g.gain.setValueAtTime(0, tp);
      g.gain.linearRampToValueAtTime(Number.isFinite(level) ? level : 0.7, tp + 0.004);   // a few ms attack
      g.gain.linearRampToValueAtTime(0, tp + dec);                                          // the 30-60 ms decay ramp
      osc.connect(g); g.connect(sink);
      const item = { osc, env };
      active.push(item);
      osc.onended = () => { active = active.filter(x => x !== item); try { g.disconnect(); } catch { /* gone */ } done(); };
      osc.start(tp); osc.stop(tp + dec + 0.02);
    }
  }
  return {
    start() {
      if (running || !ctx) return;
      running = true;
      try { if ((ctx.state !== 'running' && ctx.state !== 'closed') && ctx.resume) { const r = ctx.resume(); if (r && r.catch) r.catch(() => {}); } } catch { /* the page resumes it */ }
      master = makeMaster();
      pulse();
      timer = setIv(pulse, 6500);
    },
    // ONE pulse at ctx.currentTime + 0.02 (the call's thinking clock decides when); no interval of its own. stop() ends it like start().
    // With an event: event.at becomes the moment the pulse is heard and the event is returned (the same object); a context that is
    // not running (suspended, closed) is asked to resume, plays nothing, claims nothing and false is returned.
    pulse(ev) {
      if (!ctx) return ev ? false : undefined;
      const wants = ev && typeof ev === 'object';
      if (wants && ctx.state !== undefined && ctx.state !== 'running') {
        try { if ((ctx.state !== 'running' && ctx.state !== 'closed') && ctx.resume) { const r = ctx.resume(); if (r && r.catch) r.catch(() => {}); } } catch { /* the page resumes it */ }
        return false;
      }
      if (!running) {
        running = true;
        try { if ((ctx.state !== 'running' && ctx.state !== 'closed') && ctx.resume) { const r = ctx.resume(); if (r && r.catch) r.catch(() => {}); } } catch { /* the page resumes it */ }
        master = makeMaster();
      }
      pulse(wants ? ev : undefined);
      return wants ? ev : undefined;
    },
    stop() {
      if (!running) return;
      running = false;
      if (timer !== null) { clearIv(timer); timer = null; }
      const m = master, t = ctx.currentTime; master = null;
      try { m.gain.cancelScheduledValues(t); m.gain.setValueAtTime(m.gain.value, t); m.gain.linearRampToValueAtTime(0, t + 0.1); } catch { /* ignore */ }
      for (const x of active) { try { x.osc.stop(t + 0.12); } catch { /* already stopped */ } }
      active = [];
      try { if (typeof setTimeout === 'function') setTimeout(() => { try { m.disconnect(); } catch { /* gone */ } }, 300); } catch { /* ignore */ }
    },
    setVolume(v) { vol = clamp(v); if (master) { try { master.gain.value = peak(); } catch { /* ignore */ } } },
    get playing() { return running; },
  };
}
// The keep-alive sound: a 2 s loop of white noise at levelDb (default -70 dB, amplitude 10^(levelDb/20), mono) through a GainNode to
// ctx.destination. It is inaudible noise, not digital silence: phones and Bluetooth links that put the audio route to sleep on silence keep
// it open, so the first syllable of a reply and the thinking sound are not clipped. start() makes the buffer once and a source node each
// time; stop() stops and disconnects it. A missing or failing context makes every call a no-op. opts: { ctx, levelDb, allow }.
// allow() (optional): whether it may sound right now (the pages: the "Keep Bluetooth awake" switch is on; on the phone page also the call's
// audio goes to Bluetooth or a car, since on the phone's own speaker the noise is only a hiss in the pauses). start() asks for it, stop() ends
// it, refresh() applies a change of allow() at once (the switch flipped, the microphone moved to or from Bluetooth), mid-call.
function voiceCreateKeepAlive(opts) {
  const o = opts || {};
  let ctx = o.ctx;
  const db = typeof o.levelDb === 'number' && Number.isFinite(o.levelDb) ? o.levelDb : VOICE_KEEPALIVE_DB;
  const allowed = () => { if (typeof o.allow !== 'function') return true; try { return o.allow() === true; } catch { return false; } };
  let buffer = null, src = null, gain = null, wanted = false;
  const drop = () => {
    const s = src, g = gain; src = gain = null;
    if (s) { try { s.stop(); } catch { /* not started */ } try { s.disconnect(); } catch { /* gone */ } }
    if (g) { try { g.disconnect(); } catch { /* gone */ } }
  };
  const play = () => {
    if (!ctx || src) return;
    try {
      if ((ctx.state !== 'running' && ctx.state !== 'closed') && ctx.resume) { const r = ctx.resume(); if (r && r.catch) r.catch(() => {}); }
      if (!buffer) {
        const rate = ctx.sampleRate, amp = Math.pow(10, db / 20);
        buffer = ctx.createBuffer(1, Math.max(1, Math.round(rate * 2)), rate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * amp;
      }
      gain = ctx.createGain(); gain.gain.value = 1;
      src = ctx.createBufferSource(); src.buffer = buffer; src.loop = true;
      src.connect(gain); gain.connect(ctx.destination);
      src.start();
    } catch { drop(); }
  };
  const apply = () => { if (wanted && allowed()) play(); else drop(); };
  return {
    start() { wanted = true; apply(); },
    stop() { wanted = false; drop(); },
    refresh() { apply(); },
    // moveTo(ctx): the call's sound moved to another audio context. From now on the hiss plays on it; one that was playing stops on the old context and starts on the
    // new one at once (same level, same allow rule). The 2 s noise buffer is made again at the new context's sample rate. running stays true across the move.
    moveTo(next) { const was = !!src; drop(); ctx = next; buffer = null; if (was) apply(); },
    get running() { return !!src; },
  };
}
// The microphone and the voice activity detector. opts: { baseUrl, micLevel, interruptSensitivity, endPause, echoHoldMs, win, nav, loadScript, setTimer, clearTimer }.
// MicVAD 0.0.31 only takes getStream (no stream option), so the stream it gets is built here: microphone (echo
// cancellation, noise suppression and auto gain on) -> GainNode (the Mic level) -> MediaStreamDestination; the VAD
// listens to that destination stream, so the gain acts on what it hears and on what is sent to transcription.
// The gain and the destination are made once; the microphone source in front of them can be swapped (attach), so when the microphone
// ends or changes (Bluetooth connected or dropped, a car started) it is opened again without restarting the speech detector.
// handlers.onMicInfo(info) after every open; handlers.onMicChange({ ok, reason, info, changed, error }) after every reopen.
function voiceCreateVad(opts) {
  const o = opts || {};
  const base = o.baseUrl || '/api/voice/web/';
  const pause = (v) => (VOICE_END_PAUSES.includes(Number(v)) ? Number(v) : 1200);   // how long a pause ends the person's turn (ms)
  const holdMs = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : VOICE_ECHO_HOLD_MS; };
  const st = { micLevel: o.micLevel, sens: o.interruptSensitivity, pause: pause(o.endPause), playing: false, vad: null, ctx: null, gain: null, raw: null, dest: null, gen: 0,
    hold: o.echoHoldMs === undefined ? VOICE_ECHO_HOLD_MS : holdMs(o.echoHoldMs), holdTimer: null, nav: null, handlers: {}, src: null, track: null, trackOff: null,
    mdOff: null, devTimer: null, reopening: null, settling: null, info: null, defSnap: null,
    choice: undefined,   // useMic(id): a device id, null (automatic) or undefined (never called: opts.micChoice decides)
    btTried: false, btId: '', fellBack: false,   // Bluetooth first: tried once since the last open / device change; the listed Bluetooth input; a chosen device could not be opened
    btAuto: '',   // the Bluetooth input an automatic Bluetooth try opened: later automatic opens use it while it is listed
    btTries: 0,   // Bluetooth tries made since start(): at most VOICE_BT_TRIES_MAX, then no more automatic ones in this call
    devPending: false,   // a devicechange arrived while the first route step was running: deviceChanged() runs once when it ends
    unprocessed: !!o.unprocessed,   // the call's own microphone is opened with echo cancellation, noise suppression and auto gain off (a recorded call, mic 'unprocessed': the fallback)
    recRaw: null, recSrc: null, recTrack: null, recOff: null, srcWatchers: [], openWaiters: [],   // the recording's own second microphone track (openRecordingTap) and who follows the tap
    manual: o.manual === true,   // tap to talk: the detector's speech events decide nothing; a piece is the frames heard between setMuted(false) and setMuted(true)
    open: null, ended: [],   // manual: each press is its own { frames (Float32Array, 16 kHz), len, endedAt, taken }; the press that is open now, and the ended ones that are still in their tail or not yet taken by endPiece
    muted: o.manual === true,   // setMuted: every microphone track of the call is switched off (a tap-to-talk call starts switched off)
    noEc: false,   // the detector's track does not report echo cancellation on: the strict talk-over thresholds apply while playing (see apply)
    paused: false };   // endPiece paused the detector and has not started it again (a failed start): reopen() starts it
  const win = () => o.win || window;
  const nowMs = typeof o.now === 'function' ? o.now : () => Date.now();
  const setT = o.setTimer || ((fn, ms) => { const w = win(); return (typeof w.setTimeout === 'function' ? w.setTimeout.bind(w) : setTimeout)(fn, ms); });
  const clearT = o.clearTimer || ((id) => { const w = win(); return (typeof w.clearTimeout === 'function' ? w.clearTimeout.bind(w) : clearTimeout)(id); });
  const clearHold = () => { if (st.holdTimer !== null) { try { clearT(st.holdTimer); } catch { /* gone */ } st.holdTimer = null; } };
  const loadScript = o.loadScript || ((src) => new Promise((resolve, reject) => {
    const el = win().document.createElement('script');
    el.src = src; el.onload = () => resolve(); el.onerror = () => reject(new Error('could not load ' + src));
    win().document.head.appendChild(el);
  }));
  // The positive speech threshold in force now (the same inputs apply() uses): the controller's listen.peak diagnostics compare frames with it.
  const curPositive = () => {
    const strict = (o.strictTalkOver || st.noEc) && st.playing;
    const sens = strict ? Math.min(Number.isFinite(Number(st.sens)) ? Number(st.sens) : 50, VOICE_STRICT_TALKOVER_SENS) : st.sens;
    return voiceVadThresholds(sens, st.playing).positiveSpeechThreshold;
  };
  const apply = () => {
    // strictTalkOver (iPhone, iPad: the speaker is loud and close to the microphone): while a reply plays the sensitivity is capped, so only clear speech cuts it,
    // with the normal frames for it. The same cap holds on any device whose detector track does not report echo cancellation on (st.noEc, set at
    // every open), and there a real start also needs at least VOICE_NOEC_MIN_FRAMES of speech (the raw echo reaches the detector).
    const strict = (o.strictTalkOver || st.noEc) && st.playing;
    const sens = strict ? Math.min(Number.isFinite(Number(st.sens)) ? Number(st.sens) : 50, VOICE_STRICT_TALKOVER_SENS) : st.sens;
    const t = voiceVadThresholds(sens, st.playing);
    const frames = st.noEc && st.playing ? Math.max(t.minSpeechFrames, VOICE_NOEC_MIN_FRAMES) : t.minSpeechFrames;
    if (st.vad) st.vad.setOptions({ positiveSpeechThreshold: t.positiveSpeechThreshold, negativeSpeechThreshold: t.negativeSpeechThreshold, minSpeechMs: frames * 32 });
  };
  // The microphone helpers. A handler (onMicInfo, onMicChange) must never break the microphone.
  const callH = (name, arg) => { try { const f = st.handlers[name]; if (typeof f === 'function') f(arg); } catch { /* the handler's own problem */ } };
  const call = callH;
  const rawTrack = (raw) => { try { const l = raw && (raw.getAudioTracks ? raw.getAudioTracks() : (raw.getTracks ? raw.getTracks() : [])); return (l && l[0]) || null; } catch { return null; } };
  // { label, sampleRate, channelCount, echoCancellation, fallback } from the track (each may be missing; the rate then is the context's).
  function micInfo(raw, fallback, viaBt) {
    const tr = rawTrack(raw);
    let s = {};
    try { s = (tr && typeof tr.getSettings === 'function' && tr.getSettings()) || {}; } catch { s = {}; }
    const label = tr && typeof tr.label === 'string' ? tr.label : '', deviceId = typeof s.deviceId === 'string' ? s.deviceId : '';
    return { label, sampleRate: Number.isFinite(s.sampleRate) ? s.sampleRate : (st.ctx ? st.ctx.sampleRate : undefined),
      channelCount: s.channelCount, echoCancellation: s.echoCancellation, fallback: !!fallback, ...(s.noiseSuppression !== undefined ? { noiseSuppression: s.noiseSuppression } : {}), ...(s.autoGainControl !== undefined ? { autoGainControl: s.autoGainControl } : {}),
      deviceId, bluetooth: voiceIsBluetoothLabel(label) || viaBt === true || (!!deviceId && deviceId === st.btId) };
  }
  // The microphone the person chose (useMic, else opts.micChoice), or null for automatic.
  const chosenId = () => {
    if (st.choice !== undefined) return st.choice;
    try { const v = typeof o.micChoice === 'function' ? o.micChoice() : null; return typeof v === 'string' && v ? v : null; } catch { return null; }
  };
  // Bluetooth first only where Android's call routing applies: opts.bluetoothFirst === true, or the list looks like Chrome's Android list (an audio input
  // labelled exactly "Speakerphone" or "Headset earpiece": Chrome on an Android tablet may send a desktop user agent). Never on iOS. At most 3 tries per start().
  const btMayTry = (list) => {
    if (st.btTries >= 3) return false;
    if (typeof voiceIsIOSNav === 'function' && voiceIsIOSNav(st.nav)) return false;
    if (o.bluetoothFirst === true) return true;
    try { return Array.from(list || []).some(x => x && x.kind === 'audioinput' && (x.label === 'Speakerphone' || x.label === 'Headset earpiece')); } catch { return false; }
  };
  // The constraint ladder: echo cancellation, noise suppression and auto gain first, exactly as ever. A refusal by the person or the browser
  // (NotAllowedError, SecurityError, AbortError) ends it; any other failure (OverconstrainedError, NotReadableError, TypeError, NotSupportedError,
  // NotFoundError: some Bluetooth and car inputs cannot do those) gets ONE more try with plain { audio: true }; when that fails too, the FIRST error is thrown.
  // dev: a device to open (the Bluetooth try); else the person's choice, if any (a choice that cannot be opened falls back to the ladder without it: deviceFallback).
  async function openMic(dev) {
    // Automatic after a Bluetooth try that worked: later opens (a device change, a lost microphone) stay on that Bluetooth input while it is listed, so the call
    // does not go back to the phone's default device and then over to Bluetooth again on every device change.
    const auto = !dev && !chosenId() ? st.btAuto : '';
    const id = dev || chosenId() || auto;
    const r = await voiceOpenMicStream(st.nav, id ? { unprocessed: st.unprocessed, deviceId: id } : { unprocessed: st.unprocessed });
    if (auto && r.deviceFallback === true) st.btAuto = '';   // that Bluetooth input is gone
    return { raw: r.stream, fallback: r.fallback, deviceFallback: auto ? false : r.deviceFallback === true };
  }
  // The recording follows the microphone: handlers registered with onSourceChange(fn) get the node to tap (recordingNode()) after every swap.
  const recordingNode = () => st.recSrc || st.src;
  function fireSource() { for (const f of st.srcWatchers.slice()) { try { f(recordingNode()); } catch { /* the watcher's own problem */ } } }
  function flushOpen(ok) { const w = st.openWaiters; st.openWaiters = []; for (const f of w) { try { f(ok); } catch { /* gone */ } } }
  function dropRecording() {
    if (st.recOff) { try { st.recOff(); } catch { /* gone */ } }
    const s = st.recSrc, r = st.recRaw;
    st.recOff = st.recTrack = st.recSrc = st.recRaw = null;
    if (s) { try { s.disconnect(); } catch { /* gone */ } }
    if (r) voiceStopStream(r);
  }
  // The recording's microphone (a recorded call). Not unprocessed: the call's own source is tapped ('processed'). Unprocessed: a SECOND stream is opened with
  // echo cancellation, noise suppression and auto gain off (the call track's device when known) and used only when its track says echo cancellation is off
  // ('second-track'); else it is let go and the recorder taps the call's own processed source ('processed'). The call's own microphone (the detector's) is
  // never opened without echo cancellation. On iOS (strictTalkOver, or voiceIsIOSNav) no second stream is opened at all: 'processed'.
  // -> Promise of { processing, node } (node: what the recorder taps).
  async function openRecordingTap(unprocessed) {
    if (!st.ctx || !st.src) return { processing: 'processed', node: null };
    if (!unprocessed) return { processing: 'processed', node: st.src };
    if (o.strictTalkOver || (typeof voiceIsIOSNav === 'function' && voiceIsIOSNav(st.nav))) return { processing: 'processed', node: st.src };
    const my = st.gen;
    let dev;
    try { dev = st.track && typeof st.track.getSettings === 'function' ? st.track.getSettings().deviceId : undefined; } catch { dev = undefined; }
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    if (dev) audio.deviceId = dev;
    let raw = null;
    try { raw = await st.nav.mediaDevices.getUserMedia({ audio }); } catch { raw = null; }
    if (raw) {
      voiceTrackLive(raw);
      if (st.gen !== my || !st.ctx) { voiceStopStream(raw); return { processing: 'processed', node: null }; }
      const tr = rawTrack(raw);
      let ec;
      try { ec = tr && typeof tr.getSettings === 'function' ? tr.getSettings().echoCancellation : undefined; } catch { ec = undefined; }
      if (ec === false) {
        let src;
        try { src = st.ctx.createMediaStreamSource(raw); } catch { src = null; }
        if (src) {
          dropRecording();
          st.recRaw = raw; st.recSrc = src; st.recTrack = tr;
          applyMute();
          if (tr && typeof tr.addEventListener === 'function') {
            // The second track ended: the recording goes back to the call's own (processed) source.
            const f = () => { if (st.recTrack !== tr) return; dropRecording(); fireSource(); };
            tr.addEventListener('ended', f);
            st.recOff = () => { if (typeof tr.removeEventListener === 'function') tr.removeEventListener('ended', f); };
          }
          return { processing: 'second-track', node: src };
        }
      }
      voiceStopStream(raw);   // processing is still on (or unusable): not used
    }
    if (st.gen !== my || !st.ctx) return { processing: 'processed', node: null };
    return { processing: 'processed', node: st.src };
  }
  // Mute: each track of the call's microphone and of the recording's own second microphone gets enabled = !muted (a switched-off track gives digital silence;
  // the microphone stays open, so unmute is instant). Run after every open, so a microphone opened while muted starts switched off.
  function applyMute() {
    for (const raw of [st.raw, st.recRaw]) {
      let list = [];
      try { list = raw ? (raw.getAudioTracks ? raw.getAudioTracks() : (raw.getTracks ? raw.getTracks() : [])) : []; } catch { list = []; }
      for (const tr of list || []) { try { tr.enabled = !st.muted; } catch { /* a track that will not take it */ } }
    }
  }
  function unwatchTrack() {
    if (st.trackOff) { try { st.trackOff(); } catch { /* gone */ } }
    st.trackOff = null; st.track = null;
  }
  // The new microphone goes in front of the SAME gain: the source is swapped, the destination stream (and so MicVAD) stays.
  // The new source is made and connected first: if that throws, nothing of the old one was touched (the caller lets go of the new stream).
  function attach(raw, fallback) {
    const prevRaw = st.raw, prevSrc = st.src;
    const src = st.ctx.createMediaStreamSource(raw);
    try { src.connect(st.gain); } catch (e) { try { src.disconnect(); } catch { /* never connected */ } throw e; }
    unwatchTrack();
    if (prevSrc) { try { prevSrc.disconnect(); } catch { /* gone */ } }
    if (prevRaw && prevRaw !== raw) voiceStopStream(prevRaw);   // stops and untracks it
    st.src = src; st.raw = raw;
    applyMute();
    const tr = rawTrack(raw);
    // The detector's track without echo cancellation (its settings do not say echoCancellation: true): the strict talk-over thresholds apply while a reply plays.
    let ec;
    try { ec = tr && typeof tr.getSettings === 'function' ? (tr.getSettings() || {}).echoCancellation : true; } catch { ec = true; }
    const noEc = ec !== true;
    if (noEc !== !!st.noEc) { st.noEc = noEc; apply(); }
    if (tr && typeof tr.addEventListener === 'function') {
      const f = () => { if (st.track === tr) reopen('ended').catch(() => {}); };   // ended: opened again at once
      tr.addEventListener('ended', f);
      st.track = tr;
      st.trackOff = () => { if (typeof tr.removeEventListener === 'function') tr.removeEventListener('ended', f); };
    }
    fireSource();
  }
  // The 'default' audio input as it was at the last open (its group and label change when the system switches, for example to a car).
  async function snapDefault() {
    const my = st.gen, md = st.nav && st.nav.mediaDevices;
    if (!md || typeof md.enumerateDevices !== 'function') return;
    try {
      const list = await md.enumerateDevices();
      if (st.gen !== my || !st.ctx) return;
      const def = Array.from(list || []).find(x => x && x.kind === 'audioinput' && x.deviceId === 'default');
      st.defSnap = def ? { groupId: def.groupId, label: def.label } : null;
    } catch { /* no list: the default entry is simply not compared */ }
  }
  // devicechange: waits 700 ms (a burst of events counts once), then opens the microphone again only when it matters for this call: the
  // current track ended, its device is no longer listed, or the 'default' input moved to another device or name.
  function deviceChanged() {
    if (!st.ctx) return;
    if (st.settling || st.reopening) { st.devPending = true; return; }   // the first route step or a reopen is still running: remembered, run once when it ends
    st.btTried = false;   // the device list changed: Bluetooth first may try once more
    if (st.devTimer !== null) { try { clearT(st.devTimer); } catch { /* gone */ } }
    st.devTimer = setT(() => { st.devTimer = null; checkDevices().catch(() => {}); }, 700);
  }
  async function checkDevices() {
    const my = st.gen;
    if (!st.ctx) return;
    if (st.settling) { st.devPending = true; return; }
    if (st.reopening) { st.devPending = true; return; }   // remembered: run once when that reopen ends
    let need = !!(st.track && st.track.readyState === 'ended');
    if (!need) {
      const md = st.nav.mediaDevices;
      if (typeof md.enumerateDevices !== 'function') return;
      let list;
      try { list = await md.enumerateDevices(); } catch { return; }
      if (st.gen !== my || !st.ctx) return;
      const inputs = Array.from(list || []).filter(x => x && x.kind === 'audioinput');
      let id;
      try { id = st.track && typeof st.track.getSettings === 'function' ? st.track.getSettings().deviceId : undefined; } catch { id = undefined; }
      if (id && !inputs.some(x => x.deviceId === id)) need = true;
      const def = inputs.find(x => x.deviceId === 'default');
      if (!need && def && st.defSnap && (def.groupId !== st.defSnap.groupId || def.label !== st.defSnap.label)) need = true;
      if (!need && !st.btTried && !chosenId()) {   // a Bluetooth input appeared and the open microphone is not on it: Bluetooth first
        const bt = voiceAudioRoutes(list, id).bluetoothInput;
        if (bt && !onBluetooth(bt) && btMayTry(list)) { await reopen('bluetooth', false, bt.id); return; }
      }
    }
    if (need) await reopen('devicechange');
  }
  // Is the open microphone track on this Bluetooth input (its device id, or a Bluetooth label)?
  function onBluetooth(bt) {
    const tr = st.track || rawTrack(st.raw);
    let id, label = '';
    try { id = tr && typeof tr.getSettings === 'function' ? tr.getSettings().deviceId : undefined; } catch { id = undefined; }
    try { label = tr && typeof tr.label === 'string' ? tr.label : ''; } catch { label = ''; }
    return id === bt.id || st.btAuto === bt.id || voiceIsBluetoothLabel(label);
  }
  // ONE attempt (with the constraint ladder), never two at once: a reopen in flight absorbs further triggers (and answers them with its own
  // result). Success: the new source is attached, onMicInfo and onMicChange({ ok: true, info, reason, changed }) (changed: the label differs from
  // before). Failure: onMicChange({ ok: false, reason, error }); the speech detector keeps running on the silent destination and nothing is retried.
  // silent (the recording's own reopen): the result is not reported through onMicChange (nothing is said to the person).
  // The open: a promise of true / false. dev: a device to open (the Bluetooth try); quietFail: a failure is not reported through onMicChange (the Bluetooth try:
  // the microphone that was open stays open).
  async function openOnce(reason, silent, dev, quietFail) {
    const my = st.gen, prev = st.info ? st.info.label : '';
    const call = silent ? ((name, arg) => { if (name !== 'onMicChange') callH(name, arg); }) : callH;
    const quiet = quietFail === true || reason === 'bluetooth';   // a Bluetooth try never says anything: the microphone that was open stays open
    const fail = (error) => { if (!quiet && st.gen === my) call('onMicChange', { ok: false, reason, error }); };
    let res;
    if (reason === 'bluetooth') st.btTries++;   // a Bluetooth try is counted when its open really runs
    try { res = await openMic(dev); } catch (error) { fail(error); return false; }
    voiceTrackLive(res.raw);
    if (st.gen !== my || !st.ctx || !st.gain) { voiceStopStream(res.raw); return false; }   // stopped meanwhile: let go of it
    // iOS leaves the context 'interrupted' (or suspended) after a route change or a phone call: resume it, or the new source is silent.
    // A resume can stay pending on iOS while a phone call holds the audio: it is given 3 s; a context still not running is a lost microphone
    // (the new stream is let go, "Try the microphone again" tries later), never a recovery that hears nothing.
    if (st.ctx.state && st.ctx.state !== 'running' && typeof st.ctx.resume === 'function') {
      let wait = null;
      try { await Promise.race([Promise.resolve(st.ctx.resume()), new Promise((r) => { wait = setT(r, 3000); })]); } catch { /* checked below */ }
      finally { if (wait !== null) { try { clearT(wait); } catch { /* gone */ } } }
      if (st.gen !== my || !st.ctx || !st.gain) { voiceStopStream(res.raw); return false; }
      if (st.ctx.state && st.ctx.state !== 'running') { voiceStopStream(res.raw); fail(new Error('the audio is not running')); return false; }
    }
    try { attach(res.raw, res.fallback); } catch (error) {
      voiceStopStream(res.raw);   // the new stream is let go; the old source (if any) was not touched
      fail(error);
      return false;
    }
    // A detector that endPiece left paused (its start failed) listens again here; one that cannot is a lost microphone, never a silent "Listening".
    if (st.paused && st.vad) {
      try { await st.vad.start(); } catch (error) { if (st.gen === my) call('onMicChange', { ok: false, reason, error }); return false; }   // a lost microphone: reported even for 'bluetooth'
      if (st.gen !== my) return false;
      st.paused = false;
    }
    // A Bluetooth open counts as on that device only when it was not a fallback and the track reports that device (or none).
    let onDev = !!dev && !res.deviceFallback;
    if (onDev) {
      let tid;
      try { const t = rawTrack(res.raw); tid = t && typeof t.getSettings === 'function' ? t.getSettings().deviceId : undefined; } catch { tid = undefined; }
      if (typeof tid === 'string' && tid && tid !== dev) onDev = false;
    }
    const info = micInfo(res.raw, res.fallback, onDev);
    st.info = info;
    if (reason !== 'bluetooth') st.fellBack = res.deviceFallback;
    else if (onDev) st.btAuto = dev;   // the Bluetooth try worked: automatic opens stay on it (see openMic)
    snapDefault();
    call('onMicInfo', info);
    if (reason !== 'bluetooth') call('onMicChange', { ok: true, reason, info, changed: (info.label || '') !== (prev || '') });   // the pages learn of a Bluetooth move from onRoute
    return true;
  }
  // After every open: Bluetooth first (automatic only), then onRoute. A Bluetooth input is listed and the open microphone is not on it: opened once with its deviceId
  // ('bluetooth'; not again until the device list changes or a new open). skipBt: this open was the Bluetooth try. Never throws.
  async function routeStep(my, silent, skipBt) {
    try {
      const md = st.nav && st.nav.mediaDevices;
      let bt = null, listed = null;
      if (md && typeof md.enumerateDevices === 'function') {
        let list = null;
        try { list = await md.enumerateDevices(); } catch { list = null; }
        if (st.gen !== my || !st.ctx) return;
        listed = list;
        if (list) {
          const tr = st.track || rawTrack(st.raw);
          let id;
          try { id = tr && typeof tr.getSettings === 'function' ? tr.getSettings().deviceId : undefined; } catch { id = undefined; }
          bt = voiceAudioRoutes(list, id).bluetoothInput;
          st.btId = bt ? bt.id : '';
          if (!bt || bt.id !== st.btAuto) st.btAuto = '';   // the remembered Bluetooth input is no longer listed (or another one is): automatic is the default again
        }
      }
      if (bt && !skipBt && !st.btTried && !chosenId() && !onBluetooth(bt) && btMayTry(listed)) {
        st.btTried = true;
        await openOnce('bluetooth', silent, bt.id, true);
        if (st.gen !== my || !st.ctx) return;
      }
      const info = st.info;
      if (info) {
        if (!info.bluetooth && st.btId && info.deviceId === st.btId) info.bluetooth = true;
        callH('onRoute', { label: info.label, deviceId: info.deviceId, bluetooth: !!info.bluetooth, bluetoothListed: !!st.btId, chosen: chosenId(), fellBack: !!st.fellBack });
      }
    } catch { /* the route report is a courtesy: the microphone is open */ }
  }
  // ONE attempt (with the constraint ladder), never two at once: a reopen in flight absorbs further triggers (and answers them with its own
  // result). Success: the new source is attached, onMicInfo and onMicChange({ ok: true, info, reason, changed }) (changed: the label differs from
  // before), then Bluetooth first and onRoute. Failure: onMicChange({ ok: false, reason, error }); the speech detector keeps running on the silent destination and nothing is retried.
  // silent (the recording's own reopen): the result is not reported through onMicChange (nothing is said to the person). dev: open this device (reason 'bluetooth').
  function reopen(reason, silent, dev) {
    if (st.settling) return st.settling.then(() => reopen(reason, silent, dev));   // the first open's route step is still running: this one follows it
    if (st.reopening) return st.reopening;
    if (!st.ctx || !st.gain || !st.nav) return Promise.resolve(false);
    const my = st.gen;
    st.btTried = reason === 'bluetooth';   // a new open of any other kind lets Bluetooth first try once again
    st.reopening = (async () => {
      const ok = await openOnce(reason, silent, dev, false);
      if (ok) await routeStep(my, silent, reason === 'bluetooth');
      return ok;
    })().finally(() => { st.reopening = null; if (st.devPending && st.ctx && !st.settling) { st.devPending = false; deviceChanged(); } });
    return st.reopening;
  }
  // The first open's route step (Bluetooth first, onRoute). A reopen asked meanwhile waits for it (see reopen).
  function settle(my) {
    if (st.settling || !st.ctx || !st.gain) return;
    const p = routeStep(my, false, false).finally(() => { if (st.settling === p) { st.settling = null; if (st.devPending && st.ctx) { st.devPending = false; deviceChanged(); } } });
    st.settling = p;
  }
  async function start(h) {
    const w = win(), handlers = h || {}, my = ++st.gen;
    st.btTries = 0; st.devPending = false;
    const stale = () => st.gen !== my;   // stop() was called while this start was still in flight: whatever it makes is let go
    st.handlers = handlers;
    // release() clears st.handlers: vad.destroy() pauses the detector, which (submitUserSpeechOnPause) may emit a last SpeechEnd; after a stop it reaches nobody.
    const live = () => st.handlers === handlers;
    // Every failure from here on (script load, resume, MicVAD) lets go of the VAD, the stream and the audio context.
    try {
      // The audio context is made and resumed first, still inside the tap that started the call: iOS keeps a context
      // suspended when it is made after an await. Speech detection needs at least 16 kHz: a context that came up lower (some
      // Bluetooth hands-free profiles run at 8 kHz) is closed and a 48 kHz one made instead (a plain one when that is refused).
      const Ctx = w.AudioContext || w.webkitAudioContext;
      st.ctx = new Ctx();
      if (typeof st.ctx.sampleRate === 'number' && st.ctx.sampleRate < 16000) {
        try { const c = st.ctx.close(); if (c && c.catch) c.catch(() => {}); } catch { /* already closed */ }
        try { st.ctx = new Ctx({ sampleRate: 48000 }); } catch { st.ctx = new Ctx(); }
      }
      const resumed = st.ctx.resume();
      resumed.catch(() => {});   // a failed resume is reported by the await below, not as an unhandled rejection
      if (!w.vad || !w.vad.MicVAD) { await loadScript(base + 'ort.wasm.min.js'); await loadScript(base + 'bundle.min.js'); }
      await resumed;
      if (stale()) throw new Error('stopped');
      const nav = o.nav || w.navigator;
      st.nav = nav;
      const t = voiceVadThresholds(st.sens, false);
      st.vad = await w.vad.MicVAD.new({
        model: 'v5', audioContext: st.ctx, baseAssetPath: base, onnxWASMBasePath: base,
        ortConfig: (c) => { c.env.wasm.numThreads = 1; },
        getStream: async () => {
          const opened = await openMic();
          voiceTrackLive(opened.raw);
          if (stale()) { voiceStopStream(opened.raw); throw new Error('stopped'); }
          const dest = st.ctx.createMediaStreamDestination();   // the destination and the gain are made once; a reopen only swaps the source (attach)
          st.dest = dest.stream; voiceTrackLive(st.dest);
          st.gain = st.ctx.createGain(); st.gain.gain.value = voiceGainFromSlider(st.micLevel);
          try { attach(opened.raw, opened.fallback); } catch (e) { voiceStopStream(opened.raw); throw e; }   // never leave the new stream live
          st.gain.connect(dest);
          st.info = micInfo(opened.raw, opened.fallback);
          st.fellBack = opened.deviceFallback; st.btTried = false;
          if (!st.mdOff && nav.mediaDevices && typeof nav.mediaDevices.addEventListener === 'function') {
            const md = nav.mediaDevices, onChange = () => deviceChanged();
            md.addEventListener('devicechange', onChange);
            st.mdOff = () => { try { md.removeEventListener('devicechange', onChange); } catch { /* gone */ } };
          }
          snapDefault();
          call('onMicInfo', st.info);
          flushOpen(true);
          return dest.stream;
        },
        pauseStream: async () => {}, resumeStream: async (s) => s,
        positiveSpeechThreshold: t.positiveSpeechThreshold, negativeSpeechThreshold: t.negativeSpeechThreshold,
        redemptionMs: st.pause, preSpeechPadMs: 256, minSpeechMs: t.minSpeechFrames * 32,
        // vad-web 0.0.31: onSpeechStart fires on the first speech-like frame, onSpeechRealStart once minSpeechMs is reached.
        // A candidate start marks the person as speaking (nothing new starts over them); playback is cut on the real start
        // only; a candidate that never gets there ends in onVADMisfire.
        // submitUserSpeechOnPause: pausing the detector (endPiece) ends the piece in progress and delivers its audio through onSpeechEnd (or onVADMisfire when too short).
        submitUserSpeechOnPause: true,
        onSpeechStart: () => { if (!st.manual && live() && handlers.onSpeechBegin) handlers.onSpeechBegin(); },   // (manual: the speech events decide nothing)
        // Real speech passed the raised thresholds: an echo hold-over still running (after a reply or a thinking pulse) ends at once, so
        // it never stays raised over the person's own words.
        onSpeechRealStart: () => {
          if (st.holdTimer !== null) { clearHold(); st.playing = false; apply(); }
          if (!st.manual && live() && handlers.onSpeechStart) handlers.onSpeechStart();
        },
        onSpeechEnd: (audio) => (!st.manual && live() && handlers.onSpeechEnd ? handlers.onSpeechEnd(audio) : undefined),
        onVADMisfire: () => { if (!st.manual && live() && handlers.onMisfire) handlers.onMisfire(); },
        onFrameProcessed: (probs, frame) => {
          if (!live()) return;   // a late callback from a detector that has been replaced or released stores nothing and reports nothing
          if (st.manual && frame && frame.length) {   // a frame belongs to the press that is open and admitted, else to the admitted one still in its tail (its copy: the detector may reuse its frame)
            const p = st.open && st.open.admitted ? st.open : tailOwner();
            if (p) { p.frames.push(Float32Array.from(frame)); p.len += frame.length; }
          }
          if (handlers.onFrame) handlers.onFrame(voiceLevelDb(frame), probs);
        },
      });
      if (stale()) throw new Error('stopped');
      await st.vad.start();
      settle(my);   // Bluetooth first and onRoute for this first open (not awaited: the call does not wait for the device list)
    } catch (e) { flushOpen(false); if (!stale()) await stop(); else await release(); throw e; }
  }
  // Lets go of everything this adapter holds: MicVAD, the raw microphone stream, the processed stream (the destination's
  // tracks) and the audio context, so other apps can use the microphone at once.
  async function release() {
    const { vad, raw, dest, ctx } = st;
    if (st.holdTimer !== null) st.playing = false;   // an echo hold-over that was still running ends with the adapter
    clearHold();
    if (st.devTimer !== null) { try { clearT(st.devTimer); } catch { /* gone */ } st.devTimer = null; }
    unwatchTrack();
    if (st.mdOff) { st.mdOff(); st.mdOff = null; }
    const src = st.src;
    flushOpen(false); dropRecording(); st.srcWatchers = [];
    st.vad = st.raw = st.dest = st.ctx = st.gain = st.src = st.defSnap = null;
    st.paused = false; st.settling = null; st.devPending = false;
    st.open = null; st.ended = [];
    st.handlers = {};   // nothing the detector emits while it is destroyed (a last SpeechEnd from its pause) reaches the call
    if (src) { try { src.disconnect(); } catch { /* gone */ } }
    voiceStopStream(raw); voiceStopStream(dest);   // first, so the microphone is free even when the rest is slow
    try { if (vad) await vad.destroy(); } catch { /* already gone */ }
    try { if (ctx) await ctx.close(); } catch { /* already closed */ }
  }
  async function stop() { st.gen++; await release(); }
  // Tap to talk (manual). This is a 200 ms admission delay (VOICE_PRESS_TAIL_MS), not an acknowledgment from the detector: a press that starts while the
  // previous press is still in its tail keeps the tracks muted until that tail ends, then is admitted (tracks on, onSpeechBegin, onSpeechStart). Speech in
  // that delay is not heard. A press released or a call stopped before then is never admitted (st.open !== p).
  function admitPress(p) {
    if (st.open !== p || p.admitted) return;
    p.admitted = true;
    st.muted = false; applyMute();
    const h = st.handlers;
    try { if (typeof h.onSpeechBegin === 'function') h.onSpeechBegin(); } catch { /* the call's own problem */ }
    try { if (typeof h.onSpeechStart === 'function') h.onSpeechStart(); } catch { /* the call's own problem */ }
  }
  // The admitted press that was released within VOICE_PRESS_TAIL_MS (its frames are still in the pipeline): it keeps the audio.
  function tailOwner() {
    const t = nowMs();
    for (let i = 0; i < st.ended.length; i++) { const p = st.ended[i]; if (p.admitted && t < p.endedAt + VOICE_PRESS_TAIL_MS) return p; }
    return undefined;
  }
  return {
    start, stop,
    // true: the detector reports the start of a press itself (the call does not fake it).
    get manual() { return st.manual; },
    // While a reply plays the barge-in thresholds are raised. Playback stopping does NOT lower them at once: a car cabin's echo of the reply
    // reaches the microphone 150-300 ms after playback stops (longer through Bluetooth), and would be heard as the person speaking. So they stay
    // raised for echoHoldMs (default VOICE_ECHO_HOLD_MS; 0 = off: lowered at once) and a new playback in between cancels the lowering.
    // now = true (the person's real speech cut the playback): lowered at once, so the hold-over never shortens their own turn.
    setPlaybackActive(on, now) {
      if (on) { clearHold(); st.playing = true; apply(); return; }
      if (now) { clearHold(); st.playing = false; apply(); return; }
      if (st.holdTimer !== null) return;   // already counting down
      if (!st.ctx) { st.playing = false; return; }   // released (a hang-up): no timer outlives the adapter
      if (st.hold > 0 && st.playing) {
        try { st.holdTimer = setT(() => { st.holdTimer = null; st.playing = false; apply(); }, st.hold); return; } catch { st.holdTimer = null; /* no timer: lowered at once */ }
      }
      st.playing = false; apply();
    },
    // 'Echo guard' (ms, 0 = off); lowering it to 0 ends a hold-over that is running.
    setEchoHold(ms) { st.hold = holdMs(ms); if (st.hold === 0 && st.holdTimer !== null) { clearHold(); st.playing = false; apply(); } },
    // Opens the microphone again (the same path as a lost or changed one, reason 'manual'): a promise of true / false.
    reopen() { return reopen('manual'); },
    // The positive speech threshold in force now (0..1), and the state of the open microphone track: 'live', 'muted' (the source is silent, may be for a moment), 'ended' or 'none'.
    threshold() { try { return curPositive(); } catch { return null; } },
    // Resumes the detector's own audio context when the system suspended it (a page that was hidden): waits at most ms; -> Promise of true when it runs.
    resumeContext(ms) {
      const c = st.ctx; if (!c || c.state === 'running') return Promise.resolve(!!c);
      if (c.state === 'closed' || typeof c.resume !== 'function') return Promise.resolve(false);
      let t = null;
      return Promise.race([Promise.resolve(c.resume()).then(() => true, () => false), new Promise((r) => { try { t = setT(() => r(false), Number(ms) > 0 ? Number(ms) : 1000); } catch { r(false); } })]).then((ok) => { if (t !== null) { try { (o.clearTimer || clearTimeout)(t); } catch { /* gone */ } } return ok && c.state === 'running'; });
    },
    trackState() { const tr = st.track; if (!tr) return 'none'; if (tr.readyState === 'ended') return 'ended'; return tr.muted === true ? 'muted' : 'live'; },
    // useMic(id): the person's choice of microphone for this call (a device id; null = automatic, Bluetooth first). It overrides opts.micChoice until the next useMic, and
    // opens the microphone again (reason 'choose', the same single flight as every reopen; one already in flight finishes first). -> Promise of true / false.
    useMic(id) {
      st.choice = typeof id === 'string' && id ? id : null;
      if (st.choice === null) st.btTried = false;
      const run = () => reopen('choose');
      return st.reopening ? st.reopening.then(run, run) : run();
    },
    // routes() -> Promise of voiceAudioRoutes(enumerateDevices(), the open microphone's device id); empty lists when the list cannot be had.
    async routes() {
      const md = st.nav && st.nav.mediaDevices;
      let list = [];
      try { if (md && typeof md.enumerateDevices === 'function') list = await md.enumerateDevices(); } catch { list = []; }
      const tr = st.track || rawTrack(st.raw);
      let id;
      try { id = tr && typeof tr.getSettings === 'function' ? tr.getSettings().deviceId : undefined; } catch { id = undefined; }
      return voiceAudioRoutes(list, id);
    },
    // Ends the piece of speech in progress (the frame watchdog: the audio stopped reaching the detector, or one piece got too long). MicVAD.pause() ends the
    // segment and delivers it through onSpeechEnd (VADMisfire when too short) because of submitUserSpeechOnPause; start() on the same instance reconnects the
    // stream and listens again. An iOS context left 'interrupted' is resumed first (1 s at most). -> Promise of true when the detector listens again.
    async endPiece() {
      if (st.manual) {   // tap to talk: the frames of the most recently ended press are the piece; the detector is neither paused nor restarted
        let p = null;   // the newest press nobody took (a plain loop: no Array.prototype.findLast, older Safari)
        for (let i = st.ended.length - 1; i >= 0; i--) { const e = st.ended[i]; if (!e.taken && !e.superseded) { p = e; break; } }
        if (!p) { try { if (typeof st.handlers.onMisfire === 'function') st.handlers.onMisfire(); } catch { /* the call's own problem */ } return true; }
        p.taken = true;
        const left = p.endedAt + VOICE_PRESS_TAIL_MS - nowMs();   // the press's tail (frames still in the pipeline) is waited out first (a press never admitted has no tail)
        if (p.admitted && left > 0) await new Promise((r) => { try { setT(r, left); } catch { r(); } });
        const i = st.ended.indexOf(p);   // stop() clears st.ended, also when a new call has started since
        if (i < 0) return true;
        st.ended.splice(i, 1);
        const h = st.handlers;
        if (p.len >= VOICE_PRESS_MIN_MS * 16) {
          const audio = new Float32Array(p.len);
          let at = 0;
          for (const f of p.frames) { audio.set(f, at); at += f.length; }
          p.frames.length = 0;   // joined: the frame list is dropped at once (a long press is big)
          try { if (typeof h.onSpeechEnd === 'function') { const pr = h.onSpeechEnd(audio); if (pr && typeof pr.catch === 'function') pr.catch(() => {}); } } catch { /* the call's own problem */ }   // handed over, not awaited (as MicVAD delivers a piece)
        } else { p.frames.length = 0; try { if (typeof h.onMisfire === 'function') h.onMisfire(); } catch { /* the call's own problem */ } }
        return true;
      }
      if (!st.vad || !st.ctx) return false;
      const v = st.vad;
      try {
        st.paused = true;   // set first: a start() on a detector that is still listening does nothing, so reopen() may always try it
        await v.pause();
        if (v !== st.vad || !st.ctx) return false;   // stopped meanwhile
        const ctx = st.ctx;
        if (ctx.state && ctx.state !== 'running' && typeof ctx.resume === 'function') {
          let wait = null;
          try { await Promise.race([Promise.resolve(ctx.resume()), new Promise((r) => { wait = setT(r, 1000); })]); } catch { /* start() below tries anyway */ }
          finally { if (wait !== null) { try { clearT(wait); } catch { /* gone */ } } }
          if (v !== st.vad) return false;
        }
        await v.start();
        if (v === st.vad) st.paused = false;
        return true;
      } catch { return false; }
    },
    info() { return st.info; },
    // The recording's taps (a recorded call): tapNode() is the call's current microphone source (before the Mic level gain); recordingNode() is what the
    // recorder listens to (the second track's source when openRecordingTap made one, else tapNode()); onSourceChange(fn) calls fn(recordingNode()) after
    // every swap of the source (a reopen); whenOpen() -> Promise of true once the microphone is open (false: the start failed or the adapter was released);
    // audioContext() is the call's AudioContext; openRecordingTap(unprocessed) -> { processing, node } (see its doc above).
    tapNode() { return st.src; },
    recordingNode,
    onSourceChange(fn) { if (typeof fn === 'function') st.srcWatchers.push(fn); },
    whenOpen() { return st.info && st.src ? Promise.resolve(true) : new Promise((resolve) => { st.openWaiters.push(resolve); }); },
    audioContext() { return st.ctx; },
    openRecordingTap,
    setMicLevel(v) { st.micLevel = v; if (st.gain) st.gain.gain.value = voiceGainFromSlider(v); },
    // Mute (see applyMute): true switches every microphone track of the call off, false on again (whatever is open now, after any reopen).
    // Tap to talk (manual): unmuting starts a piece (the frames are kept from here; onSpeechBegin, then onSpeechStart), muting stops keeping frames (endPiece takes them).
    setMuted(on) {
      if (!st.manual) { st.muted = !!on; applyMute(); return; }
      if (on) {   // the press ends: an admitted one keeps taking frames for VOICE_PRESS_TAIL_MS (see onFrameProcessed) and waits for endPiece
        const p = st.open; st.open = null;
        st.muted = true; applyMute();
        if (!p) return;
        if (p.timer !== null) { try { clearT(p.timer); } catch { /* gone */ } p.timer = null; }   // released before its admission: it is never admitted
        p.endedAt = nowMs();
        // The audio owner is kept through its tail even when a short, queued press has already ended; only the newest untaken press may be submitted.
        st.ended = st.ended.filter((e) => e.taken || (e.admitted && nowMs() < e.endedAt + VOICE_PRESS_TAIL_MS));
        for (const e of st.ended) if (!e.taken) e.superseded = true;
        st.ended.push(p);
        return;
      }
      if (st.open) return;   // already on: a press is under way
      const p = { frames: [], len: 0, endedAt: null, taken: false, admitted: false, superseded: false, timer: null };
      st.open = p;
      const a = tailOwner();
      if (!a) { admitPress(p); return; }
      // Inside the previous press's tail: the tracks stay muted until it ends (admitPress does nothing when the press was released or the call stopped meanwhile).
      try { p.timer = setT(() => { p.timer = null; admitPress(p); }, Math.max(0, a.endedAt + VOICE_PRESS_TAIL_MS - nowMs())); } catch { admitPress(p); }
    },
    isMuted() { return st.muted; },
    setInterruptSensitivity(v) { st.sens = v; apply(); },
    // 'Pause before I'm done': only the END of a turn waits this long; the start of speech (barge-in) is not delayed.
    setEndPause(ms) { st.pause = pause(ms); if (st.vad) st.vad.setOptions({ redemptionMs: st.pause }); },
  };
}
// The recorder of a recorded call (only made when the agent keeps recordings). It taps an audio node (the microphone source) on the call's own
// AudioContext and keeps the last prerollMs of audio in a ring buffer; begin() opens a segment with that preroll in front, end() closes it, encodes
// 16-bit PCM mono WAV at ctx.sampleRate (never resampled) and uploads it. opts: { ctx, source, upload(segment) -> Promise<{ seq }>, now, setTimer, clearTimer,
// prerollMs = 600, maxMs = 3 min, onTrouble(reason) }. A segment is { wav: Uint8Array, startedAt, endedAt (ms), sampleRate }.
// The tap is an AudioWorkletNode (a processor from a Blob URL) when ctx.audioWorklet exists, else a ScriptProcessorNode (4096); either way it goes to a
// zero-gain node to ctx.destination, so it runs and makes no sound.
// begin() is ignored while a segment is open or while paused. drop() discards the open segment. end() -> { seq: Promise<number|null> } or null; seq is
// null when the upload finally failed. A segment longer than maxMs is cut at maxMs and the rest goes on as a new one (the handle is the last piece's).
// pause(true): the open segment is SENT first (what was already said is kept), then nothing is captured; it returns flushed() (a promise that resolves when
// every upload queued or in flight before the pause has finished, resolved or given up); pause(false) resumes. flushed() is that promise at any time.
// cut() sends the open segment and goes on with a new one (a page being hidden or closed: the piece is on its way and stored). ready: a promise of true (the tap
// is made) or false (it could not be). setSource(node) moves the tap; stop() sends the open segment (the words being said at hang-up; not while paused) and
// disconnects (uploads in flight go on while the page is open; the hub takes a call's last pieces for 60 minutes after it ends).
// Uploads (opts.agent, callId, speaker 'person' name the piece in the store): each piece is written to IndexedDB (database 'hub-rec-pending', store 'pieces',
// opts.store overrides; none or a failing one: memory only, the call is never held) BEFORE its first try and deleted when the hub answers 2xx or finally refuses.
// At most 2 uploads at once; a failed one is tried again after waits of 1, 2, 4, 8, 15, 30, 60 s, then every 60 s, until 55 minutes after the piece's end;
// a 4xx other than 408 and 429 is final (the upload function gives 409, paused or no call, as a result, which is final too). onTrouble('upload_failed') is
// called ONCE, when the first piece has been failing for more than 60 s (it still retries) or when one is given up. The transcript of a piece that is resent
// after a reload (voiceRecResendPending) is lost: the audio is what matters.
const VOICE_REC_WORKLET = 'class VoiceRecTap extends AudioWorkletProcessor { constructor() { super(); this.b = new Float32Array(1024); this.n = 0; } process(inputs) { const c = inputs[0] && inputs[0][0]; if (!c) return true; for (let k = 0; k < c.length; k++) { this.b[this.n++] = c[k]; if (this.n === 1024) { const o = this.b; this.port.postMessage(o, [o.buffer]); this.b = new Float32Array(1024); this.n = 0; } } return true; } } registerProcessor("voice-rec-tap", VoiceRecTap);';
function voiceWavFromFloat(samples, rate) {
  const n = samples.length, out = new Uint8Array(44 + n * 2), dv = new DataView(out.buffer);
  const tag = (at, s) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
  tag(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); tag(8, 'WAVE'); tag(12, 'fmt '); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); tag(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const v = Math.max(-1, Math.min(1, Number(samples[i]) || 0)); dv.setInt16(44 + i * 2, Math.round(v * 32767), true); }
  return out;
}
// The pieces the hub has not acknowledged yet, kept in IndexedDB so a flaky network, a closed tab or a reload does not lose them (the hub takes a call's pieces for
// 60 minutes after it ends, so a piece is kept for 55). voiceRecStore(idb) -> { put(record), del(id), all() } (each a Promise that never rejects: put / del give
// true or false, all gives an array), or null when there is no IndexedDB. A record is { id, agent, callId, speaker, startedAt, endedAt (ms), wav (ArrayBuffer),
// createdAt (ms) }. The database opens at once and put() starts its transaction synchronously once it is open, so a page that is closing still gets its piece written.
const VOICE_REC_KEEP_MS = 55 * 60 * 1000;
const VOICE_REC_UNREADABLE = { unreadable: true };
function voiceRecStore(idb) {
  if (!idb || typeof idb.open !== 'function') return null;
  let db = null, opening = null;
  const open = () => opening || (opening = new Promise((resolve) => {
    try {
      const req = idb.open('hub-rec-pending', 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore('pieces', { keyPath: 'id' }); } catch { /* it exists */ } };
      req.onsuccess = () => { db = req.result; resolve(db); };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  }));
  const run = (mode, fn, bad) => new Promise((resolve) => {
    const go = (d) => {
      if (!d) { resolve(bad); return; }
      try {
        const tx = d.transaction('pieces', mode), r = fn(tx.objectStore('pieces'));
        tx.oncomplete = () => resolve(mode === 'readonly' ? r.result : true);
        tx.onerror = () => resolve(bad); tx.onabort = () => resolve(bad);
      } catch { resolve(bad); }
    };
    if (db) go(db); else open().then(go, () => resolve(bad));
  });
  open();
  return { put: (rec) => run('readwrite', (st) => st.put(rec), false), del: (id) => run('readwrite', (st) => st.delete(id), false),
    all: () => run('readonly', (st) => st.getAll(), []).then((v) => (Array.isArray(v) ? v : [])),
    // get: the record, or null when it is not there; it REJECTS when it could not be read (a missing record means "sent by another tab", an unreadable one is a failed try)
    get: (id) => run('readonly', (st) => st.get(id), VOICE_REC_UNREADABLE).then((v) => { if (v === VOICE_REC_UNREADABLE) throw new Error('the stored piece could not be read'); return v || null; }) };
}
const voiceRecShared = { store: undefined, resending: false };   // store: made on first use (undefined = not tried yet, null = this browser has none)
function voiceRecStoreOf(idb) {
  if (idb !== undefined) return voiceRecStore(idb);
  if (voiceRecShared.store === undefined) voiceRecShared.store = voiceRecStore(typeof indexedDB !== 'undefined' ? indexedDB : null);
  return voiceRecShared.store;
}
// piece: the piece's id (letters, digits, _ and -, 8 to 64 characters): the hub answers the same piece sent again with the first answer.
function voiceRecSegmentUrl(agent, callId, speaker, startedAt, endedAt, piece) {
  const iso = (ms) => new Date(ms).toISOString();
  return '/api/recordings/segment?agent=' + encodeURIComponent(agent) + '&callId=' + encodeURIComponent(callId || '') + '&speaker=' + speaker
    + '&startedAt=' + encodeURIComponent(iso(startedAt)) + '&endedAt=' + encodeURIComponent(iso(endedAt)) + (piece ? '&piece=' + encodeURIComponent(piece) : '');
}
const voiceRecLive = new Set();   // ids of the pieces a live recorder is still sending: the resend leaves them alone
// Sends every stored piece that is less than 55 minutes old, one at a time, and deletes older ones (the hub no longer takes them). fetch(url, init) answers like
// fetch. A piece is deleted when the hub answers 2xx or refuses it for good (409, or a 4xx other than 408 / 429 / 401: a sign-in that ran out keeps the audio);
// a 5xx, 413, 401 and so on on one piece leaves that piece for the next pass and goes on to the next piece; only no network at all (fetch throws) stops the pass.
// Pieces belong to a person: only those stored with the signed-in user's id (opts.userId) are sent. Another person's pieces, and pieces with no userId, are left alone
// (not sent, not deleted) until they are 55 minutes old. With no userId known, nothing is sent. Every try carries the piece's id (&piece=): the hub answers a piece it
// has already taken with the first answer. Called at page start (after sign-in is known) and when a call starts.
// The transcript of a piece resent this way is lost (it needs the seq of the first upload); the audio is what matters.
// opts: { store, indexedDB, now, userId }. -> { sent, dropped, kept }
async function voiceRecResendPending(fetchFn, opts) {
  const x = opts || {}, out = { sent: 0, dropped: 0, kept: 0 };
  if (voiceRecShared.resending || typeof fetchFn !== 'function') return out;
  const userId = x.userId === undefined || x.userId === null ? '' : String(x.userId);
  if (!userId) return out;
  const store = x.store !== undefined ? x.store : voiceRecStoreOf(x.indexedDB);
  if (!store) return out;
  voiceRecShared.resending = true;
  try {
    const now = typeof x.now === 'function' ? x.now() : Date.now();
    const all = (await store.all()).filter(r => r && r.id && !voiceRecLive.has(r.id)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (let i = 0; i < all.length; i++) {
      const r = all[i];
      if (!(now - Number(r.createdAt) < VOICE_REC_KEEP_MS)) { await store.del(r.id); out.dropped++; continue; }
      if (!r.userId || String(r.userId) !== userId) continue;   // somebody else's piece, or nobody's: left alone
      let res;
      try { res = await fetchFn(voiceRecSegmentUrl(r.agent, r.callId, r.speaker || 'person', r.startedAt, r.endedAt, r.id), { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(r.wav) }); } catch { out.kept += all.length - i; break; }
      const s = Number(res && res.status);
      if (res && (res.ok || s === 409 || (s >= 400 && s < 500 && s !== 408 && s !== 429 && s !== 401 && s !== 413))) { await store.del(r.id); out.sent += res.ok ? 1 : 0; out.dropped += res.ok ? 0 : 1; } else out.kept++;
    }
  } catch { /* the next pass tries again */ } finally { voiceRecShared.resending = false; }
  return out;
}
function voiceCreateRecorder(opts) {
  const o = opts || {}, ctx = o.ctx;
  const clock = typeof o.now === 'function' ? o.now : () => Date.now();
  const setT = o.setTimer || ((fn, ms) => setTimeout(fn, ms)), clrT = o.clearTimer || ((id) => clearTimeout(id));
  const rate = ctx.sampleRate;
  const preMs = Number.isFinite(Number(o.prerollMs)) ? Number(o.prerollMs) : 600;
  // A long stretch of talk is cut into pieces of at most 3 minutes (about 35 MB of samples in memory at 48 kHz, a 17 MB upload), so a phone never holds more.
  const maxMs = Number.isFinite(Number(o.maxMs)) && Number(o.maxMs) > 0 ? Number(o.maxMs) : 3 * 60 * 1000;
  const preSamples = Math.round(rate * preMs / 1000), maxSamples = Math.round(rate * maxMs / 1000);
  let src = null, tap = null, zero = null, url = null, ring = [], ringN = 0, seg = null, paused = false, stopped = false, troubled = false;
  let inflight = 0; const waiting = [], jobs = new Set();
  const store = o.store !== undefined ? o.store : voiceRecStoreOf();
  const WAITS = [1000, 2000, 4000, 8000, 15000, 30000, 60000], GIVE_UP_MS = 55 * 60 * 1000, TROUBLE_MS = 60 * 1000;
  let counter = 0, lost = 0;
  const userId = o.userId === undefined || o.userId === null ? '' : String(o.userId);
  const quiet = (fn) => { try { return fn(); } catch { return undefined; } };
  const concat = (chunks, n) => { const out = new Float32Array(n); let at = 0; for (const c of chunks) { out.set(c, at); at += c.length; } return out; };
  // A 401 (the sign-in ran out) is retryable: the audio is kept and tried again on the normal schedule.
  const retryable = (e) => { const s = e && Number(e.status); return !(s >= 400 && s < 500 && s !== 408 && s !== 429 && s !== 401); };
  function trouble() { if (troubled) return; troubled = true; if (typeof o.onTrouble === 'function') quiet(() => o.onTrouble('upload_failed')); }
  const failing = () => { for (const j of jobs) if (j.failedAt !== undefined && !j.over) return true; return false; };
  // Every piece that failed has since been sent (none given up, none failing): the people are told it is fine again (onRecover); a later failure tells them again.
  // keep: the stored copy stays (the hub refused the piece because the call is not recording: voiceRecResendPending may still place it under the person's own id).
  function finish(job, seq, sent, keep) {
    job.over = true; job.keep = keep === true; jobs.delete(job); voiceRecLive.delete(job.id); if (store && !job.keep) Promise.resolve(quiet(() => store.del(job.id))).catch(() => {});
    if (!sent) lost++;
    if (sent && troubled && !lost && !failing()) { troubled = false; if (typeof o.onRecover === 'function') quiet(() => o.onRecover()); }
    job.resolve(seq);
  }
  // One try of a piece. A piece that fails is tried again later (its slot is free meanwhile) until the hub has it, refuses it for good, or time is up.
  // A piece whose copy is in the store (its put succeeded) has no WAV in memory: it is read back for each try; a read that fails counts as a failed try.
  async function attempt(job) {
    try {
      let seg = job.segment;
      if (!seg.wav) {
        // The read-back is raced against 2 s: a store that hangs counts as one failed try (the slot is freed, the piece is tried again later).
        let rec = null;
        if (store && typeof store.get === 'function') {
          let timer = null;
          const timeout = new Promise((_, no) => { timer = setT(() => no(new Error('the stored piece could not be read in time')), 2000); });
          try { rec = await Promise.race([Promise.resolve(store.get(job.id)), timeout]); } finally { if (timer !== null) quiet(() => clrT(timer)); }
        }
        // No record at all: another tab (its resend) sent the piece and deleted it. It was sent: no trouble, no failure.
        if (rec === null || rec === undefined) { finish(job, null, true); return; }
        if (!rec.wav) throw new Error('the stored piece could not be read');
        seg = { wav: new Uint8Array(rec.wav), startedAt: seg.startedAt, endedAt: seg.endedAt, sampleRate: seg.sampleRate, piece: seg.piece };
      }
      const r = await o.upload(seg);
      if (r && r.status === 409) {   // the hub's answer is no: not sent, and not retried live. Only piece_conflict (a different body under that id) leaves nothing to resend.
        finish(job, null, false, r.error !== 'piece_conflict'); return;
      }
      finish(job, r && Number.isInteger(r.seq) ? r.seq : null, true); return;
    } catch (e) {
      if (!retryable(e)) { trouble(); finish(job, null, false); return; }
      const now = clock(), first = job.failedAt === undefined;
      if (first) job.failedAt = now;
      else if (now - job.failedAt > TROUBLE_MS) trouble();
      if (now - job.segment.endedAt >= GIVE_UP_MS) { trouble(); finish(job, null); return; }
      const wait = WAITS[Math.min(job.fails++, WAITS.length - 1)];
      setT(() => { waiting.push(job); pump(); }, wait);
      if (first) setT(() => { if (!job.over) trouble(); }, TROUBLE_MS + 1);   // still failing after a minute: the people are told while it goes on trying
    }
  }
  function pump() {
    while (inflight < 2 && waiting.length) {
      const job = waiting.shift(); inflight++;
      attempt(job).then(() => { inflight--; pump(); });
    }
  }
  function send(samples, startedAt, endedAt) {
    const wav = voiceWavFromFloat(samples, rate);
    return new Promise((resolve) => {
      // The piece's id: base36 parts joined with '-', 8 to 64 characters of [A-Za-z0-9_-] (the hub's rule); it is sent as &piece= on every try, so a retry is never a second piece.
      const id = Date.now().toString(36) + '-' + (counter++).toString(36) + '-' + Math.random().toString(36).slice(2, 8).padEnd(4, '0');
      const segment = { wav, startedAt, endedAt, sampleRate: rate, piece: id };
      const job = { id, segment, resolve, fails: 0, over: false };
      jobs.add(job); voiceRecLive.add(job.id);
      job.done = new Promise((r) => { job.settle = r; });
      const was = job.resolve; job.resolve = (v) => { was(v); job.settle(); };
      const go = () => { waiting.push(job); pump(); };
      let saved = null;
      if (store) saved = quiet(() => store.put({ id: job.id, userId, agent: String(o.agent || ''), callId: String(o.callId || ''), speaker: o.speaker || 'person', startedAt, endedAt,
        wav: wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength), createdAt: clock() }));   // written BEFORE the first try
      if (saved && typeof saved.then === 'function') {
        // A store that hangs does not hold the call's uploads: after 2 s the piece goes to the network anyway (its copy stays in memory). Once the put has succeeded the
        // copy in memory is dropped (a long outage must not fill a phone) and each try reads it back from the store.
        let t = null, done = false;
        const next = (ok) => {
          if (done) { if (ok === true && job.over && !job.keep) quiet(() => store.del(job.id)); return; }   // a put that finished after the piece was already sent leaves nothing behind
          done = true; if (t !== null) quiet(() => clrT(t));
          if (ok === true && typeof store.get === 'function') segment.wav = null;
          go();
        };
        t = setT(() => next(false), 2000);
        saved.then(next, () => next(false));
      } else go();
    });
  }
  function flushed() { return Promise.all(Array.from(jobs).map(j => j.done)).then(() => undefined); }
  function onChunk(f32) {
    if (stopped || paused || !f32 || !f32.length) return;
    ring.push(f32); ringN += f32.length;
    while (ring.length > 1 && ringN - ring[0].length >= preSamples) ringN -= ring.shift().length;
    if (!seg) return;
    seg.chunks.push(f32); seg.samples += f32.length;
    while (seg && seg.samples > maxSamples) {   // cut at maxMs; the rest goes on as a new segment
      const all = concat(seg.chunks, seg.samples), cutAt = seg.startedAt + maxMs;
      send(all.subarray(0, maxSamples), seg.startedAt, cutAt);
      const rest = all.subarray(maxSamples);
      seg = { chunks: [rest], samples: rest.length, startedAt: cutAt };
    }
  }
  function connectSource(node) {
    if (src && tap) quiet(() => src.disconnect(tap));
    src = node || null;
    if (src && tap) quiet(() => src.connect(tap));
  }
  function makeTap() {
    zero = ctx.createGain(); zero.gain.value = 0; zero.connect(ctx.destination);
    const sp = () => {
      tap = ctx.createScriptProcessor(4096, 1, 1);
      tap.onaudioprocess = (e) => { const d = e && e.inputBuffer && e.inputBuffer.getChannelData(0); if (d) onChunk(new Float32Array(d)); };
      tap.connect(zero); connectSource(src);
    };
    const W = o.AudioWorkletNode || (typeof AudioWorkletNode !== 'undefined' ? AudioWorkletNode : null);
    const B = o.Blob || (typeof Blob !== 'undefined' ? Blob : null), U = o.URL || (typeof URL !== 'undefined' ? URL : null);
    if (ctx.audioWorklet && W && B && U) {
      url = U.createObjectURL(new B([VOICE_REC_WORKLET], { type: 'application/javascript' }));
      return Promise.resolve(ctx.audioWorklet.addModule(url)).then(() => {
        if (stopped) return;
        tap = new W(ctx, 'voice-rec-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
        tap.port.onmessage = (e) => onChunk(e.data);
        tap.connect(zero); connectSource(src);
      }).catch(() => { if (!stopped) sp(); });
    }
    sp();
    return Promise.resolve();
  }
  src = o.source || null;
  const ready = Promise.resolve().then(makeTap).then(() => !!tap || stopped, () => false);   // false: the tap could not be made, nothing will be recorded
  return {
    ready,
    flushed,
    // A page being hidden or closed: the open segment is sent now (written to IndexedDB first) and a new one goes on from here; not while paused.
    cut() {
      if (stopped || paused || !seg || seg.samples <= 0) return;
      const s = seg, at = clock();
      send(concat(s.chunks, s.samples), s.startedAt, at);
      seg = { chunks: [], samples: 0, startedAt: at };
    },
    begin() {
      if (stopped || paused || seg) return;
      const all = concat(ring, ringN), take = Math.min(all.length, preSamples);
      const pre = all.subarray(all.length - take);
      seg = { chunks: [pre], samples: pre.length, startedAt: clock() - Math.round(take * 1000 / rate) };
    },
    drop() { seg = null; },
    end() {
      if (!seg) return null;
      const s = seg; seg = null;
      if (s.samples <= 0) return null;
      return { seq: send(concat(s.chunks, s.samples), s.startedAt, clock()) };
    },
    // pause(true) first sends the open segment (as end() does), then stops capturing; it returns flushed(): every upload queued or in flight so far.
    pause(on) {
      if (!on) { paused = false; return Promise.resolve(); }
      if (!paused && !stopped && seg && seg.samples > 0) { const s = seg; send(concat(s.chunks, s.samples), s.startedAt, clock()); }
      paused = true; seg = null; ring = []; ringN = 0;
      return flushed();
    },
    setSource(node) { connectSource(node); },
    // Hang-up: what the person was saying at that moment is kept (sent like any other piece), then the tap is let go.
    stop() {
      if (stopped) return;
      if (seg && !paused && seg.samples > 0) { const s = seg; send(concat(s.chunks, s.samples), s.startedAt, clock()); }
      stopped = true; seg = null; ring = []; ringN = 0;
      if (src && tap) quiet(() => src.disconnect(tap));
      src = null;
      if (tap) { quiet(() => { tap.onaudioprocess = null; }); quiet(() => { if (tap.port) tap.port.onmessage = null; }); quiet(() => tap.disconnect()); }
      if (zero) quiet(() => zero.disconnect());
      if (url) { quiet(() => (o.URL || URL).revokeObjectURL(url)); url = null; }
    },
    get paused() { return paused; },
  };
}
// What the hub answers a call start with when the agent keeps recordings but its speech recognition is not on this computer (409 recording_needs_local_stt).
const VOICE_REC_NEEDS_LOCAL = 'This agent keeps recordings of its calls, and recordings are only made with speech recognition on this computer. An admin can switch this agent\'s speech recognition to this computer on its settings page.';
// The agent's recordings setting as the page needs it (GET /api/agents gives `recordings` on each agent): keep on or off, and the microphone mode.
function voiceRecSettings(agentRecord) {
  const r = agentRecord && typeof agentRecord === 'object' ? agentRecord.recordings : null;
  return { keep: !!(r && r.keep === true), mic: r && r.mic === 'unprocessed' ? 'unprocessed' : 'processed' };
}
// The page's side of a recorded call (made only when the agent's recordings.keep is true; the pages never call it otherwise). One per call.
// o: { agent, userId (the signed-in user's id: stored with every piece, so only that person's page resends it), vad (the adapter: whenOpen, openRecordingTap, audioContext, recordingNode, onSourceChange, info), fetch(url, init), nav, unprocessed (mic 'unprocessed'),
//      wired (deps.recorder was given to the controller: false makes a recording answer an error), speak(line) -> Promise (the consent line, in the agent's voice),
//      playback(on) (the page tells the speech detector a line is playing), badge(state) ('on' | 'trouble' | 'paused' | 'error' | 'stopped'), toast(msg), onNetFail(e),
//      now, setTimer, clearTimer, createRecorder (default voiceCreateRecorder), waitMs (how long the start waits for the microphone, default 15000) }
// -> { device() (Promise of the start body's device: userAgent, micLabel, sampleRate, processing), recorder (the controller's deps.recorder: begin, drop, end, stop),
//      recordTranscript(seq, text), recordReplyText(text), started(recording, callId) (the start answer's `recording`: the consent line, the recorder, the badge),
//      togglePause(wantPaused), replyAudio(arrayBuffer) (a spoken reply sentence's WAV: uploaded as speaker 'agent' only when the agent keeps replies), trouble(reason), stop(),
//      get state() }
function voiceCreateRecordingSession(o) {
  const q = o || {}, agent = String(q.agent || '');
  const clock = typeof q.now === 'function' ? q.now : () => Date.now();
  const quiet = (fn) => { try { return fn(); } catch { return undefined; } };
  let callId = null, sessionId = null, keepReplies = false, recorder = null, tap = null, active = false, paused = false, state = 'off', troubled = false, uploadTrouble = false, ended = false, consenting = false, replyCount = 0;
  const iso = (ms) => new Date(ms).toISOString();
  const show = (s) => { state = s; quiet(() => q.badge(s)); };
  async function postJson(path, body) {
    let r;
    try { r = await q.fetch(path, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); } catch (e) { quiet(() => q.onNetFail && q.onNetFail(e)); throw e; }
    let j = {}; try { j = await r.json(); } catch { /* no body */ }
    if (!r.ok) { const e = new Error(j.error || 'HTTP ' + r.status); e.status = r.status; throw e; }
    return j;
  }
  // One audio segment. 409 (paused, or the call is over) is not a failure: nothing is kept on purpose. A 4xx other than 408 / 429 carries .status (the recorder does not retry it).
  // piece: the piece's id (&piece=): the same on every try of the same piece, so the hub never takes it twice.
  async function sendAudio(speaker, body, startedAt, endedAt, piece) {
    const url = voiceRecSegmentUrl(agent, callId, speaker, startedAt, endedAt, piece);
    let r;
    try { r = await q.fetch(url, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'audio/wav' }, body }); } catch (e) { quiet(() => q.onNetFail && q.onNetFail(e)); throw e; }
    if (r.ok) { let j = {}; try { j = await r.json(); } catch { /* no body */ } return { seq: j.seq }; }
    // 409 is the hub's answer, not a failure of the network: { seq: null, status: 409, error } where error is its code ('not_recording' when it gave none, or 'piece_conflict').
    // The recorder ends the piece's live tries on it but keeps the stored copy unless the code is piece_conflict.
    if (r.status === 409) { let j = {}; try { j = await r.json(); } catch { /* no body */ } return { seq: null, status: 409, error: j && typeof j.error === 'string' && j.error ? j.error : 'not_recording' }; }
    let j = {}; try { j = await r.json(); } catch { /* no body */ }
    const e = new Error('HTTP ' + r.status); e.status = r.status; if (j && typeof j.error === 'string') e.code = j.error; throw e;
  }
  // An upload that has been failing for a minute does NOT stop the recording: 'trouble' ("Recording (some speech not sent yet)", red dot, Pause stays) while it
  // keeps trying. 'stopped' is only for a recording that really cannot go on (the recorder could not be made, or its tap failed: start_failed).
  function trouble(reason) {
    if (reason === 'upload_failed') { uploadTrouble = true; if (state === 'on') show('trouble'); }   // the badge follows every failure (it went back to normal when the pieces were sent) ...
    if (troubled) return;   // ... but the hub is told only once
    troubled = true;
    if (reason !== 'upload_failed' && (state === 'on' || state === 'trouble' || state === 'paused')) show('stopped');   // "Recording stopped" for the rest of the call; the call carries on
    if (callId) postJson('/api/recordings/trouble', { agent, callId, reason }).catch(() => {});
  }
  // Every piece that failed has been sent since: the badge goes back to 'on' (or 'paused'). The hub was told once already and is not told again.
  function recovered() { uploadTrouble = false; if (state === 'trouble') show(live()); }
  const proxy = {
    begin() { if (active && recorder) recorder.begin(); },
    drop() { if (recorder) recorder.drop(); },
    end() { return active && recorder ? recorder.end() : null; },
    stop() { ended = true; active = false; if (recorder) quiet(() => recorder.stop()); },
  };
  const live = () => (paused ? 'paused' : uploadTrouble ? 'trouble' : 'on');   // what the badge says while the recording goes on
  return {
    recorder: proxy,
    get state() { return state; },
    // Waits (up to waitMs) for the call's microphone, then makes the recording's tap. Never throws: a missing field is simply not sent.
    async device() {
      const nav = q.nav || (typeof navigator !== 'undefined' ? navigator : {});
      const dev = { userAgent: String(nav.userAgent || '') };
      let open = false;
      try {
        let wait = null;
        open = await Promise.race([Promise.resolve(q.vad.whenOpen()), new Promise((resolve) => { wait = (q.setTimer || setTimeout)(() => resolve(false), Number.isFinite(Number(q.waitMs)) ? Number(q.waitMs) : 15000); })]);
        if (wait !== null) quiet(() => (q.clearTimer || clearTimeout)(wait));
      } catch { open = false; }
      if (open !== true) return dev;
      try { tap = await q.vad.openRecordingTap(q.unprocessed === true); if (tap && tap.processing) dev.processing = tap.processing; } catch { tap = null; }
      const info = quiet(() => q.vad.info()), ctx = quiet(() => q.vad.audioContext());
      if (info && typeof info.label === 'string') dev.micLabel = info.label;
      if (ctx && Number.isInteger(ctx.sampleRate)) dev.sampleRate = ctx.sampleRate;
      return dev;
    },
    // The start answer's `recording`: { sessionId, consentLine, keepReplies, mic } or { error }. The consent line is spoken first (not recorded), then the
    // consent is posted and the recorder starts. A line that could not be spoken (TTS failed) changes nothing else: the text is on screen.
    async started(rec, id) {
      callId = id || null;
      if (!rec || rec.error || !rec.sessionId || q.wired === false) { show('error'); trouble('start_failed'); return; }   // "Not recording": the hub could not start it (or this page cannot make it); the call carries on
      sessionId = rec.sessionId; keepReplies = rec.keepReplies === true;
      show('on');
      let spoken = true;
      if (rec.consentLine) {
        // The line gets at most 20 s; after that the call carries on as if it had played. A line that failed or timed out is put on screen (toast) and the hub is told.
        consenting = true; quiet(() => q.playback && q.playback(true));
        let cut = null;
        try {
          // speak resolves true only when the line played to the end (the pages' voiceCallSpeakLine); anything else is "not spoken", and the hub then announces on the next call
          spoken = await Promise.race([Promise.resolve(q.speak(String(rec.consentLine))).then((played) => played === true, () => false),
            new Promise((resolve) => { cut = (q.setTimer || setTimeout)(() => resolve(false), 20000); })]);
        } catch { spoken = false; }
        if (cut !== null) quiet(() => (q.clearTimer || clearTimeout)(cut));
        consenting = false; quiet(() => q.playback && q.playback(false));
        if (!spoken && !ended) quiet(() => q.toast(String(rec.consentLine)));
      }
      if (ended) return;
      postJson('/api/recordings/consent', spoken ? { agent, callId } : { agent, callId, spoken: false }).catch(() => {});
      const ctx = quiet(() => q.vad.audioContext()), node = (tap && tap.node) || quiet(() => q.vad.recordingNode());
      const make = q.createRecorder || voiceCreateRecorder;
      try {
        recorder = make({ ctx, source: node, now: clock, setTimer: q.setTimer, clearTimer: q.clearTimer, prerollMs: 600, agent, callId, speaker: 'person', userId: q.userId,
          upload: (seg) => sendAudio('person', seg.wav, seg.startedAt, seg.endedAt, seg.piece), onTrouble: (reason) => trouble(reason), onRecover: () => recovered() });
        quiet(() => q.vad.onSourceChange((n) => { if (recorder && n) recorder.setSource(n); }));
        if (paused) recorder.pause(true);
        active = true;
        // The tap could not be made (ready false): nothing will be recorded. The call carries on.
        Promise.resolve(recorder.ready).then((ok) => { if (ok === false && !ended) { active = false; if (state !== 'stopped') show('stopped'); trouble('start_failed'); } }, () => {});
      } catch { recorder = null; trouble('start_failed'); }
    },
    // The person's words for one recorded piece, saved with its audio (seq is the recorder handle's promise: null when its upload failed).
    async recordTranscript(seq, text) {
      let n = null; try { n = await seq; } catch { n = null; }
      if (!Number.isInteger(n) || !callId) return;
      try { await postJson('/api/recordings/transcript', { agent, callId, seq: n, text: String(text), engine: 'local' }); } catch { /* the audio is kept without its text */ }
    },
    recordReplyText(text) {
      if (!sessionId || !callId || paused || ended || !String(text || '').trim()) return;
      postJson('/api/recordings/text', { agent, callId, text: String(text), at: iso(clock()) }).catch(() => {});
    },
    // The Pause / Resume button. The badge follows the server's answer; on a failure the old state stays and a short toast is shown.
    // Pausing first keeps what was already said: the recorder sends its open segment and stops capturing, and the hub is asked to pause at once (it takes pieces
    // while paused, so nothing waits for them). If the hub's answer is an error, capture goes back to what it was.
    async togglePause(want) {
      if (!callId || (state !== 'on' && state !== 'trouble' && state !== 'paused')) return;
      const old = paused;
      try {
        if (want && recorder) recorder.pause(true);   // nothing more is captured at once
        const j = await postJson('/api/recordings/pause', { agent, callId, paused: !!want });
        paused = j.paused === true;
        if (recorder) recorder.pause(paused);
        if (state === 'on' || state === 'trouble' || state === 'paused') show(live());
      } catch {
        if (recorder) recorder.pause(old);
        quiet(() => q.toast('Could not change the recording. It stays as it was.'));
      }
    },
    replyAudio(buf) {
      if (!active || !keepReplies || paused || consenting || ended || state === 'stopped' || !buf || !callId) return;
      let ms = 0;
      try { const dv = new DataView(buf); if (dv.byteLength >= 44 && dv.getUint32(28, true) > 0) ms = Math.round(dv.getUint32(40, true) * 1000 / dv.getUint32(28, true)); } catch { ms = 0; }
      const at = clock();
      sendAudio('agent', buf, at, at + ms, Date.now().toString(36) + '-' + (replyCount++).toString(36) + '-' + Math.random().toString(36).slice(2, 8).padEnd(4, '0')).catch(() => { /* a reply sentence that was not kept is not an alarm: the person's side is what is watched */ });
    },
    trouble,
    // The page is being hidden or closed: what the person is saying now is sent (stored in IndexedDB first). The call is not ended.
    flushOpen() { if (active && recorder && typeof recorder.cut === 'function') quiet(() => recorder.cut()); },
    stop() { proxy.stop(); },
  };
}
// The wake chime: two soft sine notes (660 Hz, then 880 Hz), 110 ms each, 40 ms apart, peak gain 0.08 (10 ms attack, exponential decay).
// Pure Web Audio on the given AudioContext, no asset. -> true when scheduled, false when there is no context or anything threw.
function voicePlayWakeChime(ctx) {
  try {
    if (!ctx || typeof ctx.createOscillator !== 'function') return false;
    const t0 = ctx.currentTime + 0.02;
    [[660, 0], [880, 0.15]].forEach(([freq, offset]) => {
      const osc = ctx.createOscillator(), gain = ctx.createGain(), s = t0 + offset, e = s + 0.11;
      osc.type = 'sine'; osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, s);
      gain.gain.linearRampToValueAtTime(0.08, s + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, e);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(s); osc.stop(e + 0.02);
    });
    return true;
  } catch { return false; }
}
// ── voice call (end) ──

if (typeof module !== 'undefined' && module.exports) module.exports = { voicePlayWakeChime, voiceCreateCall, voiceCreateLinkWatch, voiceLinkTone, voiceCreateVad, voiceDecisionWord, voiceMatchChoice, voiceStatusLine,
  voiceRoomCheck, voiceVadThresholds, voiceReplySentences, voiceReadFullGate, voicePlainNote, voiceSpokenLead, VOICE_LEAD_MAX_SENTENCES, voiceJoinOr, voiceAnnounceLine, voiceCreateThinkingSound, voiceLiveTracks, VOICE_THINKING_LINES,
  voiceCreateKeepAlive, voiceIsBluetoothLabel, voiceAudioRoutes, voiceCreateRecorder, voiceRecStore, voiceRecResendPending, voiceRecSegmentUrl, voiceWavFromFloat, voiceCreateRecordingSession, voiceRecSettings, VOICE_REC_NEEDS_LOCAL, VOICE_ECHO_HOLD_MS, VOICE_CALL_LEAD_IN_MS, voiceOpenMicStream, voiceMicMark, voiceCarRecord,
  voiceWavPadStart, voiceCallLogCreate, VOICE_LOG_FIRST_LINE, VOICE_LOG_SECOND_LINE, voiceMicReason, VOICE_MIC_REASONS, voiceEchoMatch, voiceIsNonSpeech, VOICE_NOEC_MIN_FRAMES, VOICE_ECHO_TEXT_MS, VOICE_PRIME_MAX_MS, VOICE_PRIME_IDLE_MS };
