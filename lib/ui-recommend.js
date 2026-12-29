/**
 * ui-recommend.js: the recommendation line every approval card shows, and the mark on the button it recommends. One file for
 * the desktop page, the phone page and Simple mode (same function, same words).
 *
 * The hub's payload (lib/recommend.js) is rec = { choice, label, why } or null / missing.
 *
 *   text(rec)             "Recommended: <label>. <why>" (no doubled full stop), or "No recommendation given"
 *   el(rec, doc)          div.mm-rec (role note): "Recommended:" in bold, then the label and the why; or div.mm-rec.mm-rec-none
 *                         "No recommendation given". Built with textContent only: the payload's words are never markup.
 *   mark(buttons, rec)    the one button whose option value equals rec.choice gets class mm-recommended and
 *                         aria-description "Recommended"; the others get nothing. The value is the data-label (or data-value /
 *                         data-choice) the page already puts on its buttons, else the button's trimmed text. Returns the marked
 *                         button or null.
 *   WHY_MAX               200: a longer why is cut at a word boundary with an ellipsis
 *
 * It adds its own small <style id="mm-rec-style"> once (line and button mark use the page's --accent with a fallback), so no
 * page CSS is needed. Browser: window.hubRecommend. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubRecommend = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const WHY_MAX = 200;
  const NONE = 'No recommendation given';
  const STYLE_ID = 'mm-rec-style';
  const CSS = [
    '.mm-rec { margin: 8px 0; padding: 4px 0 4px 10px; border-left: 3px solid var(--accent, #3D7BFF); font-size: 0.92em; line-height: 1.4; color: var(--text-dim, #9CA3AF); overflow-wrap: anywhere; }',
    '.mm-rec.mm-rec-none { border-left-color: transparent; opacity: 0.7; }',
    '.mm-rec strong { font-weight: 700; color: var(--text, #F3F4F6); }',
    '.mm-recommended { outline: 2px solid var(--accent, #3D7BFF); outline-offset: 1px; font-weight: 700; }',
  ].join('\n');

  function cleanWhy(v) {
    const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    if (s.length <= WHY_MAX) return s;
    const room = s.slice(0, WHY_MAX - 1);
    const sp = room.lastIndexOf(' ');
    return (sp > WHY_MAX * 0.5 ? room.slice(0, sp) : room).replace(/[\s.,;:!?-]+$/, '') + '…';
  }
  /** The usable parts of a recommendation, or null (no choice or no words to show). */
  function parts(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const choice = typeof rec.choice === 'string' ? rec.choice.trim() : '';
    const label = (typeof rec.label === 'string' && rec.label.trim()) || choice;
    if (!choice || !label) return null;
    return { choice, label, why: cleanWhy(rec.why) };
  }
  /** "<label>. <why>" with no doubled full stop. */
  function body(p) {
    const head = /[.!?…]$/.test(p.label) ? p.label : p.label + '.';
    return p.why ? head + ' ' + p.why : head;
  }
  /** "Recommended:" or, when the payload names who advised (rec.by, a short name), "Recommended by <by>:". */
  function lead(rec) {
    const by = rec && typeof rec.by === 'string' ? rec.by.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    return by ? 'Recommended by ' + by + ':' : 'Recommended:';
  }
  function text(rec) {
    const p = parts(rec);
    return p ? lead(rec) + ' ' + body(p) : NONE;
  }
  function ensureStyle(doc) {
    try {
      if (!doc || typeof doc.createElement !== 'function') return;
      if (typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ID)) return;
      const host = doc.head || doc.documentElement;
      if (!host || typeof host.appendChild !== 'function') return;
      const st = doc.createElement('style');
      st.id = STYLE_ID;
      st.textContent = CSS;
      host.appendChild(st);
    } catch { /* the line still reads without the style */ }
  }
  function el(rec, doc) {
    const d = doc || (rootWin && rootWin.document) || null;
    if (!d || typeof d.createElement !== 'function') return null;
    ensureStyle(d);
    const p = parts(rec);
    const box = d.createElement('div');
    box.setAttribute('role', 'note');
    if (!p) {
      box.className = 'mm-rec mm-rec-none';
      box.textContent = NONE;
      return box;
    }
    box.className = 'mm-rec';
    const b = d.createElement('strong');
    b.textContent = lead(rec);
    box.appendChild(b);
    box.appendChild(d.createTextNode(' ' + body(p)));
    return box;
  }
  function valueOf(btn) {
    if (!btn) return '';
    const get = (n) => (typeof btn.getAttribute === 'function' ? btn.getAttribute(n) : null);
    for (const n of ['data-label', 'data-value', 'data-choice']) {
      const v = get(n);
      if (v != null && String(v).trim()) return String(v).trim();
    }
    return String(btn.textContent == null ? '' : btn.textContent).trim();
  }
  function mark(buttons, rec) {
    const p = parts(rec);
    const list = !buttons ? [] : (typeof buttons.length === 'number' ? Array.prototype.slice.call(buttons) : [buttons]);
    const want = p ? p.choice.toLowerCase() : null;
    let hit = null;
    for (const btn of list) {
      if (!btn) continue;
      const on = want !== null && !hit && valueOf(btn).toLowerCase() === want;
      if (on) {
        hit = btn;
        if (btn.classList) btn.classList.add('mm-recommended');
        btn.setAttribute('aria-description', 'Recommended');
      } else {
        if (btn.classList) btn.classList.remove('mm-recommended');
        if (typeof btn.removeAttribute === 'function') btn.removeAttribute('aria-description');
      }
    }
    return hit;
  }
  /** The default words of the hub-made cards (one place, so both pages read the same). */
  const DEFAULTS = {
    teamOffer: { choice: 'Show me the proposal', why: 'It only shows the plan; nothing changes until you approve it.' },
    searchOffer: { choice: 'Add a search service', why: "Without one, agents' web searches come back thin or empty." },
    teamCard: { choice: 'Create these agents', why: 'Each helper only uses a model when you give it work, and you can remove any of them later.' },
    modelOffer: { choice: 'Switch', why: "The suggested model suits this agent's work better." },
    modelGroups: { choice: 'Upgrade all agents', why: 'The newer model does the same work better.' },
    // Desktop confirms (app.js confirmCard / hubConfirm): { choice: 'yes' | 'no' (the button that is marked), why }.
    signOutAll: { choice: 'no', why: 'Every device, including this one, signs out; you sign in again here.' },
    backupDeleteOld: { choice: 'no', why: 'Deleting backups made with the old key cannot be undone.' },
    backupBusy: { choice: 'no', why: 'A backup made now can catch files halfway; waiting a few minutes gives a clean one.' },
    backupRunHistory: { choice: 'no', why: 'It may already have run before the restore; running it again could repeat it.' },
    restartBusyJobs: { choice: 'no', why: 'Those jobs stop; wait for them to finish if you can.' },
    restartNow: { choice: 'no', why: 'Saved chats and memory are kept, but work in progress is interrupted.' },
    fileDelete: { choice: 'no', why: 'A deleted file cannot be recovered.' },
    fileReplace: { choice: 'no', why: 'Replacing overwrites the old file.' },
    jobStop: { choice: 'no', why: 'Stopping ends the job now.' },
    taskDelete: { choice: 'no', why: 'The task and its history are gone for good.' },
    taskCancel: { choice: 'no', why: 'A cancelled task never runs again.' },
    taskRunNow: { choice: 'yes', why: 'It runs one extra time and costs a model turn.' },
    taskAdopt: { choice: 'no', why: 'Only confirm tasks you made yourself: an agent treats a confirmed task as your own request.' },
    passkeyRemove: { choice: 'no', why: 'Removing it cannot be undone; older copies of the wallet still accept it.' },
    tradeAuthorize: { choice: 'no', why: 'It can place trades with your money; it cannot withdraw.' },
    walletOpen: { choice: 'no', why: 'An open wallet lets the agent pay anyone; a guarded one checks the address book.' },
    gitAside: { choice: 'yes', why: 'Your own file changes are set aside so the update can go through; they are not put back by themselves.' },
    updateBusy: { choice: 'no', why: 'Updating now cuts the working replies short; waiting a few minutes loses nothing.' },
    connectorDelete: { choice: 'no', why: 'Its stored secrets are deleted and cannot be restored.' },
    groupDelete: { choice: 'no', why: 'Connectors in it lose the group lock.' },
    teamLinesRemove: { choice: 'no', why: 'Agents stop reporting to those leads; the agents themselves stay.' },
    modelSwitchError: { choice: 'no', why: 'The test could not run, so the new model may not work for this agent.' },
    modelSwitchFailed: { choice: 'no', why: 'The test showed it may not work here; switch only if you know better.' },
    stopAll: { choice: 'no', why: 'Every running turn and research run stops until you press Resume.' },
    resumeAll: { choice: 'yes', why: 'Agents are idle until you resume; held tasks run one at a time, 30 seconds apart.' },
    newSession: { choice: 'no', why: 'The conversation history is cleared and cannot be brought back.' },
    settingDestination: { choice: 'no', why: 'Your keys and prompts will be sent to a different place.' },
    // The update card (app.js showUpdateCard): which of these applies is chosen from what the page knows.
    updateCardQuiet: { choice: 'now', why: 'Nobody is working right now, so an update will not cut anything short.' },
    updateCardBusy: { choice: 'later', why: 'Updating restarts the app and cuts short any reply in progress.' },
    updateCardSecurity: { choice: 'now', why: 'This update includes a security fix.' },
    updateCardBlocked: { choice: 'details', why: 'Your own changes need sorting out before this update can go in.' },
    // The resume popup after a restart (app.js showResumePopup).
    resumeAfterRestart: { choice: 'resume', why: 'The restart interrupted this work; resuming picks it up where it stopped.' },
    resumeNothing: { choice: 'dismiss', why: 'The agent that was working is no longer here, so there is nothing to pick up.' },
    // In-place boxes and agent-card questions (lib/ui-*.js). Boxes with two buttons: choice 'keep' (the safe button) or 'go';
    // questions asked through hubConfirm.yesNo: choice 'yes' | 'no'.
    linksOn: { choice: 'keep', why: 'Nothing is shared by default; turn links on only when you want to connect to another computer or a device.' },
    linksOff: { choice: 'keep', why: 'Turning links off stops every link at once; do it only if you want them all paused.' },
    linkRemove: { choice: 'keep', why: 'Removing is permanent: shared agents stop working and the link’s conversations are deleted; linking again means pairing again.' },
    linkRemoveEnded: { choice: 'go', why: 'The other side already ended this link, so it cannot work again; removing only cleans it up and deletes its conversations.' },
    planKeyStart: { choice: 'keep', why: 'Each reply on the key costs money; waiting for your plan to reset costs nothing.' },
    planKeyStop: { choice: 'keep', why: 'Until your plan resets, stopping the key leaves Claude agents with nothing to answer with.' },
    planSignOut: { choice: 'keep', why: 'Signing out stops every Claude agent here until you sign in again; only do it if you have another account to use.' },
    claudeSignOut: { choice: 'keep', why: 'Signing out stops every Claude agent here until someone signs in again.' },
    handOffStop: { choice: 'keep', why: 'Stop it only if it is stuck or no longer wanted; stopping ends the work now, and finished work and files are kept.' },
    taskStop: { choice: 'keep', why: 'Stop it only if it is stuck or no longer wanted; stopping ends the work now, and finished work and files are kept.' },
    discardChanges: { choice: 'keep', why: 'You have changes that are not saved yet; closing now loses them.' },
    twoFactorSkip: { choice: 'keep', why: 'A stolen or guessed password is then not enough to control your agents and keys.' },
    mailShared: { choice: 'keep', why: 'The agent has to sign in to its mailbox again after the switch; only switch if you want that.' },
    accessInherit: { choice: 'no', why: 'The inherited setting may allow more than the one you set for this agent.' },
    accessAllow: { choice: 'no', why: 'The agent will do this without asking you each time.' },
    accessAskFirst: { choice: 'no', why: 'The agent will be able to do this, asking you first each time.' },
    accessWriteFolder: { choice: 'no', why: 'The agent will be able to change and delete files in that folder.' },
    accessWritePaths: { choice: 'no', why: 'The agent will be able to change and delete files in those places.' },
    accessBoxOut: { choice: 'no', why: 'Outside a box its commands touch this computer directly; this also restarts its current session.' },
    accessBoxIn: { choice: 'yes', why: 'A box limits what its commands can touch; the only cost is that its current session restarts.' },
    accessHome: { choice: 'no', why: 'The agent could run commands on devices in your home that it can sign in to.' },
    accessBrowser: { choice: 'yes', why: 'Only if this agent needs to read web pages: the browser is sealed off from this computer, but the addresses it opens are seen on the internet.' },
    accessIsolateOn: { choice: 'yes', why: 'It will use only the internet and its own files; the cost is that its current session restarts.' },
    accessIsolateOff: { choice: 'no', why: 'The agent could then ask your other agents and use shared memory again; its session restarts.' },
    accessLockboxOff: { choice: 'no', why: 'With the lockbox off, nothing limits what its commands can touch.' },
    accessLockboxReport: { choice: 'no', why: 'The lockbox would only report what it would block; it would no longer block it.' },
    accessLockboxEnv: { choice: 'no', why: 'Its commands will be able to read those variables, which may hold secrets.' },
    accessLockboxClients: { choice: 'no', why: 'Keep it off: while the temporary pass lasts, this agent\'s commands can use your Claude or Codex plan.' },
    accessAllowance: { choice: 'no', why: 'This lets the agent do more on its own, without asking you first.' },
    agentCloudEngine: { choice: 'no', why: 'A cloud engine sends this agent’s conversation off this computer.' },
    agentRename: { choice: 'yes', why: 'It only renames the agent’s folder, conversation file and settings entry; nothing is lost.' },
    agentRemove: { choice: 'no', why: 'The agent stops existing; its files, chats and memory are kept with the deleted agents.' },
    agentCharacterFile: { choice: 'yes', why: 'It changes how the agent behaves from its next turn; only confirm if you meant to edit it.' },
    agentTidyMemory: { choice: 'yes', why: 'It uses one model turn to write notes and start fresh; worth it when the conversation has grown long.' },
    agentRecordDelete: { choice: 'no', why: 'The agent stops knowing what is in that record.' },
    // The Boards view (lib/ui-boards.js), asked through hubConfirm.yesNo: choice 'yes' | 'no'.
    boardDelete: { choice: 'no', why: 'The board and all its notes are removed for good.' },
    boardMemberRemove: { choice: 'no', why: 'The agent can no longer read or add notes on this board; to bring it back you would start a new board.' },
    boardArchive: { choice: 'no', why: 'Nobody can add notes to an archived board, and there is no button to undo it; the notes stay readable.' },
    // Phone and the other pages (mobile.js, users / modules / local models / tiger team pages, the first-run welcome page). The button is
    // chosen where the question is asked; these are only the words.
    stopTurn: { choice: 'no', why: 'Stopping ends the reply being written; what was written so far stays.' },
    pacingResume: { choice: 'no', why: 'It was slowed down after failures; going back to full speed early may hit them again.' },
    clearSpace: { choice: 'no', why: 'These files are deleted for good; read the list before you agree.' },
    localSwapInstall: { choice: 'yes', why: 'It is needed to run models on this computer; the download is about 25 MB and is checked before use.' },
    localLlamaBuild: { choice: 'no', why: 'A build takes 5 to 15 minutes of work on this computer; the ready-made download is quicker.' },
    localModelRemove: { choice: 'no', why: 'Agents using it stop working; the model file itself stays on the disk.' },
    moduleRemove: { choice: 'no', why: 'Its key is deleted and no agent can use it any more.' },
    userTotpReset: { choice: 'no', why: 'They can then sign in with the password alone until they set up two-factor again.' },
    agentScheduleDelete: { choice: 'no', why: 'A deleted schedule can not be brought back. Pause keeps it for later.' },
    memberControlOff: { choice: 'no', why: 'Their agents and settings stay, but they can no longer create or change agents.' },
    memberControlStopped: { choice: 'no', why: 'Going back lets you widen the list of models first, so none of their agents stops.' },
    userDelete: { choice: 'no', why: 'Their sessions end and the account is removed; it cannot be undone.' },
    tokenRevoke: { choice: 'no', why: 'Programs using it stop working at once.' },
    shareLinkRevoke: { choice: 'no', why: 'Anyone using this link can no longer open it; to share the file again you make a new link.' },
    tigerRecordOutcome: { choice: 'no', why: 'Only record it if you checked the result yourself; it is stored as your own evidence, not as a rerun.' },
    tigerSessionDelete: { choice: 'no', why: 'A deleted session cannot be recovered.' },
    // First-run steps: the choice is the words of the button the step recommends (the AI step's depends on what is found on this computer).
    welcomeTwoFactor: { choice: 'Turn on two-factor', why: 'A stolen or guessed password is then not enough to control your agents and keys.' },
    welcomeRestore: { choice: 'Back', why: 'Restoring replaces everything on this computer with the backup; only restore one you made yourself.' },
    welcomeInterview: { choice: 'Start the setup interview', why: 'A few minutes of questions lets the app set up agents for you.' },
    welcomeAi: { choice: 'A Claude subscription', why: 'A subscription has no per-message charges; an API key bills every reply.' },
    welcomeClaudeFound: { choice: 'the subscription found here', why: 'The Claude app is already installed here; sign in with your own Claude account.' },
    welcomeChatGptFound: { choice: 'the subscription found here', why: 'The ChatGPT app is already installed here; sign in with your own ChatGPT account.' },
    welcomeSearchReady: { choice: 'Continue', why: 'A search service is already set up, so you can carry on.' },
  };
  /** A model offer's own why as one sentence of at most WHY_MAX characters, or the default when it has none. */
  function oneSentence(v, fallback) {
    const s = cleanWhy(v);
    if (!s) return fallback;
    const m = /^(.+?[.!?])(\s|$)/.exec(s);
    return cleanWhy(m ? m[1] : s);
  }
  return { text, el, mark, oneSentence, DEFAULTS, WHY_MAX, NONE, CSS };
});
