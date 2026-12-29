'use strict';
/**
 * ui-voice.js — the pure helpers behind the voice feature of the chat pages: the text a reply is spoken from, the
 * sentences it is spoken in, audio resampling and WAV encoding/decoding, microphone level and meter maths, the saved
 * per-device settings, and the spoken stop commands. The pages carry byte-identical copies between the markers below
 * (app.js, mobile.js); test/ui-voice.test.js proves the copies match and tests the behaviour here. Browser-safe plain
 * JS: no require, every top-level name starts with voice / VOICE_.
 *
 *   voiceGettingReadyText(st)          the one "Getting voice ready" sentence (first press, every screen): the size in words when it is known
 *                                      (1e9+ bytes -> 'about X.Y GB', one decimal; 1e6+ -> 'about N MB'; else no parenthesis), no percentage; st may be null
 *   voiceStillReadyText(st)            'Still getting voice ready (42%).' (no percentage: 'Still getting voice ready.'): what a press on the getting-ready button says; percentage a whole 0..99, never 100
 *   voiceGettingReadyLabel(st)         'Getting voice ready, 42%' (no percentage: 'Getting voice ready'): the getting-ready button's name and title
 *   voiceSpeechText(markdown)          THE cleaner every spoken string passes through: plain text to speak; code and tables
 *                                      are left out and, once, ' I have put the details in the chat.' is added; links keep
 *                                      their label, bare URLs say 'a link', paths 'a file path'; markdown, emoji, symbols and
 *                                      arrows are dropped, dashes become a comma pause, & % + @ are read as words
 *   VOICE_NOTE_LIST / VOICE_NOTE_TABLE / VOICE_NOTE_CODE   the call's kind-specific notes (the details note above is the generic one)
 *   VOICE_HUB_CUES, VOICE_BACKGROUND_CUES   ['off', 'chime', 'cue'] (pref hubCue, default 'cue') and ['off', 'show', 'say'] (pref backgroundCue, default 'say'): see ui-voice-call.js
 *   VOICE_DETAILS_READ_WORDS           [0, 20, 40, 80, 300]: the 'Read short extra parts aloud' choices (pref detailsReadWords, default 40; 0 = off): on a call, what the
 *                                      spoken lead leaves out is read too when it is short (at most that many spoken words, nothing unspeakable); else the note
 *   voiceCleanSpeed(v) / voiceSpeedLabel(v)   voice speed 0.75..1.5 in steps of 0.05 / '1.10x'
 *   voiceSentences(text, max = 220)    the sentences, none longer than max characters
 *   voiceResample(f32, from, to)       Float32Array at the new rate (linear interpolation)
 *   voiceEncodeWav(f32, rate)          ArrayBuffer: 16-bit PCM mono WAV with a 44-byte header
 *   voiceDecodeWav(buf)                { sampleRate, samples } from a 16-bit PCM mono/stereo WAV
 *   voiceLevelDb(f32)                  RMS level in dBFS (silence: -100)
 *   voiceGainFromSlider(v) / voiceSliderFromGain(g)   0..100 slider <-> linear gain, 50 = 1, 0 = -12 dB, 100 = +12 dB
 *   voiceMeterPercent(db)              0..100 (-60 dB = 0, 0 dB = 100)
 *   VOICE_STORE_KEY, voiceLoadPrefs(storage), voiceSavePrefs(storage, prefs)   per-device settings
 *   voiceIsStopCommand(text)           true when the whole utterance is a stop command
 *   VOICE_WAKE_QUIET_MS                [10000, 20000, 45000]: the 'back to standby after' choices (default 20000); pref wake: { agent: { on, phrase, quietMs } } (absent from the defaults)
 *   voiceCleanWakePhrase(text)         the wake phrase tidied for display, '' when invalid (1-4 words, one of 3+ letters that is not a greeting)
 *   voiceWakeForAgent(prefs, agent)    { on, phrase, quietMs } from prefs.wake, or null
 *   voiceWakeMatch(text, phrase)       { match, rest }: does the utterance start with the phrase (fillers skipped, small slips allowed), and the text after it
 *   voiceIsSleepCommand(text)          true for 'that's all' / 'that is all' / 'go to sleep' (+ thanks / thank you)
 *   voiceSoundsUnfinished(text)        true when what was said sounds cut off (ends on a joining word, a comma, or is 1-2 words)
 *   voicePickLocalVoice(voices, lang)  best offline (localService) voice for the language prefix, or null
 *   voiceWaitLocalVoice(synth, lang, ms)  the same, waiting up to ms for 'voiceschanged' when the list is empty
 *   voiceMicGuard()                    { begin, cancel, fail, settle }: pending flag + generation for a microphone request
 *   VOICE_ECHO_HOLDS                   [0, 600, 1000, 1500]: the 'Echo guard' choices in ms (pref echoHold, default 600; 0 = off); pref keepAlive (default true)
 *   voiceCarChirp(rate)                the car test sound: 120 ms sweep 500 -> 3000 Hz, Hann window, peak 0.5 (Float32Array)
 *   voiceEchoAnalysis(ref, rec, rate, opts)   { delayMs, echoDb, confidence }: where (and how loud) the test sound came back in the recording
 *   VOICE_CAR_AT, VOICE_CAR_END, VOICE_CAR_MAX_DELAY_MS   [0.5, 2.0, 3.5] s: when the three chirps play; 5.2 s: when the recording ends; 1200 ms: how far an echo is searched
 *   voiceCarAnalyse(mic, ref, chirp, rate)    three voiceEchoAnalysis results: the chirp onsets are found in ref, each echo in the microphone slice after its onset
 *   voiceCarCheckResult(analyses, current)    { echoHold, interruptSensitivity, delayMs, echoDb, heard, line }: the settings the car test picks
 */
// ── voice helpers (begin) ──
const VOICE_STORE_KEY = 'hub-voice';
const VOICE_DETAILS_NOTE = ' I have put the details in the chat.';
// On a call the note names the kind of what was left out when it is clear (see voiceReplySentences in ui-voice-call.js).
// The call offers to read what it left out (the agent reads it in full when asked); a reply read aloud without a call keeps the plain note above.
// Keep the offer as the "; just say if you'd like ..." ending: voicePlainNote (ui-voice-call.js) removes exactly that on a call the hub cannot verify.
const VOICE_NOTE_DETAILS_CALL = ' The details are in the chat; just say if you\'d like to hear them.';
const VOICE_NOTE_LIST = ' I\'ve put the full list in the chat; just say if you\'d like to hear it.';
const VOICE_NOTE_TABLE = ' I\'ve put the table in the chat; just say if you\'d like to hear it.';
const VOICE_NOTE_CODE = ' I\'ve put the code in the chat; just say if you\'d like me to walk you through it.';
const VOICE_DETAILS_READ_WORDS = [0, 20, 40, 80, 300];   // 'Read short extra parts aloud': Off / up to 20 / 40 / 80 words / All plain speech (300: a plain-prose rest up to 300 words; pref detailsReadWords, default 40; 0 = never read the rest)
const VOICE_HUB_CUES = ['off', 'chime', 'cue'];   // 'When something comes in during a call': Off / Chime / Short cue (pref hubCue, default 'cue')
const VOICE_BACKGROUND_CUES = ['off', 'show', 'say'];   // 'While I finish something in the background': Off / Show it / Say it (pref backgroundCue, default 'say')
const VOICE_ABBREVIATIONS = new Set(['e.g', 'i.e', 'mr', 'mrs', 'ms', 'dr', 'st', 'prof', 'jr', 'sr', 'vs']);
const VOICE_STOP_COMMANDS = new Set(['stop', 'cancel', 'stop stop', 'stop it', 'stop that', 'cancel that', 'never mind', 'nevermind']);
const VOICE_END_PAUSES = [800, 1200, 2000, 4000];   // 'Pause before I'm done': short / normal / long / very long, in ms
const VOICE_CONTINUE_WAITS = [1500, 3000, 5000, 8000];   // 'Wait for me to go on': how long a sentence that sounds unfinished waits for more, in ms
const VOICE_ECHO_HOLDS = [0, 600, 1000, 1500];   // 'Echo guard': how long the raised barge-in thresholds stay after playback stops, in ms (0 = off)
const VOICE_WAKE_QUIET_MS = [10000, 20000, 45000];   // 'Go back to standby after': how long a quiet call stays awake (default 20000)
const VOICE_DEFAULT_PREFS = { micLevel: 50, interruptSensitivity: 50, mode: 'handsfree', readAloud: true, deviceVoiceFallback: true, endPause: 1200, voiceSpeed: 1, speakActivity: false, continueWait: 3000, thinkingSound: true, thinkingVolume: 0.5, echoHold: 600, keepAlive: true, loudness: 'louder', loudnessBt: 'normal', detailsReadWords: 40, hubCue: 'cue', backgroundCue: 'say' };
function voiceCleanSpeed(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(Math.max(0.75, Math.min(1.5, n)) * 20) / 20 : 1;
}
function voiceSpeedLabel(v) { return voiceCleanSpeed(v).toFixed(2) + 'x'; }
// Agent-level voice defaults: an admin sets them on an agent; a device follows them for every key the person has not set there.
const VOICE_AGENT_DEFAULT_KEYS = ['endPause', 'continueWait', 'interruptSensitivity', 'voiceSpeed'];
// Keys a person can choose on this device (marked in prefs.chosen): the agent-default keys, and the install-default one.
const VOICE_CHOSEN_KEYS = VOICE_AGENT_DEFAULT_KEYS.concat(['detailsReadWords']);
const VOICE_PRESETS = { patient: { endPause: 4000, continueWait: 8000, interruptSensitivity: 30, voiceSpeed: 0.9 } };
function voiceCleanAgentDefaults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const preset = typeof raw.preset === 'string' && Object.prototype.hasOwnProperty.call(VOICE_PRESETS, raw.preset) ? raw.preset : '';
  if (preset) out.preset = preset;
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const valid = { endPause: (v) => VOICE_END_PAUSES.includes(v), continueWait: (v) => VOICE_CONTINUE_WAITS.includes(v), interruptSensitivity: num, voiceSpeed: num };
  // each key: the raw value when it is valid, else the preset's (a bad value never cancels the preset)
  for (const k of VOICE_AGENT_DEFAULT_KEYS) {
    const v = valid[k](raw[k]) ? raw[k] : (preset ? VOICE_PRESETS[preset][k] : undefined);
    if (v === undefined) continue;
    out[k] = k === 'interruptSensitivity' ? Math.max(0, Math.min(100, v)) : k === 'voiceSpeed' ? voiceCleanSpeed(v) : v;
  }
  return out;
}
function voiceMarkChosen(prefs, keys) {
  const p = Object.assign({}, prefs);
  const have = Array.isArray(p.chosen) ? p.chosen : [];
  p.chosen = VOICE_CHOSEN_KEYS.filter(k => have.includes(k) || (Array.isArray(keys) && keys.includes(k)));
  return p;
}
// The prefs a call with this agent uses: the agent's default for each key the person has not set on this device.
// The install's defaults (GET /api/voice/status): 'Read short extra parts aloud' is 300 (All plain speech) when the server says so, else 40.
function voiceInstallDefaults(status) { return { detailsReadWords: status && status.callDetailsDefault === 300 ? 300 : 40 }; }
// Has the person chosen 'Read short extra parts aloud' on this device? Marked chosen, or a valid stored value other than 40
// (prefs saved before the mark existed store 40 for everyone, so an unmarked 40 follows the install default).
function voiceDetailsChosen(prefs) {
  const p = prefs || {};
  if (Array.isArray(p.chosen) && p.chosen.includes('detailsReadWords')) return true;
  return VOICE_DETAILS_READ_WORDS.includes(p.detailsReadWords) && p.detailsReadWords !== 40;
}
function voiceEffectivePrefs(prefs, agentDefaults, installDefaults) {
  const p = Object.assign({}, prefs);
  const d = voiceCleanAgentDefaults(agentDefaults);
  const chosen = Array.isArray(p.chosen) ? p.chosen : [];
  for (const k of VOICE_AGENT_DEFAULT_KEYS) {
    if (d[k] !== undefined && !chosen.includes(k) && p[k] === VOICE_DEFAULT_PREFS[k]) p[k] = d[k];
  }
  if (installDefaults && !voiceDetailsChosen(p) && VOICE_DETAILS_READ_WORDS.includes(installDefaults.detailsReadWords)) p.detailsReadWords = installDefaults.detailsReadWords;
  return p;
}
// Android (Chrome's call routing applies): the user-agent data platform, else the user agent. False on errors.
function voiceIsAndroidNav(nav) {
  try {
    if (!nav) return false;
    if (nav.userAgentData && nav.userAgentData.platform === 'Android') return true;
    return /Android/i.test(String(nav.userAgent));
  } catch { return false; }
}
// iPhone / iPad / iPod (iPadOS asking for the desktop site reports a Mac with a touch screen).
function voiceIsIOSNav(nav) {
  try {
    if (!nav) return false;
    if (/iPhone|iPad|iPod/.test(String(nav.userAgent))) return true;
    return String(nav.platform) === 'MacIntel' && Number(nav.maxTouchPoints) > 1;
  } catch { return false; }
}
// What to tell the person when the microphone could not be opened (getUserMedia's error), in plain words for where they
// are. Refused: both places that can block it, the browser's permission for this site and the computer's own privacy
// setting for the browser, or for the My Maestro AI Mac app (it shows the page itself and registers the mmActiveAgent
// message handler, which no browser has). Installed from the Home Screen, the Dock or as an app window there is no address
// bar, so those people are sent to My Maestro's own settings and to the browser they installed it from. No browser is ever
// named (the page does not identify one reliably, and an installed app can come from Safari, Chrome, Edge or Firefox), and a
// menu path is given only where it holds for every version in use: macOS Privacy & Security → Microphone, where a Safari Dock
// app is listed itself; on Windows "search Settings for Microphone" (10 says Privacy, 11 Privacy & security).
// env (tests): { nav, app, installed, secure }. voiceMicTroubleDetail(e) is the error for support (the console).
function voiceMicTroubleText(e, env) {
  const o = env || {};
  const win = typeof window !== 'undefined' ? window : null;
  const nav = o.nav !== undefined ? o.nav : (typeof navigator !== 'undefined' ? navigator : null);
  let app = o.app;
  if (app === undefined) { try { app = !!(win && win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.mmActiveAgent); } catch { app = false; } }
  let installed = o.installed;
  if (installed === undefined) {
    try {
      installed = !!(nav && nav.standalone === true) || !!(win && typeof win.matchMedia === 'function' && ['standalone', 'minimal-ui', 'window-controls-overlay'].some(m => win.matchMedia(`(display-mode: ${m})`).matches));
    } catch { installed = false; }
  }
  const name = (e && e.name) || '';
  let noApi = true;
  try { noApi = !nav || !nav.mediaDevices || typeof nav.mediaDevices.getUserMedia !== 'function'; } catch { noApi = true; }
  if (noApi && !app) {
    const secure = o.secure !== undefined ? o.secure : (win ? win.isSecureContext : undefined);
    if (secure === false) return 'The microphone only works when My Maestro is open at a secure address: https:// or http://localhost, not a plain http:// network address.';
    return 'This browser does not offer the microphone to this page (it may be turned off for websites in its settings). Check the browser\'s settings, or try another browser.';
  }
  let ua = '', plat = '';
  try { ua = String((nav && nav.userAgent) || ''); plat = String((nav && nav.userAgentData && nav.userAgentData.platform) || (nav && nav.platform) || ''); } catch { /* unknown: the neutral sentences */ }
  const ios = voiceIsIOSNav(nav), android = !ios && voiceIsAndroidNav(nav);
  const mac = !ios && (/^mac/i.test(plat) || /Macintosh|Mac OS X/.test(ua)), windows = /^win/i.test(plat) || /Windows/.test(ua);
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    if (app) return 'My Maestro AI may not use the microphone. On this Mac: System Settings → Privacy & Security → Microphone → turn on My Maestro AI, then quit and reopen the app.';
    const winStep = 'in Windows Settings (search for Microphone), turn on microphone access for apps and for desktop apps. Then try again.';
    if (installed) {
      const own = 'The microphone is blocked. Allow it in My Maestro\'s own site settings or in those of the browser you installed it from';
      if (ios) return 'The microphone is blocked. In the Settings app, allow the microphone for the browser you added My Maestro from, then open My Maestro again.';
      if (android) return `${own}, and in your phone's settings allow the microphone for that browser. Then open My Maestro again.`;
      if (mac) return 'The microphone is blocked. On this Mac: System Settings → Privacy & Security → Microphone → turn on My Maestro, or the browser you installed it from, then quit and reopen My Maestro.';
      if (windows) return `${own}, and ${winStep}`;
      return `${own}, and check that this computer lets that browser use the microphone. Then try again.`;
    }
    const site = 'The microphone is blocked. Allow it for this site in your browser (the icon next to the address)';
    if (ios) return `${site}, and in the Settings app allow the microphone for your browser. Then try again.`;
    if (android) return `${site}, and in your phone's settings allow the microphone for your browser. Then try again.`;
    if (mac) return `${site}, and on this Mac: System Settings → Privacy & Security → Microphone → turn on your browser, then quit and reopen it.`;
    if (windows) return `${site}, and ${winStep}`;
    return `${site}, and check that this computer lets your browser use the microphone. Then try again.`;
  }
  if (name === 'NotFoundError') return 'No microphone was found. Connect one, or choose another in the sound settings, and try again.';
  if (name === 'OverconstrainedError') return 'The chosen microphone could not be used as asked. Choose another microphone, or the default one, and try again.';
  if (name === 'NotReadableError') return 'The microphone could not be started: another app may be using it. Close that app and try again.';
  if (name === 'AbortError') return 'The microphone could not be started. Try again; if it keeps happening, close other apps that use the microphone.';
  return 'The microphone did not start' + (e && e.message ? ` (${String(e.message).slice(0, 160)})` : '') + '. Try again.';
}
// The error behind it, for support: its name, its message and the constraint it failed on, if any.
function voiceMicTroubleDetail(e) {
  if (!e) return 'no error';
  const parts = [String(e.name || 'Error') + (e.message ? ': ' + String(e.message).slice(0, 200) : '')];
  if (e.constraint) parts.push('constraint: ' + String(e.constraint).slice(0, 60));
  return parts.join(' · ');
}
// iOS echo cancellation is weak for loud web-page playback, so iOS defaults to normal loudness and a longer echo guard (covers the speaker's tail).
const VOICE_ECHO_HOLD_IOS = 1200;
function voiceEchoHoldOk(v) { return VOICE_ECHO_HOLDS.includes(v) || v === VOICE_ECHO_HOLD_IOS; }
function voiceEchoChoices(ios) { return ios ? [0, 600, 1000, 1200, 1500] : VOICE_ECHO_HOLDS.slice(); }
// Device keys whose default differs on iOS; 'set' lists the ones the person chose (older saves stored the defaults without a choice).
const VOICE_DEVICE_DEFAULT_KEYS = ['loudness', 'echoHold'];
function voiceMarkDeviceSet(prefs, keys) {
  const p = Object.assign({}, prefs);
  const have = Array.isArray(p.set) ? p.set : [];
  p.set = VOICE_DEVICE_DEFAULT_KEYS.filter(k => have.includes(k) || (Array.isArray(keys) && keys.includes(k)));
  return p;
}
// The prefs for this device: on iOS, a default the person did not set becomes the iOS default. Elsewhere an identical copy.
function voiceDevicePrefs(prefs, ios) {
  const p = Object.assign({}, prefs);
  if (!ios) return p;
  const set = Array.isArray(p.set) ? p.set : [];
  if (!set.includes('loudness') && p.loudness === VOICE_DEFAULT_PREFS.loudness) p.loudness = 'normal';
  if (!set.includes('echoHold') && p.echoHold === VOICE_DEFAULT_PREFS.echoHold) p.echoHold = VOICE_ECHO_HOLD_IOS;
  return p;
}
// The spoken-text cleaner's pieces (see voiceSpeechText).
const VOICE_SYMBOLS_RE = new RegExp('[\\u2190-\\u2BFF\\u2022\\u00B7]', 'g');
const VOICE_NUM_EN_DASH_RE = new RegExp('(\\d)\\s*\\u2013\\s*(?=\\d)', 'g');
const VOICE_DASH_RE = new RegExp('\\s*[\\u2013\\u2014\\u2015]\\s*', 'g');
const VOICE_DQUOTE_RE = new RegExp('[\\u201C\\u201D"]', 'g');
const VOICE_SQUOTE_RE = new RegExp('[\\u2018\\u2019]', 'g');
const VOICE_ELLIPSIS_RE = new RegExp('\\u2026', 'g');
const VOICE_SEG = '\\/[\\w.@+~-]*[\\w@+~-]';
function voicePathsToWords(t, word) {
  const W = word === undefined ? 'a file path' : String(word);   // what a path is replaced by (the call marks raw paths with a sentinel word)
  const isPath = (m) => (m.match(/\//g) || []).length >= 2 || /\.[A-Za-z0-9]{1,8}$/.test(m);
  t = t.replace(/(^|[^\w/.~@-])[A-Za-z]:\\[^\s]*[^\s.,;:!?)\]'"]/g, '$1' + W.replace(/\$/g, '$$$$'));
  t = t.replace(new RegExp('(^|[^\\w/.~@-])((?:~|\\.{1,2})(?:' + VOICE_SEG + ')+|(?:' + VOICE_SEG + '){2,}|' + VOICE_SEG + '(?=\\.[A-Za-z0-9]{1,8}\\b)(?:\\.[A-Za-z0-9]{1,8})?)', 'g'),
    (m, lead, p) => lead + (isPath(p) || /^\/[\w@+~-]*\.\w/.test(p) ? W : p));
  t = t.replace(new RegExp('(^|[^\\w/.~@-])((?=[\\w.-]*[A-Za-z])[\\w.-]+(?:' + VOICE_SEG + ')+)', 'g'), (m, lead, p) => lead + (isPath(p) ? W : p));
  return t;
}
function voiceCleanInline(s) {
  s = s.replace(/\u2212\s*(?=\d)/g, 'minus ').replace(/\u2212/g, ' minus ');   // the minus sign is read, before the math-sign strip drops it
  s = s.replace(/[\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\p{Extended_Pictographic}\p{Cf}\u{FE0E}\u{FE0F}\u{20E3}]/gu, '')   // emoji and zero-width marks
    .replace(VOICE_SYMBOLS_RE, ' ');                                    // arrows, math signs, boxes, dingbats, bullets
  s = s.replace(/[-=]+>|<[-=]+/g, ' ');                                 // -> => <-
  s = s.replace(VOICE_NUM_EN_DASH_RE, '$1 to ');                        // 5 en dash 10
  s = s.replace(VOICE_DASH_RE, ', ');                                   // en/em dash as a separator: a pause
  s = s.replace(/(^|[\s(])-{1,2}(?=[A-Za-z])/g, '$1');                  // a command-line flag: -x --force
  s = s.replace(/(^|[\s(])-(?=\d)/g, '$1minus ');
  s = s.replace(/\s*-{2,}\s*/g, ', ').replace(/\s+-(?=\s|$)/g, ', ');   // -- or a lone dash between spaces
  s = s.replace(/(^|\s)-+(?=\S)/g, '$1').replace(/(\S)-+(?=\s|$)/g, '$1');   // a dash stuck to the edge of a word (hyphens inside words stay)
  s = s.replace(/&/g, ' and ').replace(/%/g, ' percent').replace(/@/g, ' at ').replace(/=+/g, ' equals ');
  s = s.replace(/(\d)\s*\+\s*(?=\d)/g, '$1 plus ').replace(/(\d)\+(?=\W|$)/g, '$1 plus');
  s = s.replace(/<\/?[A-Za-z][^<>]*>/g, ' ');
  s = s.replace(/[*`#~^|\\<>+{}\[\]()]/g, ' ').replace(/\//g, ' ');
  s = s.replace(/\b_+|_+\b/g, '').replace(/_/g, ' ');
  s = s.replace(VOICE_DQUOTE_RE, '').replace(VOICE_SQUOTE_RE, '\'').replace(VOICE_ELLIPSIS_RE, '...');
  s = s.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) s = s.replace(/\s+([,.;:!?])/g, '$1').replace(/([,;:])(?:\s*[,;:])+/g, '$1').replace(/([.!?])\s*,/g, '$1').replace(/,\s*([.!?])/g, '$1');
  return s.replace(/^[,;:\s]+/, '').replace(/,$/, '').trim();
}
function voiceSpeechText(markdown, open) {
  let t = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n');
  let hadDetails = false;
  t = t.replace(/(^|\n)[ \t]*(```|~~~)[\s\S]*?(\n[ \t]*(```|~~~)[^\n]*|$)/g, (m, lead) => { hadDetails = true; return lead; });
  t = t.split('\n').filter(l => { if (/^\s*\|/.test(l)) { hadDetails = true; return false; } return true; }).join('\n');
  t = t.replace(/!?\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '$1');
  t = t.replace(/(?:https?:\/\/|www\.)[^\s<>)\]]*[^\s<>)\].,;:!?'"]/gi, 'a link');
  t = voicePathsToWords(t);
  // Lines -> blocks: a heading, a list item or a bold-only line is a block of its own, a blank line or a rule ends one,
  // other lines of a paragraph join. Each block is cleaned and ends with a full stop, so lines never run together.
  const blocks = [];
  let cur = '', curOwn = false;
  const flush = () => { if (cur.trim()) blocks.push(cur.trim()); cur = ''; curOwn = false; };
  for (const raw of t.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || /^\s*([-*_=~])(?:\s*\1){2,}\s*$/.test(line)) { flush(); continue; }
    let s = line.replace(/^[ \t]*(?:>[ \t]?)+/, '');
    const head = /^[ \t]*#{1,6}[ \t]+/.test(s), item = /^[ \t]*(?:[-*+•]|\d+[.)])[ \t]+/.test(s);
    s = s.replace(/^[ \t]*#{1,6}[ \t]+/, '').replace(/^[ \t]*(?:[-*+•]|\d+[.)])[ \t]+/, '');
    const bold = /^\s*(\*\*|__)[^*_]+\1\s*:?\s*$/.test(s);
    if (head || item || bold) { flush(); cur = s; curOwn = true; }
    else if (!cur) cur = s;
    else if (curOwn && !/^(?:[ \t]{2,}|\t)/.test(raw)) { flush(); cur = s; }   // text under a heading or item starts its own block
    else cur += ' ' + s;
  }
  flush();
  const done = [];
  blocks.forEach((raw, i) => {
    const b = voiceCleanInline(raw);
    if (!b) return;
    // open: the text is still being written, so its last block is not finished and gets no full stop yet
    done.push(/[.!?:;]["')’\]]*$/.test(b) || (open && i === blocks.length - 1) ? b : b + '.');
  });
  t = done.join(' ').replace(/\s+/g, ' ').trim();
  return hadDetails ? (t + VOICE_DETAILS_NOTE).trim() : t;
}
function voiceSplitLong(s, max) {
  const out = [];
  let rest = s.trim();
  while (rest.length > max) {
    const win = rest.slice(0, max);
    let cut = Math.max(win.lastIndexOf(';'), win.lastIndexOf(',')) + 1;
    if (cut < max * 0.3) cut = win.lastIndexOf(' ') + 1;
    if (cut < max * 0.3) cut = win.lastIndexOf(' ') > 0 ? win.lastIndexOf(' ') + 1 : max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}
function voiceSentences(text, max = 220) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 220;
  const parts = [];
  let start = 0;
  const re = /[.!?]+["')\]]*(?=\s|$)/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[0].replace(/["')\]]/g, '') === '.') {
      const before = s.slice(start, m.index).split(' ').pop().replace(/^[("'\[]+/, '').toLowerCase();
      if (VOICE_ABBREVIATIONS.has(before)) continue;
    }
    parts.push(s.slice(start, m.index + m[0].length));
    start = m.index + m[0].length;
  }
  parts.push(s.slice(start));
  const out = [];
  for (const p of parts) for (const q of voiceSplitLong(p, limit)) out.push(q);
  return out;
}
function voiceResample(float32, fromRate, toRate) {
  const src = float32 instanceof Float32Array ? float32 : Float32Array.from(float32 || []);
  if (fromRate === toRate || !(fromRate > 0) || !(toRate > 0)) return new Float32Array(src);
  const n = Math.max(0, Math.round(src.length * toRate / fromRate));
  const out = new Float32Array(n);
  const step = fromRate / toRate;
  for (let i = 0; i < n; i++) {
    const pos = i * step, i0 = Math.floor(pos), frac = pos - i0;
    const a = src[Math.min(i0, src.length - 1)], b = src[Math.min(i0 + 1, src.length - 1)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}
function voiceEncodeWav(float32, sampleRate) {
  const n = float32.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const tag = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const x = Math.max(-1, Math.min(1, float32[i] || 0));
    v.setInt16(44 + i * 2, Math.round(x < 0 ? x * 32768 : x * 32767), true);
  }
  return buf;
}
function voiceDecodeWav(arrayBuffer) {
  const v = new DataView(arrayBuffer), len = arrayBuffer.byteLength;
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (len < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let channels = 0, sampleRate = 0, bits = 0, dataAt = -1, dataLen = 0, o = 12;
  while (o + 8 <= len) {
    const id = tag(o), size = v.getUint32(o + 4, true);
    if (id === 'fmt ' && o + 24 <= len) {
      if (v.getUint16(o + 8, true) !== 1) throw new Error('only PCM WAV is supported');
      channels = v.getUint16(o + 10, true); sampleRate = v.getUint32(o + 12, true); bits = v.getUint16(o + 22, true);
    } else if (id === 'data') {
      dataAt = o + 8; dataLen = Math.min(size, len - dataAt); break;
    }
    o += 8 + size + (size % 2);
  }
  if (!channels || dataAt < 0) throw new Error('WAV has no audio');
  if (bits !== 16 || channels > 2) throw new Error('only 16-bit mono or stereo WAV is supported');
  const frames = Math.floor(dataLen / (2 * channels)), samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += v.getInt16(dataAt + (i * channels + c) * 2, true);
    samples[i] = sum / channels / 32768;
  }
  return { sampleRate, samples };
}
function voiceLevelDb(float32) {
  if (!float32 || !float32.length) return -100;
  let sum = 0;
  for (let i = 0; i < float32.length; i++) sum += float32[i] * float32[i];
  const rms = Math.sqrt(sum / float32.length);
  if (!(rms > 0)) return -100;
  return Math.max(-100, 20 * Math.log10(rms));
}
function voiceGainFromSlider(v) {
  const x = Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Number(v))) : 50;
  return Math.pow(10, ((x - 50) / 50 * 12) / 20);
}
function voiceSliderFromGain(g) {
  if (!(g > 0)) return 0;
  return Math.max(0, Math.min(100, 50 + 20 * Math.log10(g) / 12 * 50));
}
function voiceMeterPercent(db) {
  if (!Number.isFinite(db)) return db === Infinity ? 100 : 0;
  return Math.max(0, Math.min(100, (db + 60) / 60 * 100));
}
function voiceCleanPrefs(raw) {
  const p = Object.assign({}, VOICE_DEFAULT_PREFS);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return p;
  for (const k of ['micLevel', 'interruptSensitivity']) {
    if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) p[k] = Math.max(0, Math.min(100, raw[k]));
  }
  if (raw.mode === 'handsfree' || raw.mode === 'press' || raw.mode === 'tap') p.mode = raw.mode;
  if (VOICE_END_PAUSES.includes(raw.endPause)) p.endPause = raw.endPause;
  if (typeof raw.voiceSpeed === 'number' && Number.isFinite(raw.voiceSpeed)) p.voiceSpeed = voiceCleanSpeed(raw.voiceSpeed);
  if (VOICE_CONTINUE_WAITS.includes(raw.continueWait)) p.continueWait = raw.continueWait;
  if (voiceEchoHoldOk(raw.echoHold)) p.echoHold = raw.echoHold;
  // callLeadIn: ms of silence put at the start of every call line on iPhone / iPad (0 = off); callHoldSecs: how long a call waits while the app is in the background.
  if (typeof raw.callLeadIn === 'number' && Number.isFinite(raw.callLeadIn)) p.callLeadIn = Math.round(Math.max(0, Math.min(1000, raw.callLeadIn)));
  if ([30, 60, 120, 300].includes(raw.callHoldSecs)) p.callHoldSecs = raw.callHoldSecs;
  if (VOICE_DETAILS_READ_WORDS.includes(raw.detailsReadWords)) p.detailsReadWords = raw.detailsReadWords;
  if (VOICE_HUB_CUES.includes(raw.hubCue)) p.hubCue = raw.hubCue;
  if (VOICE_BACKGROUND_CUES.includes(raw.backgroundCue)) p.backgroundCue = raw.backgroundCue;
  if (typeof raw.thinkingVolume === 'number' && Number.isFinite(raw.thinkingVolume)) p.thinkingVolume = Math.round(Math.max(0, Math.min(1, raw.thinkingVolume)) * 100) / 100;
  for (const k of ['readAloud', 'deviceVoiceFallback', 'speakActivity', 'thinkingSound', 'keepAlive']) if (typeof raw[k] === 'boolean') p[k] = raw[k];
  if (typeof raw.loudness === 'string' && Object.prototype.hasOwnProperty.call(VOICE_LOUDNESS, raw.loudness)) p.loudness = raw.loudness;
  if (typeof raw.loudnessBt === 'string' && Object.prototype.hasOwnProperty.call(VOICE_LOUDNESS, raw.loudnessBt)) p.loudnessBt = raw.loudnessBt;
  // wake: per agent { on, phrase, quietMs }; the key exists only when the raw prefs carried an object (the defaults have none)
  if (raw.wake && typeof raw.wake === 'object' && !Array.isArray(raw.wake)) {
    const wake = {};
    let n = 0;
    for (const name of Object.keys(raw.wake)) {
      if (n >= 50) break;
      const e = raw.wake[name];
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) || !e || typeof e !== 'object' || Array.isArray(e)) continue;
      wake[name] = { on: e.on === true, phrase: voiceCleanWakePhrase(e.phrase), quietMs: VOICE_WAKE_QUIET_MS.includes(e.quietMs) ? e.quietMs : 20000 };
      n++;
    }
    p.wake = wake;
  }
  // micDevice: the call microphone the person chose on this device ({ id, label }; on Android it also decides where the call is heard). The key exists only for a choice;
  // no key = automatic (a Bluetooth or car input first when the browser lists one).
  if (raw.micDevice && typeof raw.micDevice === 'object' && !Array.isArray(raw.micDevice) && typeof raw.micDevice.id === 'string' && raw.micDevice.id && raw.micDevice.id.length <= 512) {
    p.micDevice = { id: raw.micDevice.id, label: typeof raw.micDevice.label === 'string' ? raw.micDevice.label.slice(0, 120) : '' };
  }
  // chosen: the agent-default keys the person set on this device (the key exists only when the raw prefs carried an array)
  if (Array.isArray(raw.chosen)) p.chosen = VOICE_CHOSEN_KEYS.filter(k => raw.chosen.includes(k));
  // set: the device-default keys (loudness, echoHold) the person set (the key exists only when the raw prefs carried an array)
  if (Array.isArray(raw.set)) p.set = VOICE_DEVICE_DEFAULT_KEYS.filter(k => raw.set.includes(k));
  return p;
}
// The wake phrase of an agent from the cleaned prefs: { on, phrase, quietMs } or null.
function voiceWakeForAgent(prefs, agent) {
  try {
    const w = prefs && prefs.wake;
    if (!w || typeof w !== 'object' || typeof agent !== 'string' || !Object.prototype.hasOwnProperty.call(w, agent)) return null;
    const e = w[agent];
    if (!e || typeof e !== 'object') return null;
    return { on: e.on === true, phrase: typeof e.phrase === 'string' ? e.phrase : '', quietMs: VOICE_WAKE_QUIET_MS.includes(e.quietMs) ? e.quietMs : 20000 };
  } catch { return null; }
}
const VOICE_WAKE_GREETINGS = new Set(['hey', 'hi', 'hello', 'hay', 'ok', 'okay', 'yo', 'oh', 'um', 'uh', 'so', 'well']);
// The phrase tidied for display, '' when it is not usable: 1-4 words of letters, digits or apostrophes (1-20 characters each), at most
// 60 characters, and at least one word of 3+ characters that is not a greeting or filler.
function voiceCleanWakePhrase(text) {
  if (typeof text !== 'string') return '';
  const s = text.replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (!s || s.length > 60) return '';
  const words = s.split(' ').map(w => w.replace(/[,.]/g, '')).filter(Boolean);
  if (words.length < 1 || words.length > 4) return '';
  if (!words.every(w => /^[\p{L}\p{N}'’]{1,20}$/u.test(w))) return '';
  if (!words.some(w => w.replace(/['’]/g, '').length >= 3 && !VOICE_WAKE_GREETINGS.has(w.toLowerCase().replace(/['’]/g, '')))) return '';
  return words.join(' ');
}
// Tokens for matching: lowercase, apostrophes removed, everything else that is not a letter or digit separates; each token keeps the
// offset just after its last character in the original text.
function voiceWakeTokens(text) {
  const s = String(text), out = [];
  let cur = '', end = 0;
  for (let i = 0; i < s.length;) {
    const ch = String.fromCodePoint(s.codePointAt(i)), at = i;
    i += ch.length;
    if (ch === '\'' || ch === '’' || ch === '‘' || ch === 'ʼ') continue;
    if (/[\p{L}\p{N}]/u.test(ch)) { cur += ch.toLowerCase(); end = at + ch.length; }
    else if (cur) { out.push({ t: cur, end }); cur = ''; }
  }
  if (cur) out.push({ t: cur, end });
  return out;
}
function voiceWakeDistance(a, b) {
  let prev = []; for (let j = 0; j <= b.length; j++) prev.push(j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = cur;
  }
  return prev[b.length];
}
const VOICE_WAKE_FILLERS = new Set(['um', 'uh', 'umm', 'uhh', 'er', 'erm', 'ah', 'hmm', 'hm', 'mm', 'oh', 'so', 'ok', 'okay', 'well', 'and', 'yeah']);
// Does the utterance start with the wake phrase? -> { match, rest }: rest is the original text after the phrase without the pause
// punctuation. Leading fillers are skipped (not one that is the phrase's own first word); the first 1..words+2 tokens are joined and
// compared to the phrase without spaces by edit distance (0 up to 6 letters, 1 up to 12, 2 above), the first letters must agree.
function voiceWakeMatch(text, phrase) {
  const none = { match: false, rest: '' };
  try {
    if (typeof text !== 'string' || !text) return none;
    const clean = voiceCleanWakePhrase(phrase);
    if (!clean) return none;
    const pt = voiceWakeTokens(clean).map(x => x.t);
    if (!pt.length) return none;
    const ut = voiceWakeTokens(text);
    let i = 0;
    while (i < ut.length && VOICE_WAKE_FILLERS.has(ut[i].t) && ut[i].t !== pt[0]) i++;
    if (i >= ut.length || ut[i].t[0] !== pt[0][0]) return none;
    const P = pt.join(''), tol = P.length <= 6 ? 0 : P.length <= 12 ? 1 : 2;
    // Every span of 1 .. k+2 words is tried and the closest one wins (fewest edits, then the word count nearest the phrase's), so
    // "Hey Watchman AI" heard in full is never taken as "Hey Watchman" plus a message starting "AI".
    let U = '', best = null;
    for (let n = 1; n <= pt.length + 2 && i + n <= ut.length; n++) {
      U += ut[i + n - 1].t;
      if (Math.abs(U.length - P.length) > tol) continue;
      const dist = voiceWakeDistance(U, P);
      if (dist > tol) continue;
      const off = Math.abs(n - pt.length);
      if (!best || dist < best.dist || (dist === best.dist && off < best.off)) best = { dist, off, end: ut[i + n - 1].end };
    }
    if (!best) return none;
    return { match: true, rest: text.slice(best.end).replace(/^[\s,.!?;:\-–—…"'“”‘’()\[\]]+/, '').trimEnd() };
  } catch { return none; }
}
function voiceLoadPrefs(storage) {
  try { return voiceCleanPrefs(JSON.parse(storage.getItem(VOICE_STORE_KEY))); } catch { return voiceCleanPrefs(null); }
}
function voiceSavePrefs(storage, prefs) {
  const merged = voiceCleanPrefs(Object.assign({}, voiceLoadPrefs(storage), prefs));
  try { storage.setItem(VOICE_STORE_KEY, JSON.stringify(merged)); } catch { /* storage full or blocked: keep going */ }
  return merged;
}
function voiceIsStopCommand(text) {
  const t = String(text == null ? '' : text).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return VOICE_STOP_COMMANDS.has(t);
}
// The words that put an awake call back to standby: 'that's all', 'that is all', 'go to sleep', each with 'thanks' or 'thank you' after.
const VOICE_SLEEP_COMMANDS = new Set(['thats all', 'that is all', 'go to sleep'].flatMap(c => [c, c + ' thanks', c + ' thank you']));
function voiceIsSleepCommand(text) {
  const t = String(text == null ? '' : text).toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return VOICE_SLEEP_COMMANDS.has(t);
}
// Does what was said sound unfinished? True when it ends on a joining word (and, but, to, the, ...), ends with a comma, a
// dash or an ellipsis, or is a fragment of one or two words without final punctuation. A whole sentence or a question is
// finished, and so are stop commands and short answers (now, later, skip, yes, no, ok). A final full stop does not make a
// fragment finished ("... difficult to."): Whisper puts one on a cut-off piece, so it is stripped before the last word is checked.
// Strong joining words leave a thought open even with a final full stop ("... difficult to."); weak ones (pronouns, "is",
// "that"...) end plenty of whole sentences ("Do it.", "That is what it is."), so they count only without final punctuation.
const VOICE_JOINING_WORDS = new Set(['and', 'also', 'but', 'or', 'because', 'to', 'the', 'a', 'an', 'of', 'when', 'if', 'with', 'from', 'about', 'like',
  'my', 'your', 'our', 'their', 'very', 'um', 'uh', 'er', 'hmm']);
const VOICE_WEAK_JOINING_WORDS = new Set(['that', 'which', 'who', 'i', 'you', 'we', 'it', 'is', 'are', 'was', 'this', 'these', 'then', 'just', 'really', 'so', 'as', 'at', 'in', 'on', 'by', 'than', 'for']);
const VOICE_JOINING_PHRASES = ['you know', 'i mean'];
const VOICE_COMPLETE_SHORT = new Set(['stop', 'cancel', 'now', 'later', 'skip', 'yes', 'no', 'yeah', 'yep', 'nope', 'ok', 'okay', 'sure', 'thanks', 'hello', 'hi', 'go ahead', 'thank you', 'never mind', 'nevermind']);
function voiceSoundsUnfinished(text) {
  const raw = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  if (/[,–—…-]["')\]]*$/.test(raw) || /\.{3}["')\]]*$/.test(raw)) return true;   // a comma, a dash, an ellipsis: more is coming
  if (/[!?\uFF01\uFF1F]["')\]]*$/.test(raw)) return false;                                                    // a question or an exclamation is whole
  const body = raw.replace(/[.\u3002\s]+$/, '');
  const words = body.toLowerCase().replace(/[^\p{L}\p{N}'’\s]/gu, ' ').replace(/’/g, '\'').split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  if (voiceIsStopCommand(raw) || VOICE_COMPLETE_SHORT.has(words.join(' '))) return false;
  const last = words[words.length - 1].replace(/^'+|'+$/g, '');
  if (VOICE_JOINING_WORDS.has(last) || (words.length >= 2 && VOICE_JOINING_PHRASES.includes(words.slice(-2).join(' ')))) return true;
  if (VOICE_WEAK_JOINING_WORDS.has(last) && !/[.\u3002]['")\]]*$/.test(raw)) return true;                         // weak: only without a full stop
  return words.length <= 2 && !/[.\u3002]["')\]]*$/.test(raw);                                        // one or two words and no full stop
}
function voicePickLocalVoice(voices, lang) {
  const pre = String(lang || 'en').toLowerCase();
  const local = Array.from(voices || []).filter(v => v && v.localService === true && String(v.lang || '').toLowerCase().startsWith(pre));
  return local.find(v => v.default === true) || local[0] || null;
}
async function voiceWaitLocalVoice(synth, lang, waitMs = 1000) {
  if (!synth || typeof synth.getVoices !== 'function') return null;
  let list = synth.getVoices() || [];
  if (!list.length && typeof synth.addEventListener === 'function') {
    list = await new Promise((resolve) => {
      let done = false, timer = null;
      const fin = () => {
        if (done) return;
        done = true; clearTimeout(timer);
        try { synth.removeEventListener('voiceschanged', fin); } catch { /* gone */ }
        resolve(synth.getVoices() || []);
      };
      timer = setTimeout(fin, waitMs);
      synth.addEventListener('voiceschanged', fin);
    });
  }
  return voicePickLocalVoice(list, lang);
}
function voiceMicGuard() {
  const g = { pending: false, gen: 0 };
  g.begin = () => { if (g.pending) return -1; g.pending = true; return g.gen; };
  g.cancel = () => { g.gen++; };
  g.fail = () => { g.pending = false; };
  g.settle = (token, mic) => {
    g.pending = false;
    if (token === g.gen) return true;
    try { if (mic && mic.close) mic.close(); } catch { /* already closed */ }
    return false;
  };
  return g;
}
// The test sound of the 'Car or Bluetooth check': a 120 ms linear sweep from 500 Hz to 3000 Hz (inside narrowband car audio, 300-3400 Hz),
// Hann-windowed so it does not click, peak 0.5.
function voiceCarChirp(rate) {
  const r = Number(rate) > 0 ? Number(rate) : 16000, n = Math.max(2, Math.round(r * 0.12)), dur = n / r, f0 = 500, f1 = 3000;
  const out = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const t = i / r, phase = 2 * Math.PI * (f0 * t + (f1 - f0) * t * t / (2 * dur));
    out[i] = Math.sin(phase) * 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
    peak = Math.max(peak, Math.abs(out[i]));
  }
  if (peak > 0) for (let i = 0; i < n; i++) out[i] = out[i] * 0.5 / peak;
  return out;
}
// Where does the test sound come back? ref = the chirp, rec = microphone samples that start when the chirp was scheduled to start, both at
// `rate`. Searches the lags 0..opts.maxDelayMs (default 1500) for the peak of the NORMALISED cross-correlation (divided by
// sqrt(energy of ref x energy of the recorded window)): a coarse pass over every few samples (so 48 kHz input stays fast), then the exact
// values around the best one. -> { delayMs, echoDb, confidence }: confidence is the normalised peak (0..1), delayMs the lag in ms (null when
// confidence < 0.3: no echo found), echoDb the RMS level of the recorded window at that lag (-Infinity for silence).
function voiceEchoAnalysis(ref, rec, rate, opts) {
  const o = opts || {}, none = { delayMs: null, echoDb: -Infinity, confidence: 0 };
  const n = ref ? ref.length : 0, m = rec ? rec.length : 0;
  if (!(n > 0) || !(Number(rate) > 0)) return none;
  const maxMs = Number.isFinite(Number(o.maxDelayMs)) && Number(o.maxDelayMs) >= 0 ? Number(o.maxDelayMs) : 1500;
  const maxLag = Math.min(Math.floor(maxMs * rate / 1000), m - n);
  if (maxLag < 0) return none;
  let eref = 0;
  for (let i = 0; i < n; i++) eref += ref[i] * ref[i];
  if (!(eref > 0)) return none;
  const pre = new Float64Array(m + 1);   // running sums of rec squared: the energy of any window in O(1)
  for (let i = 0; i < m; i++) pre[i + 1] = pre[i] + rec[i] * rec[i];
  const energy = (lag) => pre[lag + n] - pre[lag];
  const step = Math.max(1, Math.round(rate / 12000));   // 48 kHz: every 4th sample; 16 kHz and 8 kHz: every sample
  const cols = Math.ceil(n / step), refD = new Float32Array(cols);
  for (let j = 0; j < cols; j++) refD[j] = ref[j * step];
  let bestLag = 0, best = -Infinity;
  for (let lag = 0; lag <= maxLag; lag += step) {
    const e = energy(lag);
    if (!(e > 0)) continue;
    let s = 0;
    for (let j = 0; j < cols; j++) s += refD[j] * rec[lag + j * step];
    const score = s * step / Math.sqrt(eref * e);
    if (score > best) { best = score; bestLag = lag; }
  }
  let conf = 0;
  const lo = Math.max(0, bestLag - Math.max(4, step)), hi = Math.min(maxLag, bestLag + Math.max(4, step));
  for (let lag = lo; lag <= hi; lag++) {
    const e = energy(lag);
    if (!(e > 0)) continue;
    let s = 0;
    for (let i = 0; i < n; i++) s += ref[i] * rec[lag + i];
    const score = s / Math.sqrt(eref * e);
    if (score > conf) { conf = score; bestLag = lag; }
  }
  conf = Math.max(0, Math.min(1, conf));
  const rms = Math.sqrt(Math.max(0, energy(bestLag)) / n);
  const echoDb = rms > 0 ? Math.round(20 * Math.log10(rms) * 10) / 10 : -Infinity;
  return { delayMs: conf < 0.3 ? null : Math.round(bestLag / rate * 1000), echoDb, confidence: conf, lag: bestLag };   // lag: the same in samples (exact)
}
function voiceEchoHoldLabel(ms) { return ms === 0 ? 'off' : (ms / 1000) + ' s'; }   // 'off', '0.6 s', '1 s', '1.5 s'
function voiceCarMedian(list) {
  const a = list.slice().sort((x, y) => x - y), k = a.length >> 1;
  return a.length % 2 ? a[k] : (a[k - 1] + a[k]) / 2;
}
// What the car test decides. analyses = voiceEchoAnalysis results (usually 3), current = { echoHold, interruptSensitivity }. The sound was heard
// when at least two analyses found an echo. Then the Echo guard becomes the smallest hold (0 is not a candidate) of at least the median delay
// + 300 ms (else the longest), and a loud echo lowers the interrupt sensitivity (never raises it): echo above -30 dB: at most 30; above -45 dB: at most 40.
// -> { echoHold, interruptSensitivity, delayMs, echoDb, heard, line } (line: what is said and shown).
function voiceCarCheckResult(analyses, current) {
  const cur = current || {};
  const curHold = voiceEchoHoldOk(cur.echoHold) ? cur.echoHold : 600;
  const curSens = Number.isFinite(Number(cur.interruptSensitivity)) ? Number(cur.interruptSensitivity) : 50;
  const found = Array.from(analyses || []).filter(a => a && typeof a === 'object' && a.delayMs !== null && Number.isFinite(Number(a.delayMs)));
  if (found.length < 2) {
    return { echoHold: curHold, interruptSensitivity: curSens, delayMs: null, echoDb: null, heard: false,
      line: 'No echo of the test sound reached the microphone. Echo guard stays at ' + voiceEchoHoldLabel(curHold) + '.' };
  }
  const delayMs = Math.round(voiceCarMedian(found.map(a => Number(a.delayMs))));
  const echoDb = Math.round(voiceCarMedian(found.map(a => (Number.isNaN(Number(a.echoDb)) ? -Infinity : Number(a.echoDb)))) * 10) / 10;
  const echoHold = VOICE_ECHO_HOLDS.filter(h => h > 0).find(h => h >= delayMs + 300) || 1500;
  const interruptSensitivity = echoDb > -30 ? Math.min(curSens, 30) : echoDb > -45 ? Math.min(curSens, 40) : curSens;
  const lowered = interruptSensitivity < curSens;
  return { echoHold, interruptSensitivity, delayMs, echoDb, heard: true,
    line: 'The echo comes back after ' + delayMs + ' ms. Echo guard set to ' + voiceEchoHoldLabel(echoHold) + (lowered ? ', interrupt sensitivity lowered to ' + interruptSensitivity + '.' : '.') };
}
// The Car or Bluetooth check plays the chirp three times, VOICE_CAR_AT seconds after the start, and records until VOICE_CAR_END. The chirps are 1.5 s
// apart and the search for an echo stops at VOICE_CAR_MAX_DELAY_MS (1.2 s), so the window of one chirp never holds the echo of the next.
const VOICE_CAR_AT = [0.5, 2.0, 3.5], VOICE_CAR_END = 5.2, VOICE_CAR_MAX_DELAY_MS = 1200;
// The analysis of one check recording. mic = the microphone samples and ref = a copy of the chirp (silence elsewhere) from the SAME buffers of the SAME
// audio processor, so both share one clock and index i of one is the same instant as index i of the other. The chirp onsets are found in ref
// (confidence > 0.9, in samples): the first in a window shorter than the spacing (so it can only be the first chirp), each next one within
// +-200 ms of where the spacing puts it. Then for each onset the microphone slice [onset, onset + VOICE_CAR_MAX_DELAY_MS + chirp length] is
// analysed. -> always VOICE_CAR_AT.length voiceEchoAnalysis results; a chirp whose onset was not found gives { delayMs: null, echoDb: -Infinity, confidence: 0 }.
function voiceCarAnalyse(mic, ref, chirp, rate) {
  const count = VOICE_CAR_AT.length, none = () => ({ delayMs: null, echoDb: -Infinity, confidence: 0 }), out = [];
  const n = chirp ? chirp.length : 0, r = Number(rate);
  const onsets = [];   // null where a chirp was not found
  if (ref && n > 0 && r > 0) {
    const firstMs = Math.max(200, ((VOICE_CAR_AT[1] - VOICE_CAR_AT[0]) || 1.5) * 1000 - 100);
    const a0 = voiceEchoAnalysis(chirp, ref, r, { maxDelayMs: firstMs });
    let prev = a0.delayMs !== null && a0.confidence > 0.9 ? a0.lag : null;
    onsets.push(prev);
    for (let i = 1; i < count; i++) {
      if (prev === null) { onsets.push(null); continue; }
      const from = Math.max(0, prev + Math.round((VOICE_CAR_AT[i] - VOICE_CAR_AT[i - 1]) * r) - Math.round(0.2 * r));
      const a = voiceEchoAnalysis(chirp, ref.subarray(from), r, { maxDelayMs: 400 });
      prev = a.delayMs !== null && a.confidence > 0.9 ? from + a.lag : null;
      onsets.push(prev);
    }
  }
  const span = Math.round(VOICE_CAR_MAX_DELAY_MS / 1000 * r) + n;
  for (let i = 0; i < count; i++) {
    if (i >= onsets.length || onsets[i] === null || !mic) { out.push(none()); continue; }
    out.push(voiceEchoAnalysis(chirp, mic.subarray(onsets[i], onsets[i] + span), r, { maxDelayMs: VOICE_CAR_MAX_DELAY_MS }));
  }
  return out;
}
// A looping WAV that keeps Chrome for Android holding full audio focus (other apps' music stays paused) without a sound anyone hears.
// Chrome counts a stream as playing only at or above -72.25 dBFS of power (services/audio kSilenceThresholdDBFS); below that it treats the tab
// as silent and the music app takes the audio back within a second. White noise loud enough for that (-60 dBFS) is a hiss on a phone
// speaker; noise below it (+/-1, about -90 dBFS) let the music resume. So: a 20 Hz tone at -60 dBFS. Chrome measures it before the phone's own
// speaker processing, so it counts; it is far below hearing at 20 Hz, and a phone speaker cannot play it. Whole cycles per loop, so the loop has no click.
const VOICE_FOCUS_HZ = 20, VOICE_FOCUS_DBFS = -60;
function voiceFocusWav(seconds = 6, sampleRate = 8000) {
  const cycles = Math.max(1, Math.round(seconds * VOICE_FOCUS_HZ));
  const n = Math.max(1, Math.round(cycles * sampleRate / VOICE_FOCUS_HZ)), bytes = n * 2;
  const out = new Uint8Array(44 + bytes), dv = new DataView(out.buffer);
  const tag = (o, s) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  tag(0, 'RIFF'); dv.setUint32(4, 36 + bytes, true); tag(8, 'WAVE'); tag(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); tag(36, 'data'); dv.setUint32(40, bytes, true);
  const peak = 32767 * Math.pow(10, VOICE_FOCUS_DBFS / 20) * Math.SQRT2;   // RMS of a sine = peak / sqrt(2)
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(peak * Math.sin(2 * Math.PI * cycles * i / n)), true);
  return out;
}
// A hidden looping <audio> element playing that tone for the length of a call, so other apps pause instead of just ducking. start() must run inside the user's tap.
function voiceCreateAudioFocus(opts) {
  const o = opts || {};
  const doc = o.doc, urlApi = o.URL, BlobCtor = o.Blob;
  let el = null, src = null, running = false, gen = 0;   // gen: a play() of an earlier start never changes a later one's state
  function make() {
    if (el) return el;
    if (!doc || typeof doc.createElement !== 'function') return null;
    if (!src) {
      if (!urlApi || typeof urlApi.createObjectURL !== 'function' || typeof BlobCtor !== 'function') return null;
      src = urlApi.createObjectURL(new BlobCtor([voiceFocusWav()], { type: 'audio/wav' }));
    }
    const a = doc.createElement('audio');
    if (!a) return null;
    a.loop = true; a.preload = 'auto'; a.playsInline = true;
    if (typeof a.setAttribute === 'function') { a.setAttribute('playsinline', ''); a.setAttribute('aria-hidden', 'true'); }
    a.muted = false; a.volume = 1;
    if (a.style) a.style.display = 'none';
    a.src = src;
    if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(a);
    el = a;
    return el;
  }
  return {
    start() {
      if (running) return Promise.resolve(true);
      try {
        const a = make();
        if (!a || typeof a.play !== 'function') return Promise.resolve(false);
        const my = ++gen;
        const p = a.play();
        running = true;
        return Promise.resolve(p).then(() => my === gen, () => { if (my === gen) running = false; return false; });
      } catch { running = false; return Promise.resolve(false); }
    },
    stop() {
      gen++;
      running = false;
      if (!el) return;
      try { if (typeof el.pause === 'function') el.pause(); } catch {}
      try { el.currentTime = 0; } catch {}
    },
    get running() { return running; },
  };
}
// Loudness boost for call replies (dB): the speech engine leaves headroom, and Android's call mode lowers the output further.
const VOICE_LOUDNESS = { normal: 0, louder: 9, loudest: 14 };
// The same levels when the hub already sent the voice normalised to -16 dBFS (header X-Voice-Normalized: 1): less boost is needed.
const VOICE_LOUDNESS_NORMALIZED = { normal: 0, louder: 4, loudest: 8 };
function voiceLoudnessDb(name, normalized) {
  const t = normalized ? VOICE_LOUDNESS_NORMALIZED : VOICE_LOUDNESS;
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(t, name) ? t[name] : t.louder;
}
// Which output a call's sound goes to, from the open microphone's label (the output follows the input route during a call): 'bluetooth' for
// a Bluetooth headset, hands-free or car input, else 'speaker' (the phone or computer speaker; a wired headset counts as speaker). Android's
// Chrome names inputs "Bluetooth headset", "Speakerphone", "Wired headset", "Headset earpiece", "USB audio".
function voiceOutputKind(label) {
  return typeof label === 'string' && /bluetooth|hands[- ]?free|\bhfp\b|airpods|\bcar\b|car audio/i.test(label) ? 'bluetooth' : 'speaker';
}
// The loudness level name for an output kind: the speaker pref, or the Bluetooth / car pref.
function voiceLoudnessFor(prefs, kind) {
  const p = prefs && typeof prefs === 'object' ? prefs : {};
  const v = kind === 'bluetooth' ? p.loudnessBt : p.loudness;
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(VOICE_LOUDNESS, v) ? v : (kind === 'bluetooth' ? 'normal' : 'louder');
}
// The output ceiling: no sample leaves the call chain louder than this (-1 dBFS).
const VOICE_CEILING = Math.pow(10, -1 / 20);
// The compressor's automatic makeup gain at threshold -3 dB, ratio 20, knee 0 is (3 - 3/20) * 0.6 = 1.71 dB; the trim takes it back off,
// so speech below the threshold plays at exactly the chosen loudness. (At -6 dB the compressor held speech near -18.5 dBFS with peaks
// near -4 and left the headroom to the ceiling unused; the curve below is what guarantees the ceiling.)
const VOICE_LIMIT_THRESHOLD_DB = -3;
const VOICE_LIMIT_TRIM_DB = -1.71;
// A fixed safety curve after the compressor: straight up to 0.7 (-3.1 dBFS), then a smooth bend that never reaches the ceiling,
// even for inputs past full scale (a WaveShaper holds its last value there). This is what makes the limit hard: the compressor
// alone lets the first milliseconds of a peak through.
function voiceCeilingCurve(n) {
  const len = Math.max(3, n | 0), k = 0.7, room = VOICE_CEILING - k;
  const curve = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const x = (i / (len - 1)) * 2 - 1, a = Math.abs(x);
    const y = a <= k ? a : k + room * Math.tanh((a - k) / room);
    curve[i] = x < 0 ? -y : y;
  }
  return curve;
}
// One chain per AudioContext: gain -> compressor -> trim -> ceiling curve -> analyser -> destination; the thinking sound enters
// through its own gain (thinkInput) in front of `gain`, held at the level it gets with a normalised voice (never above it). Returns null when the context cannot build it.
function voiceCreateLoudness(ctx) {
  if (!ctx) return null;
  try { if (ctx.__voiceLoudness) return ctx.__voiceLoudness; } catch {}
  if (typeof ctx.createGain !== 'function' || typeof ctx.createDynamicsCompressor !== 'function') return null;
  let gain, comp, trim, shaper = null, an = null, db = voiceLoudnessDb('louder'), buf = null, think = null;
  try {
    gain = ctx.createGain();
    comp = ctx.createDynamicsCompressor();
    const set = (prm, v) => { try { if (prm && typeof prm === 'object') prm.value = v; } catch {} };
    set(comp.threshold, VOICE_LIMIT_THRESHOLD_DB); set(comp.knee, 0); set(comp.ratio, 20); set(comp.attack, 0.001); set(comp.release, 0.1);
    trim = ctx.createGain();
    set(trim.gain, Math.pow(10, VOICE_LIMIT_TRIM_DB / 20));
    if (typeof ctx.createWaveShaper === 'function') {
      try { shaper = ctx.createWaveShaper(); shaper.curve = voiceCeilingCurve(4097); shaper.oversample = 'none'; } catch { shaper = null; }
    }
    if (typeof ctx.createAnalyser === 'function') { try { an = ctx.createAnalyser(); an.fftSize = 2048; } catch { an = null; } }
    gain.connect(comp);
    comp.connect(trim);
    let last = trim;
    if (shaper) { last.connect(shaper); last = shaper; }
    if (an) { last.connect(an); an.connect(ctx.destination); } else last.connect(ctx.destination);
    try { think = ctx.createGain(); think.connect(gain); } catch { think = null; }   // the thinking sound's input
  } catch { return null; }
  let levelName = 'louder', normalized = false;
  // The thinking sound is set for a voice sent already normalised (X-Voice-Normalized): until a reply says so, the chain boosts as for
  // an unknown voice, and its input is trimmed back to the normalised boost (a trim, never a boost).
  const apply = () => { db = voiceLoudnessDb(levelName, normalized); try { gain.gain.value = Math.pow(10, db / 20); } catch {} try { if (think) think.gain.value = Math.pow(10, Math.min(0, voiceLoudnessDb(levelName, true) - db) / 20); } catch {} };
  apply();
  const chain = {
    input: gain,
    thinkInput: think || gain,
    setLevel(name) { levelName = name; apply(); },
    setNormalized(flag) { normalized = !!flag; apply(); },
    get normalized() { return normalized; },
    get gainDb() { return db; },
    meter() {
      try {
        if (!an || typeof an.getFloatTimeDomainData !== 'function') return null;
        if (!buf || buf.length !== (an.fftSize || 2048)) buf = new Float32Array(an.fftSize || 2048);
        an.getFloatTimeDomainData(buf);
        let sum = 0, peak = 0;
        for (let i = 0; i < buf.length; i++) { const v = buf[i]; sum += v * v; const a = Math.abs(v); if (a > peak) peak = a; }
        const toDb = (x) => (x > 0 ? Math.max(-120, 20 * Math.log10(x)) : -120);
        return { rmsDb: toDb(Math.sqrt(sum / buf.length)), peakDb: toDb(peak) };
      } catch { return null; }
    },
  };
  try { ctx.__voiceLoudness = chain; } catch {}
  return chain;
}
// The press button of a Tap to talk call (el: the mic button, the display's Talk slot). getCall() -> the call controller (talk(on)). Pointer events: a press
// on the button starts listening (talk(true)); let go after VOICE_PRESS_HOLD_MS or more = hold to talk, release sends (talk(false)); a shorter tap keeps listening;
// a tap while listening sends on its release. The click after a pointer sequence is swallowed. Enter / Space toggle (no auto-repeat). The page calls
// handle.paint(on) from the call's ui.press(on): aria-pressed (listening or not), the title and the visible text ("Tap to talk" / "Tap to send") follow it; the aria-label stays "Talk".
// opts: now(), cls (pressed style, default 'rec'), text (also set textContent), off() (true: the button is doing something else, e.g. the call display's "Try the microphone
// again": the press handlers do nothing). A pointer sequence that is cancelled or loses its capture ends the press it opened (and sends), whatever its length;
// a pointerdown that finds a sequence of the same pointer that never ended, or one older than VOICE_PRESS_STALE_MS whose pointer no longer has capture, starts over. handle.el is the button.
const VOICE_PRESS_HOLD_MS = 400;
const VOICE_PRESS_STALE_MS = 10000;
const VOICE_PRESS_LABELS = ['Tap to talk', 'Tap to send'];
function voicePressButton(el, getCall, opts) {
  const o = opts || {};
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const cls = typeof o.cls === 'string' ? o.cls : 'rec';
  const bornAt = now();   // the button is often made inside the very tap that starts the call: that tap's own click is not a press

  let painted = false;   // the visible state (ui.press), not the requested one: a press requested during the previous press's tail is shown only when admitted
  let began = false, downId, downAt = 0, requestedAtDown = false;
  let swallowUntil = -Infinity, keyDown = false, keyClickUntil = -Infinity;

  function quiet(fn) {
    try { return fn(); } catch { return undefined; }
  }
  const off = () => typeof o.off === 'function' && quiet(() => o.off()) === true;
  const stop = e => quiet(() => e?.preventDefault?.());
  const isToggleKey = e => ['Enter', ' ', 'Spacebar'].includes(e?.key);

  // A toggle asks the call (call.pressing: the requested state, call.talk), never the painted state.
  function toggle() {
    quiet(() => {
      const call = getCall();
      if (call) call.talk(!call.pressing);
    });
  }

  quiet(() => el.setAttribute('aria-label', 'Talk'));

  function paint(on) {
    painted = !!on;
    const label = VOICE_PRESS_LABELS[painted ? 1 : 0];
    quiet(() => el.setAttribute('aria-pressed', String(painted)));
    quiet(() => el.setAttribute('title', label));
    if (o.text) quiet(() => { el.textContent = label; });
    if (cls) quiet(() => el.classList?.toggle(cls, painted));
  }

  function onDown(e) {
    if (off()) return;
    if (e?.pointerType === 'mouse' && typeof e.button === 'number' && e.button !== 0) return;
    stop(e);

    const id = e?.pointerId;
    const t = now();
    // a second finger on a press that is under way is ignored; a sequence that never ended (no pointerup, no cancel) starts over when it is of the same pointer, or older than VOICE_PRESS_STALE_MS
    // and its pointer no longer has capture (a long legitimate hold keeps its capture: a second finger cannot take it over)
    if (began) {
      const samePointer = id !== undefined && id === downId;
      const stale = t - downAt > VOICE_PRESS_STALE_MS;
      if (!samePointer && (!stale || quiet(() => el.hasPointerCapture?.(downId)))) return;
    }

    const call = quiet(getCall);
    if (!call) return;
    requestedAtDown = call.pressing === true;
    began = true;
    downId = id;
    downAt = t;
    swallowUntil = Infinity;
    if (id !== undefined) quiet(() => el.setPointerCapture?.(id));
    if (!requestedAtDown) quiet(() => call.talk(true));
  }

  // Only the pointer that opened the press can end it: the release, cancel or lost capture of a second finger changes nothing.
  function finishPointer(e, cancelled) {
    if (!began || e?.pointerId !== downId) return;
    const t = now();
    began = false;
    downId = undefined;
    swallowUntil = t + 700;
    stop(e);
    // cancelled (pointercancel, lostpointercapture): the press ends now, whatever its length
    if (cancelled || requestedAtDown || t - downAt >= VOICE_PRESS_HOLD_MS) {
      quiet(() => getCall()?.talk(false));
    }
  }

  function onClick(e) {
    if (off()) return;
    stop(e);
    if (began) return;   // a secondary click cannot consume the owner's swallow flag
    const t = now();
    if (t - bornAt < 700 || t <= swallowUntil) {
      swallowUntil = -Infinity;
      return;
    }
    if (keyDown || t <= keyClickUntil) {
      keyClickUntil = -Infinity;
      return;
    }
    toggle();   // a click from nothing we saw (assistive technology): a toggle
  }

  function onKeyDown(e) {
    if (!isToggleKey(e) || off()) return;
    stop(e);
    if (e.repeat || keyDown) return;
    keyDown = true;
    keyClickUntil = now() + 700;
    toggle();
  }

  function onKeyUp(e) {
    if (!isToggleKey(e) || !keyDown) return;
    stop(e);
    keyDown = false;
    // Space can produce its click on release, even after a long hold.
    keyClickUntil = now() + 700;
  }

  const listeners = [
    ['pointerdown', onDown],
    ['pointerup', e => finishPointer(e, false)],
    ['pointercancel', e => finishPointer(e, true)],
    ['lostpointercapture', e => finishPointer(e, true)],
    ['click', onClick],
    ['keydown', onKeyDown],
    ['keyup', onKeyUp],
  ];
  for (const [name, fn] of listeners) el.addEventListener(name, fn);
  return {
    el,
    paint,
    get pressing() { return painted; }, // Existing handle API reports the visible state.
    detach() {
      for (const [name, fn] of listeners) quiet(() => el.removeEventListener(name, fn));
    },
  };
}

// The one "Getting voice ready" sentence of the first press (desktop, phone and Simple mode): the size in words when it is
// known (bytesTotal, else downloadBytes; a value that rounds to 1000 MB reads 1.0 GB), no percentage. st may be null.
function voiceGettingReadyText(st) {
  const bytes = Number(st && (st.bytesTotal || st.downloadBytes)) || 0;
  const mb = bytes >= 1e6 ? Math.round(bytes / 1e6) : null;   // a value that rounds to 1000 MB reads 1.0 GB
  const size = mb !== null && mb >= 1000 ? ` (about ${(mb / 1000).toFixed(1)} GB)` : mb !== null ? ` (about ${mb} MB)` : '';
  return `Getting voice ready: downloading the speech engines${size}. It takes a few minutes.`;
}
// The short words of the getting-ready button and of a press on it. The percentage is a whole number 0..99 (never 100: at 100 voice is
// ready and the normal button is back) and only while the progress is known and the setup has not failed; st may be null.
function voiceStillReadyText(st) {
  const p = st && !st.ready && !st.failed && !st.error && st.progress !== null && st.progress !== undefined && st.progress !== '' ? Number(st.progress) : NaN;
  const pct = Number.isFinite(p) ? Math.max(0, Math.min(99, Math.round(p * 100))) : null;
  return pct === null ? 'Still getting voice ready.' : `Still getting voice ready (${pct}%).`;
}
function voiceGettingReadyLabel(st) {
  const p = st && !st.ready && !st.failed && !st.error && st.progress !== null && st.progress !== undefined && st.progress !== '' ? Number(st.progress) : NaN;
  const pct = Number.isFinite(p) ? Math.max(0, Math.min(99, Math.round(p * 100))) : null;
  return pct === null ? 'Getting voice ready' : `Getting voice ready, ${pct}%`;
}
// ── voice helpers (end) ──

if (typeof module !== 'undefined' && module.exports) module.exports = { voiceMicTroubleText, voiceMicTroubleDetail, VOICE_STORE_KEY, voiceSpeechText, voiceSentences, voiceResample, voiceEncodeWav, voiceDecodeWav, voiceLevelDb,
  voiceGainFromSlider, voiceSliderFromGain, voiceMeterPercent, voiceCleanSpeed, voiceSpeedLabel, VOICE_END_PAUSES, voiceLoadPrefs, voiceSavePrefs, voiceIsStopCommand,
  voicePressButton, VOICE_PRESS_HOLD_MS, voicePickLocalVoice, voiceWaitLocalVoice, voiceMicGuard, voiceSoundsUnfinished, VOICE_CONTINUE_WAITS, voiceCleanPrefs,
  VOICE_ECHO_HOLDS, voiceCarChirp, voiceEchoAnalysis, voiceCarCheckResult, VOICE_CAR_AT, VOICE_CAR_END, VOICE_CAR_MAX_DELAY_MS, voiceCarAnalyse,
  VOICE_WAKE_QUIET_MS, voiceCleanWakePhrase, voiceWakeForAgent, voiceWakeMatch, voiceIsSleepCommand, voiceFocusWav, voiceCreateAudioFocus,
  VOICE_LOUDNESS, VOICE_LOUDNESS_NORMALIZED, voiceLoudnessDb, voiceCreateLoudness, voiceOutputKind, voiceLoudnessFor, VOICE_CEILING, VOICE_LIMIT_THRESHOLD_DB, VOICE_LIMIT_TRIM_DB, voiceCeilingCurve,
  VOICE_DEFAULT_PREFS, VOICE_AGENT_DEFAULT_KEYS, VOICE_PRESETS, voiceCleanAgentDefaults, voiceMarkChosen, voiceEffectivePrefs, VOICE_CHOSEN_KEYS, voiceInstallDefaults, voiceDetailsChosen,
  voiceIsIOSNav, voiceIsAndroidNav, VOICE_ECHO_HOLD_IOS, voiceEchoHoldOk, voiceEchoChoices, VOICE_DEVICE_DEFAULT_KEYS, voiceMarkDeviceSet, voiceDevicePrefs, voiceEchoHoldLabel,
  VOICE_DETAILS_NOTE, VOICE_NOTE_DETAILS_CALL, VOICE_NOTE_LIST, VOICE_NOTE_TABLE, VOICE_NOTE_CODE, VOICE_DETAILS_READ_WORDS, VOICE_HUB_CUES, VOICE_BACKGROUND_CUES, voicePathsToWords, voiceGettingReadyText, voiceStillReadyText, voiceGettingReadyLabel };
