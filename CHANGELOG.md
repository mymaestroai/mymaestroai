# Changelog

All notable changes to My Maestro AI are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

- **Tasks shows everything your agents are working on, and Refresh shows it worked.** Work an agent started on its own, as a follow-up to a report or a job notice, now appears in Tasks with who started it ("Started by Maestro"), instead of hiding in a folded list or vanishing once it finished. Other work is open from the start. Pressing Refresh says "Refreshing…" and then "Updated just now", and says so if it could not refresh.
- **A long thorough research run always ends with a verdict.** When the research lead's answer was too long to read, a thorough run could stop after half an hour with only the readers' notes. The lead now writes long reports in parts, gets one stricter try when an answer can't be read, and otherwise writes a verdict and key findings from the notes it has, clearly marked as not reviewed. The report says plainly what it holds and what it doesn't.
- **A long thorough research run always ends with a report.** A thorough run could stop after half an hour with only the readers' notes: once because one citation of a source it had not read made it throw away a finished draft, and once because the next answer was too long to read. A draft with such a citation is now kept and fixed with a small edit, long reports are written in parts, and if the lead's answers still can't be read, the report is put together from what it has and marked as not reviewed. The report says plainly what it holds and what it doesn't.
- **Smaller install: about 314 MB less.** The Claude program arrives in two builds for Linux computers, and only one of them can run on a given computer. Your Maestro now removes the one your computer can't use, after installing, after each update and when it starts. Nothing changes in how Claude works.
- **Web search for every agent.** Agents that aren't signed in with a Claude or ChatGPT subscription can only search the web through your Maestro. When you have one, the first-run page now offers a short Web search step: Perplexity (recommended) or Brave Search, a Get a key link, a Paste button, and a test before the key is saved. Your lead brings it up once in its chat on an existing install, with Not now and Don't ask again, and For your review shows a warning until it's set up. Perplexity now comes first in the default search order.
- **Clearer voice calls on an iPhone speaker.** The first word of a reply is no longer cut off: your Maestro opens the phone's audio with a moment of silence before it speaks, and again after the connection comes back. When the microphone picks up the agent's own voice, those words are recognised and the reply carries on instead of stopping. Sounds the recogniser labels "(buzzing)" or "(static)" are no longer sent as your words, and after "Reconnected" a reply is never shown as speaking while nothing plays.
- **Open a terminal from the expert steps.** On a MaestroOS computer, the "For experts: use a terminal" steps for Claude and ChatGPT on the first-run page, the "Claude is signed out" notice and the ChatGPT row in Settings now have an Open a terminal button. The terminal opens over the screen; type exit or press Alt+Home to come back to your Maestro.
- **A damaged list of held messages mends itself.** If the file that keeps messages sent during an update restart is ever damaged, your Maestro keeps a copy, starts a fresh list when it starts, and sending works again with nothing for you to do. If it can't read that file for a whole day, a plain note appears under For your review.
- **The suggestion card fits on the phone.** "Maestro has a suggestion" now always sits fully above the message box, with or without the keyboard, and scrolls inside itself when it is tall; the computer page keeps the message box in view too.
- **A team being built says so.** The card of a Build team, Set up teams or Review team turn now reads "Building a team for Maestro" (and so on) instead of "Maestro turn".
- **Build team asks first.** Pressing Build team now asks "Build a team for <agent>? <Lead> will propose one for you to approve. It counts as one message to <Lead>." with Cancel and Build team, on the computer, the phone and Simple, so a stray click never starts a turn. The link looks like its own small button, apart from the rest of the row.
- **A team being built shows its name once.** Its card shows the title once, with no repeat above the reply, and after a reload it no longer shows your Maestro's own instructions. On the computer the suggestion card's answers sit on one row when they fit, and its folded line says "Click to open".
- **First-run account step without a phone step.** The account form on the first-run page now says only how you sign in ("You sign in to My Maestro AI with your email address and this password."), no longer "from this computer or, later, from your phone", so nobody setting up thinks a phone is needed.
- **Messages sent during an update are kept.** When your Maestro restarts to update its Claude program, a message you send in those few seconds is no longer refused: it is kept and delivered once your Maestro is back, on the computer and the phone.
- **Claude program updates are safer.** A newer Claude program now brings everything it needs with it, and your Maestro checks that it really starts before keeping it; if it doesn't, the previous one stays.
- **Clearer words when a sign-in can't start.** The first-run page says "ChatGPT" instead of "Codex", and when Claude or ChatGPT isn't working on the computer it says so, and signing in again fixes it. On the phone the update line no longer covers the red notice at the top.
- **Tidier team card and "for you" notice.** On a window narrower than 1000 px the "Set up your team" card starts as one line, "Set up your team · Tap to open", with a larger close button, and it never slips under the banners at the top. The "for you" notice looks the same on the computer and the phone and no longer pushes the chat down when it appears. On a small window the message box stays fully on screen.
- **Agents always know which model they are running on.** Every message an agent gets now starts with the model that turn really runs on, the model it is set to when a turn runs on another one (Auto, or a plan at its limit), and when it was last switched ("You were switched from X to Y at 4:00 PM"), so it answers "which model are you?" correctly even in a long conversation. When you pick a new model in the chat header, a message you send while the new model is still being tested waits ("Switching Sam to model-a… your message goes as soon as the switch is saved") and then runs on the new model, on the computer, the phone and in Simple. Spoken messages and messages waiting behind a consultation wait the same way, and so does a model change made on the agent card or in Settings. If a switch hangs, the waiting line has a Cancel button, and after two minutes it stops by itself and says the switch didn't finish; your message stays in the box either way. Each waiting message has its own Cancel, on the phone in a bar above the message box; spoken words from a chat you close while it waits are kept and go back into that chat's box when you open it again; and a check of the agent's model that gets no answer within 15 seconds sends nothing.
- **Tasks: one list of everything your agents are working on.** A new Tasks button lists what you asked for (on the computer next to Workers, where the panel sits beside the chat; on the phone in the menu; in Simple in the top bar; and from "Tasks →" beside the count of working agents and "See all tasks" in the Working on panel), newest first: who is on it, the step it is at, when you asked and when it should be done ("done by about 14:30", "running late", or "no estimate yet"). Open a task to see your own words and the work behind it: helpers, background jobs, scheduled checks and smaller tasks. Everything nobody asked for sits under "Other work". The list updates by itself and has a Refresh button. Agents now note an expected finishing time on the tasks they are given.
- **Members' limits hold even when the accounts file can't be read.** If your Maestro can't read its list of people (the file is damaged, missing or being written), members' agents now lose web access, reading and writing outside their folders, and sending until it can be read again, instead of losing their limits. Your Maestro keeps working, and the setup checklist (with the red banner for admins) says "Your Maestro can't read its accounts file, so agents' outside access is paused until it's fixed" until the file reads again. While it can't be read, your Maestro also offers no first-time setup, so nobody can make a new first account on it. If you still have the old single password login set up, it keeps working as your way back in.
- **Notices and the team card no longer push or cover the chat.** On the phone, a "for you" notice lies over the top of the chat instead of pushing it down, and the folded "Set up your team" line sits right on the message box. In Simple mode the open team card no longer hides the last lines of the chat, and the long-chat choice in an agent's settings shows its whole name.
- **Connect Claude or ChatGPT with one button, no terminal.** On the first-run page, "Sign in with Claude" and "Sign in with ChatGPT" open the sign-in in a second window on the same screen; once you sign in there, it returns to your Maestro by itself, the window closes and setup carries on. There is nothing to install or type, and no code to copy unless you are setting up from another computer (then the page shows exact numbered steps). Setup itself has fewer steps: the setup link already carries its code, "Restore from a backup" is a small link under the account form, and every link to another site opens in its own window, so the setup page is never replaced.
- **The Claude and ChatGPT programs install and update themselves.** A new install gets the newest of both. When a newer Claude program comes out, your Maestro downloads it while nobody is working, then shows "Updating…" and "Restarting…" for a few seconds and carries on where it was. A program that fails to install is put back and not tried again; ChatGPT's program shows "Updating…" when it updates itself.
- **Dreaming is gone.** It ran only from a button, and newer features (memory tidying, Records, recall) do its job.
- **Tiger Team is no longer offered.** Its menu entries, page and agent tool are gone; past runs stay where they are.
- **One name for memory tidying.** When an agent writes its notes and starts fresh, every screen now calls it "Tidying its memory", on the computer and the phone, and the "tidying" banner is replaced by "✓ Memory tidied" when it is done instead of staying in the chat. After a reload the chat shows the same single line. A message that arrived from outside while the agent tidied (from a mail watcher, say) appears as soon as the tidying ends, and messages you sent from two devices meanwhile keep their order on the phone. "Sent from another device" is now a quiet grey note. A message from outside appears right after "✓ Memory tidied", in a quiet grey so it is not mistaken for one of yours, in the same place live and after a reload; a message you sent while the agent was busy keeps the time you sent it; and Simple mode no longer shows a tick for a tidying that did not finish.
- **Messages wait while an agent tidies its memory.** While an agent is writing its notes and starting fresh, nothing you or your Maestro send reaches it halfway: your message shows "Waiting: <Agent> is tidying its memory and has to finish that first. Your message is next." and runs as its own turn as soon as the tidying ends. Messages from other agents, background jobs and mail wait the same way, and none are lost if your Maestro restarts meanwhile.
- **The team setup card never covers the message box.** The "Set up your team" card now sits above the message box at every window size, on the phone and in Simple mode too, so Send and the paperclip stay in reach. It waits while another question is on screen, and when there is little room (the phone keyboard is open) it folds to one line, "Set up your team · Tap to open". The "for you" notice now updates in every open tab of the same browser when you dismiss it or open the chat in one of them. In Settings, the page behind no longer jumps when the two-factor reminder steps aside, the "Long-chat default for agents" box stays inside its column, and the backup password hint lines up with its fields.
- **Chat tabs open only when you open them, and Teams shows who is working.** A scheduled task, a job notice or a job report for an agent no longer opens a tab for it at the top of the chat on your computer: its row in the list shows it is working. When an agent has a reply for you or needs your answer, a small notice says so ("Hazel has a reply for you · Open · ✕", or "3 replies for you") until you open it or dismiss it, on the computer and the phone alike, and that agent's row in the Teams view gets a dot. At the top of the Teams view on the computer (and in Simple on the phone, where the working chip is hidden), one short line says who is working right now, for example "⚡ Working: Birch, Hazel, Maestro +2"; a name opens that agent (on the computer its row in the tree lights up briefly), and "+2" shows the other two.
- **Settings says where you stand on two-factor.** The People and safety line says whether two-factor is required or optional for admins, and ends ": set yours up" when your own admin account has none. While Settings is open, the two-factor reminder bar steps aside, since Settings already says it. The Upkeep line (and every other group's line) lists its parts in the same order on the computer and the phone; help text and lists that sat at the far left of their section now line up with it; the "Kinds of agent" boxes have more room between their rows; a stray help button under "Nothing to show yet." is gone; and the booking time box follows the dark or light page.
- **Settings reads more easily.** The Self-check explanation is split into shorter sentences; the box summary says "Every agent in a box" or "No agents in a box" when members and admins match; "web search: free fallback" is no longer drawn in red, since it is advice rather than a fault; and the "Each night at" time boxes follow the dark or light page instead of showing white.
- **Boxed members' agents search the web without a search key.** A member's agent that works in its own box on a Claude model now uses Claude's own web search, so its searches work even when your Maestro has no search service set up. Reading web pages still goes through your Maestro's checked page reader, and a member or agent whose web you refused still cannot search. The temporary helpers such an agent starts search the same way it does.
- **Members' agents can search the web.** Agents that belong to members of your Maestro can now look things up on the internet and read web pages without any setup. They still cannot read files on this computer outside their own folders, and their web page tool refuses pages on your home network unless you allowed that for every agent. To turn it off, choose "refused" under Settings, People and safety, "Members' agents: web search"; you can also refuse it for one member or one agent. If you had already chosen refused or ask, your choice is kept.
- **A stopped job says it was stopped.** When you stop a background job, its line in the chat now reads "your job stopped" instead of "finished"; a job that failed, timed out or was lost says so too. Lines about other agents show their names as you know them ("consulted by Asker", "task from Helper"), never a lower-case id.
- **Tidier "Working on" panel and phone header.** The panel shows "Handed to" with the agent's name and "updated 3 min ago"; its buttons on a computer are easier to hit; and with the phone keyboard up, Stop's question scrolls into view. On the phone, a short agent name stays whole in the header while the agent works, and the Chat tab no longer shows an unread count for the chat you are looking at.
- **Typed research answers without commas.** "Yes go ahead use lower-cost workers" now starts a quick research run just as "Yes, go ahead, use lower-cost workers" does. A reply that is only polite words ("please, thanks") no longer starts one.
- **Settings help in plain words.** The grey help under Settings rows no longer uses technical terms: memory, self-check, spend caps, boxes, web search, connectors and the tuning rows now say what they do ("Quick first look", "Load tools on demand", "Claude's built-in helpers", "Shorter answers"). The Memory and Self-check results line up with the text above them, and when your lead asks to put an agent's command lockbox back to the default, it says what that default is right now.
- **Plain words everywhere.** Screens, messages and help on the computer and the phone now say "your Maestro" instead of "hub"; "Update from GitHub" is "Check for an update" and Dream says what it does; the memory check says once that every agent is fine; the spend caps send nothing when nothing changed and their "Saved" stays for its full time; and "May connect to machines on the home network" sits next to "Keep this agent in a box" again.
- **Two-factor sign-in can be skipped, with a clear warning.** Setting up your Maestro, accepting an admin invite and the Security screen still recommend two-factor, and now also offer "Skip for now". Skipping first explains the risk: without two-factor, anyone who learns your password can sign in and control your agents, their keys and any money tools. You then sign in with your password alone. A small reminder offers two-factor again, at most once every 30 days, and you can turn it on any time in Settings, Security. Opening your Maestro to other devices on your network still needs an admin with two-factor.
- **Your lead's follow-up reminders survive a restart, and you choose how many a day.** If your Maestro restarts while your lead is reading a finished report, the reminder to hand out the next follow-up still comes once it is back. Settings > Agents and teams > More has a new row, "Follow-up reminders a day" (5 unless you change it, 0 turns them off). And when a notice is meant for one person, only that person's pages receive it.
- **One Save for the spend caps, and a few more tidy rows.** The spend caps save with the Save at the bottom of Settings, with a small "Saved" beside them; the monthly credit's day has its own labelled row; the Local row of Workers at once has its help button; number boxes keep their arrows dark on a dark page; Restart and Update read "your Maestro" on the computer and the phone; and a screen reader names each read-only startup value.
- **Your lead follows through without being asked.** It tells you the moment a piece of work is done, and never holds a report for a time it picked itself; a time you set is kept exactly. When work you asked for comes back, it opens in your chat with a phone notice, even if your lead forgets to flag it. Your lead keeps a follow-up list, and when one of its agents finishes and becomes free, your Maestro reminds it to hand out the next task at once (a few times a day at most). A bug you report goes to a free builder in the same reply, and before changing an agent's permissions or role your lead checks what the change will do. On a new Maestro it is on; on one that already has agents it comes to you as a card in your lead's chat to turn on.
- **Settings rows are tidier.** On a computer, the boxes in Expert values start in one column and every help button sits next to its setting's name; the build-partner switch stays on one line with its words; lists and narrow boxes in Settings are dark like the other fields; "Biggest upload" no longer repeats its unit; an agent card's extra voice options open right under its voice; and long new-feature descriptions are cut to a readable length.
- **`cd folder; next command` works for agents again.** After an agent's `cd` into a folder that exists, a command joined with `;` or a new line is checked in that folder, so ordinary work like `cd project && D=sub; cp a.txt $D/` is no longer refused. A `cd` that could fail, and any other step that could fail, is still checked as before.
- **Your message waits its turn behind anything your Maestro started on its own.** While an agent reads a task report, a background job's result, a scheduled task or other work it was given, a message you type no longer slips into that turn. It shows as waiting, says what the agent is busy with, and runs as soon as the agent is free, with the answer in your chat. Only a turn you started yourself still takes "Interject", and only an agent answering another agent offers **Answer me now**; other work has to finish first, and the waiting line says so.
- **A path that climbs out through a linked folder is judged where it really goes.** A path such as `folder/link/../file`, where `link` points somewhere else, used to be judged as if it stayed in `folder`, so an agent could write outside its own folders, or reach a private file, without the check noticing. Your Maestro now follows the links the way the computer does and judges the stricter of the two places.
- **A folder you give an agent as `$HOME/...` works like one written as `~/...`.** Folders given as `$HOME`, `${HOME}` or `~` followed by your own user name now point into your home folder for every check, including the command lockbox, which now also lets an agent use a key in the folders you gave it. A folder in another account's home (`~someone/...`), or one written with `..` in it, is never granted: write the folder itself instead.
- **An agent can use a key you put in a folder you gave it.** Files named like keys (such as `id_ed25519` or `deploy.key`) were refused to every agent wherever they were, so a worker could not use a key kept in its own workspace or in a folder you shared with it. Now such a key is the agent's to use there; keys anywhere else, and the places that are always private (your sign-ins, `~/.ssh`, your Maestro's own data), stay refused.
- **Stop on the Working on panel asks first.** Pressing Stop on a background job or on an agent's helpers now asks "Stop <job>?" with Stop and Keep running, so a stray click no longer ends a long job. Opening the panel no longer moves its header, so nothing new lands under your pointer.
- **The Working on panel names the task, not its latest note.** Each hand-off shows its topic and "Running · changed N min ago"; the other agent's own status text is one tap away under Status.
- **You can answer a research offer in your own words.** A typed "yes, go ahead" starts the research at the level the agent suggested, and anything you add (such as "use lower-cost workers") goes along as instructions; a typed "no" declines. Any other reply is taken as your answer, and the agent no longer asks the same question again.
- **An agent's helpers may do what you allowed the agent.** The temporary helpers an agent starts for a job now get the folders, permissions and home-network access you gave that agent on its card, so they can finish the work without stopping on a refusal. They never get more than the agent itself, never money or your Maestro's own settings and sign-ins, and an agent you gave nothing extra keeps its helpers as before.
- **Your message waits its turn when an agent is answering another agent.** It used to slip into that other conversation, so the answer went to the other agent and you never saw it. Now it shows as waiting and runs as soon as the agent is free, with the answer in your chat. **Answer me now** pauses the other request so yours runs first; the other agent still gets its answer right after.
- **Connecting to another machine always counts as sending.** An agent whose role may not send anything off this computer could still run `ssh` or `sftp` to a machine when no user name was written in front of it. Now every ssh, scp, sftp and rsync connection to another machine is treated the same way; machines on your home network stay reachable for an agent with "May connect to machines on the home network" on, and its card says so.
- **An agent can be allowed to reach machines on your home network.** A new switch on the agent card, "May connect to machines on the home network", lets an agent run ssh, scp, sftp and rsync to devices in your house, such as a robot, even when its role may not send anything off this computer. Anything on the internet stays refused. It is off for every agent until you turn it on, and your lead can turn it on for you after you confirm.
- **The "Protect your Maestro's own code" switch is gone.** It tried to tell from the text of an agent's commands whether they would change your Maestro's program files, and it kept stopping ordinary work. Agents' commands are no longer checked against the program files. Real protection will come later from the operating system, through the command lockbox. Updates still stop when the program files have local edits, and "Put my changes aside" stays.

- **Settings rows line up and say what they mean.** Expert and startup values show one row shape, with the default in the help line and as the box's hint; each Workers at once service has its own ⓘ; the spend caps have one "Save caps" button after all three caps; new features in For your review show their whole description and cost; the security check speaks of your Maestro.
- **One Claude sign-in problem shows once.** For your review used to list it three times; now it is one item that says how many agents can't answer, with Sign in again, and the count on the gear drops with it. The two-factor warning for admins is no longer listed twice either.
- **Counts read as words.** "1 agent", "3 files" and "2 admin accounts" replace "agent(s)", "file(s)" and "account(s)" across Settings, For your review and the security check.
- **Hear an agent's voice and follow a long-chat step from its card.** The agent card has Play sample next to the voice again, and Compress now shows its progress until the brief is written, with Done, read the brief.
- **Settings say the same thing everywhere.** Several settings now use the same words on every screen, such as Thinking effort, Search this chat and How easily I can interrupt it; Briefing for your lead no longer says "hub"; startup values are headed Startup values; number boxes are wide enough to read; and the help button sits next to a switch's label.
- **The page no longer jumps when the red "fix now" banner arrives.** Your Maestro remembers the banner on each device and holds its place from the moment the page appears, so the chat and the agent list stay where they are while it loads. A banner your device has not shown before slides in once.
- **On the phone the red banner's two actions are separate.** "Open For your review" stays a link and the fix itself, such as Open the Welcome page, is a button, as on the computer.
- **Make a new agent from Settings, also on the phone.** Agents and teams starts with New agent: give it a name and describe its role, and your Maestro sets it up.
- **The security check is in People and safety.** Run it where the group says it is; For your review still opens it from a problem's Details.
- **Help buttons stay beside their setting on the phone.** The ⓘ no longer drops onto a line of its own next to switches, share-link times and the worker counts, and the group page header reads "‹ Settings" and the group name without a stray dot.
- **Every setting that used to need a file edit now has a place in Settings.** Upload and zip limits, box sizes, how long an approval waits, provider addresses, the long-chat default, the models members may use, picture models and the plan's lighter model all have their own row with help. The memory limit for background work sits in Upkeep.
- **Startup values your Maestro reads when it starts are shown in Settings.** Under Upkeep, More, Expert values lets an admin change a short list of them, such as the time zone or how often the security check runs. Each change is listed in Recent changes with Restore, and For your review reminds you to restart. Values that decide where your conversations go, which code an update installs, or who may reach your Maestro are shown there too, but only for reading; passwords only say whether one is set.
- **The new-features card appears once, where it belongs, and tidies itself away.** It no longer flashes at the top of the chat before the earlier messages load, and it lands at the end of the chat in view, without scrolling. When you have answered every feature on it, it shrinks to one line with an Undo and goes away by itself after 30 seconds, or as soon as you send your next message; you can still undo later under Settings, For your review, Recent changes.
- **Cancelling an agent's background job always finishes.** When an agent works in its own box and Docker can't answer (it is down, stuck or unreachable), cancelling one of its background jobs used to wait forever and the job stayed "cancelling". Now it tries for a minute, then ends the job and says plainly that the command may still be running inside the box.

- **A watched job ends when its command ends.** With the command watch on, a job no longer stays open until its time limit because its command left a process running: it ends at most 10 seconds after the command, with the command's own result, and the leftover processes are still watched until they end. A job whose watching cannot start now runs unwatched instead of failing. If the watching stops in the middle of a job, the job stops with it.
- **The quick switcher speaks the sidebar's words.** Ctrl+K (⌘K on a Mac) shows each agent's state in exactly the words the sidebar uses, lists agents waiting for your answer first, shows an agent's short name only when that is what you typed, and its waiting marker pulses like the sidebar's.
- **The Working on summary is never cut off.** On a narrow screen it wraps to a second line instead of ending in "…", and the time of the next check always shows in full.
- **The call display picker is readable everywhere.** Its closed list keeps readable colours in light and dark on every browser, and it is called Call display wherever you choose it.
- **The monthly cap message names your agent as you know it.** When the monthly pay-per-use cap stops an agent, the message uses the agent's display name and tells you to raise the monthly cap in Settings.
- **Plan usage uses the same words everywhere.** The badge, its chooser and the hover say "5-hour" and "Claude plan", the same on the computer and the phone.
- **One runaway program can no longer take your Maestro down.** Every background job, and every command an agent runs on this computer, now has a memory limit (automatic: a quarter of the computer's memory, between 4 and 64 GB; ask your Maestro to change it). A job or command that goes past it is stopped on its own and says it used too much memory, instead of the computer running out and stopping your Maestro and every agent. Your Maestro is also marked to be the last thing the system stops when memory runs short; this takes effect after the next update or restart.

- **Your main agents split complex work into parallel parts by themselves.** For a complex job they run independent parts at the same time on fitting models and check every part before using it, without you having to ask; work that is better done in one thread, such as one piece of writing or a chain of decisions, stays in one thread. On an existing install it waits for your decision under Settings, For your review.
- **A real monthly spending cap.** Set a dollar limit for a month of pay-per-use spending (API keys) in Settings, and choose the day the month starts. You get one notice at 80% and one when it is reached; then agents on pay-per-use models stop answering until the month starts again or you raise the cap, while agents on a subscription or on this computer keep working and a reply already being written finishes. Paid pictures and paid web searches are stopped at the cap too; the free web search still answers.
- **Stop all agents, then Resume, with nothing lost.** The Stop all agents button now also stops research runs, shows what it stopped, what is still finishing and what is waiting, and keeps any job you marked "Keep running when all agents are stopped". Scheduled tasks that come due while everything is stopped wait instead of being skipped, and after Resume everything that was waiting (scheduled tasks, finished-job notices, consultations) goes out one at a time, at least 30 seconds apart. You can also ask your Maestro to stop everything; resuming always asks you to confirm.
- **The Working on panel no longer opens by itself when you switch chats.** It always starts closed and opens only when you press its summary line. The next check now says which day it is ("tomorrow 7:18 PM", "Sat 7:18 PM", or "check due now"), and the chip for a chat's temporary workers reads "Workers: 3 working · 11 done", so it is not confused with the panel's count.
- **New features that arrive switched off now ask you in your lead agent's chat.** When an update brings features that stay off until you say yes, one card appears at the end of your lead agent's chat, on the desktop, the phone and in Simple: each feature in a sentence, what it costs, and your lead's recommendation, with Turn on, Leave off and Ask me in a week. Each of those three answers has an Undo on the card, and every answer is listed under Recent changes in Settings, where you can put it back. Features that cost money or touch security switch only when you, the owner, press the button yourself, on the card or on the Changes page; another admin sees a line saying so instead of the buttons. When a new message arrives in that chat, the card folds to one line so you can read it; press the line to open the card again. A feature that is cheap and safe can arrive already on, with a one-line notice on the same card. This needs your Maestro to restart once.
- **Settings are in eight groups.** For your review, You and this device, Agents and teams, Models and money, Voice and calls, Tools and connections, People and safety and Upkeep: the list is on the left and the open group on the right, with rarely used options under each group's More. Search looks through every group. On the phone, Settings is a list of the groups with one page each, and Back goes to the list first.
- **One place for what needs your review.** For your review lists real problems with their fix buttons, new features waiting for your yes or no (Turn on, Leave off, or Ask me in a week), and recent changes you can undo. The gear and the phone menu show how many things are waiting; only problems use the warning colour.
- **Everything about an agent is on its card.** Permissions, folders, the box and the command lockbox can be changed on the agent's card now, and anything that gives an agent more reach asks first; changing the box says it restarts the agent's session. Records, notes files and the task list open in an editor on the card, and Build team and Optimize team are there too. The agent row's menu and the separate agent settings page are gone; old links still land on the right row.
- **Members have Settings for their own choices.** A member's Settings has one group, You and this device: appearance, notifications, the deep research choice, chat and voice preferences and their account.
- **Simple's settings follow the same groups.** For your review, You and this device, Voice and calls and Models and money, then More settings.
- **The top-bar menu is gone.** About, Dream, Update and Restart are in Settings under Upkeep; Recordings is in Voice and calls; wallets, connectors and remote computers are in Tools and connections; each page outside Settings has a row that says what is on it.
- **Every agent has one card with all its settings.** Press an agent's name to open its card: Basics (model, thinking effort, notifications, voice), Role and team, Memory, Access and Schedule, with the rarely used options under each section's More. On the phone it opens full screen. The model picker, the usage badge and the notification menu still work where they are and now end with "All settings for" the agent. Members see Basics and Memory for their own agents. In Simple mode the card shows Basics and Memory, and an admin can open the rest of it with "More for" the agent at the bottom.
- **Ask your Maestro to change a setting.** Say what you want, for example "turn on voice for my research agent": an everyday setting changes at once and a line in the chat lets you undo it for 24 hours; a setting that needs care shows a card with the change and waits for your Confirm; keys, passwords, money and protections are never changed by your Maestro, which gives you a button to the exact screen instead. Only what you type yourself counts: if your Maestro has read something from outside in that turn (a web page, an email, a file, another agent), even an everyday change waits for your Confirm.
- **Every settings change is written down and can be put back.** Settings, Status, Recent changes lists who changed what, when, from what to what, with Restore. Keys are listed as "replaced", never shown. If a program on this computer edits the settings files directly, you get one notice that says which file and which settings changed.
- **Agents no longer edit the settings files directly.** This is always on: an agent that tries is refused and told to use your Maestro's settings tool, so every change goes through the checks, the journal and Undo.
- **Every setting now has an ⓘ that explains it, right where it is.** Press the ⓘ after a setting's name (on the computer, on the phone, in Simple mode and on an agent's settings page) to read what it does, when to change it, what it costs or risks, the default and what we recommend, whether a restart is needed and who can change it. "Ask Maestro about this" puts a question about it into your Maestro's chat. Searching Settings now also finds a setting by the words people use for it, not only by its label.

- **The usage badge in a chat shows your overall Claude plan first, and you can pick what it shows.** It starts with your plan's weekly use ("Plan 18% this week", on the desktop and the phone alike). Press it to choose between your plan, the open agent's model ("Fable") and the 5-hour window; "All subscriptions…" in the same list opens Settings → Subscriptions. Your choice is kept for you, so every screen shows the same. Whatever you choose, any window that is used up, on extra usage or past a warning level, and any weekly window higher than the one shown, is added after it ("Plan 18% this week · Fable 19%", "Fable used up"), so the limit that bites first is never hidden, and the colour follows the window closest to its limit. The chat bar above a conversation also stays inside narrow windows now: the agent's name, model and usage move to their own line instead of running off the edge. Keeping your choice across devices needs your Maestro to restart once; until then each device remembers its own.
- **A voice call no longer says your character is not installed when it is.** If the character list was slow or failed to load, for example on the first calls in a newly installed app, the Display picker said "owl (not installed)" and no character showed for the whole call. Now the picker says "Owl · loading" or "Owl · can't check", the call says why in plain words (can't reach your Maestro, a problem on your Maestro, or signed out), keeps trying while the call lasts with a Try now button, and shows the character as soon as the list arrives; "Owl · not here" appears only when your Maestro really doesn't have it.
- **⌘K jumps to any agent.** Press ⌘K on a Mac (Ctrl+K on Windows and Linux) anywhere on the desktop page, even while typing a message, and a search box opens over your agents, as in Slack. With nothing typed it lists agents with new replies first, then the ones you opened last in that browser tab (kept for the tab only, per person, and forgotten when you sign out), then the rest. Type part of a name to narrow it down, move with ↑/↓ and press Enter to open that agent's chat, ready to type. Esc, a click outside or ⌘K again closes it and puts you back where you were typing. It doesn't open over another open dialog, Settings, an expanded Reasoning or Tool calls view, or a voice call shown full screen. (`app.js`, `index.html`)
- **Agents can research for their own work without stopping to ask you.** When an agent needs research for a job it is already doing, your Maestro now starts a quick research run straight away instead of showing you a question and waiting. A short note in that agent's chat says what it is researching and why, what it costs, and lets you Stop it or Make it thorough. When an agent asks you whether to research your question and you don't answer within 2 minutes (you can change the wait in Settings), it goes ahead with a quick run and the report says so. Agents can start at most 3 such runs a day each and 10 in all (you can change both in Settings); if you chose Never for deep research, nothing changes. On a Maestro you already use, switch this on at the Changes page.
- **Agents' old sandbox boxes now rebuild by themselves.** A box made before your Maestro gave boxes an init process was treated as busy forever, so the agent's shell and file tools stayed off. Such a box is now rebuilt at the agent's next turn, and the agent's home folder is kept.
- **Gmail sign-in works when your Maestro runs on another machine.** When an agent starts the Gmail sign-in, it gets plain steps for you: open the link and approve; the page that then fails to load is expected; copy the whole address from the address bar and send it back. On the computer that runs your Maestro, with a screen, it still finishes by itself.
- **Background jobs say whether a restart will stop them.** Your Maestro now finds your account's system service bus on its own and tries again if it was not ready at start-up, so jobs survive restarts on more computers. Where they still cannot, the job, the Restart button and the readiness list say so, name the running jobs, and give the one fix (usually `sudo loginctl enable-linger <your user name>`).

- **Quiet Page now has a dark version that follows your theme.** It applies in the normal view and in Simple: Simple with a Dark theme, or Match device on a dark device, now shows Quiet Page dark too, and Simple's Light, Dark and Match device choices work with Quiet Page. Appearance (Light, Dark or Match device) now works in your Maestro's normal view as well as in Simple, in Settings (on the phone, in Profile) just before Interface style; Engineering stays always dark and Broadsheet House always light, and both look exactly as before. If you already use Quiet Page and your theme is Dark, or is Match device on a dark device, you will see it dark after the update; to keep it light, choose Appearance: Light in Settings, or choose Light in the one-time notice that appears the first time. Quiet Page's light colours have not changed.

- **Simple mode on a narrow phone: the top bar no longer overlaps, and the message box sits lower.** On a phone your Maestro's Simple top bar now puts "Talking to:" and the agent's name on their own full-width row, so the name always shows and no words are dropped; below 350 px the theme choice lives in Settings. The message box keeps only the home-bar space under it (none while the keyboard is open), the send button stays on the same line at 320 px, and the voice tip always sits above the message box.

- **Approve a model upgrade for several agents at once.** When your Maestro discovers a newer version on the same provider and billing route, it lists each eligible agent and its proposed change. You can approve the group or dismiss the offer, and see which agents switched or were busy.

- **Clearer guidance when a helper cannot use a tool.** Your Maestro now tells read-only helpers to use file tools instead of a shell, explains when owner notifications and hand-offs do not apply, and gives clearer guidance for file paths and background commands.

- **Solo agents.** Your Maestro now lists every main agent that has no team under one "Solo agents" header, instead of "No team yet" and "Working alone": an agent you have not decided about offers a small Build team link, one your lead found needs no team shows nothing under its name, and the All Agents line reads "Solo · Build team".
- **Opening a team shows its leaders and their workers.** When you open a main agent's team in your Maestro, every leader and the workers under each leader show at once, and a leader's own size pill folds just its workers.
- **The Teams list is easier to read: counted sections, a size pill and one line per member.** On the computer, on the phone and in Simple, the list now has headers with counts, such as "Teams · 3", "Solo agents · 3" and "Shared specialists · 4", and each header folds (on the phone the headers stay at the top while you scroll, and your Maestro remembers what you folded on each device). A small pill right after a boss's name, such as "12 agents ▸" on the phone, shows the team's size and opens or folds the team, and tapping anywhere else on the row opens the chat. Team members take one line each, and a main agent gets a second line only when it is replying, has work going on in the background or offers Build team; a leader's workers start folded, and Simple now shows them too.
- **An agent's chat shows the work it did for other agents.** Consultations, tasks from other agents, scheduled tasks and finished jobs no longer leave a chat looking empty: each run of them is one quiet line in its place, such as "4 consultations from beacon · 8:09–8:17 AM". Click or tap the line to see those turns right there as cards, each opening to the full exchange, and again to fold them away. Agent work still shows everything in full.
- **Phone: the voice tip steps aside while you type.** The small tip about talking to your agent is hidden while the message box has text or the keyboard is up, and comes back when the box is empty again.
- **Works alone.** When your lead finds that a main agent needs no team, your Maestro remembers it: that agent stays under "Solo agents" with no Build team line, and Build team stays in its menu to ask again. The note clears when the agent gets a team.
- **Undo all after Set up teams undoes every listed team in one step.** One press takes back all the teams in the list together instead of one at a time.
- **Simple mode says how many leaders and agents a main agent has.** The count on each main agent now shows both its team leaders and its agents.
- **The desktop "No team yet · Build team" line wraps.** It no longer gets cut off when the list is narrow.
- **Set up teams works on large installs.** Your Maestro now keeps the evidence of each main agent's work even when you have many agents, and says which main agents it did not get to so the next press covers them. An agent that one main agent clearly owns is never called shared, and Build Team lists only agents a main agent really works with.
- **One short Undo line after Set up teams.** Your lead's chat shows a single line, such as "3 teams recorded · Undo", however many teams were set up. Undo opens a small list with each team's Undo and Undo all, and the Teams tab keeps Undo for every setup.
- **Phone: the message box stays above the keyboard.** While you type, the message box stays visible and grows with your text, and the area above it shrinks to one line.
- **Teams: members sit under their boss, and Build team is a small link.** In the Teams view each agent is indented under the one it reports to, and Build team is a small link in the agent's own row instead of a separate button.
- **Simple mode shows three sizes.** Main agents are largest, team leaders a step smaller and workers smallest, so you can tell them apart at a glance.
- **Phone: the reload arrow brings you back to the same chat.** The reload arrow now reloads the whole app, reopens the chat you were in and keeps your unsent text; if photos are attached it asks first.
- **Optimize team: have your Maestro's lead review a team.** A main agent that has a team now has **Optimize team** in its ⋯ menu (on the phone, in the chat's ⋮ menu), for admins, and it first tells you what it will read, such as "reads 30 days: 120 turns, 14 hand-offs". From the counts of the last 30 days, or since the team was built if that is shorter, the lead looks for long work an agent did itself, drafts that went out without a second look, agents on a model tier that does not fit their work, and shared specialists in use. It then gives you one card of changes (reporting lines, model tiers and short practice notes) to tick and approve, or says no change is needed. A team that keeps its content on its own service is reviewed by its own main agent and keeps its models on that service.
- **Set up teams in one go.** When your agents have no teams yet, your lead agent offers once to set up your teams, and the Teams tab has a **Set up teams** button for the same. You get one card per team showing who would report to whom, with **Approve all remaining teams** when you trust the rest. Only reporting lines are set; nothing is created or changed otherwise.
- **Undo a team setup.** The bottom of the Teams tab and the lead agent's chat have an Undo for what Set up teams did. It asks first, then takes back exactly those reporting lines, newest team first, and leaves any line you changed yourself since.
- **Build Team starts from the agents you have.** Instead of proposing new agents, Build Team now looks at who a main agent has actually worked with in the last month and proposes those first. The replies from Build Team and Set up teams open in the chat, and other people using your Maestro see those turns only as plain work.
- **Hide the Teams tab.** Settings → Appearance has a **Show the Teams tab** switch, for admins, if you would rather keep only the All Agents list.
- **You can now talk to your agents: voice is on for everyone.** Your Maestro now gets its voice engines by itself (a one-time download of about 290 MB, 640 MB or 1.2 GB, depending on how strong the computer is), and the microphone by the message box appears once they are ready. The first time you open a chat after that, a small note points at it. On the computer, ⋯ → Voice opens the voice settings, which now have their own Voice group in Settings and show how the download is going. If an admin turned voice off before, it stays off.
- **See what an agent is working on in the background.** When an agent has handed work to another agent, has a background job running or is using temporary workers, its dot in the agent lists, on its chat tab and on the phone becomes a hollow blue ring with the line "Free · 2 things in the background": it is free to talk, and work is still going on for it. Orange still means it is replying. Above the message box, the "Working on" panel (it replaces the Tasks strip) opens as one line in every chat; touch or click it to list each piece of work: what was handed to whom and its latest status line, background jobs and helpers, with Status and, where you could already stop it, Stop. Opening a chat from its blue ring or blue line opens the list straight away. It shows the agent's next check-in when one is scheduled for that work. The header count adds "2 with background work" in blue, and the phone shows a blue "background work" chip.
- **See your agents as teams.** The agent list on the computer and the phone, and in Simple mode, now has two views: **All Agents**, the list as before, and **Teams**, which shows your main agents with the team leaders that take work from them and the workers under each leader, plus a line for helpers running right now and your shared specialists below. An admin sets who an agent reports to on its settings page (**Reports to**); an agent's build partner counts as reporting to its main agent. The Tiger Team and Guide tabs are hidden for now and come back with two switches in Settings → Appearance; the Guide's text is also in Help, under Using the sidebar. Members see the Teams view of their own agents. Needs a restart.
- **Pictures you send show on your other devices too.** When you send a message with a picture, your phone, your computer and any other open page now show the picture with your message while the agent works, not only after a reload. A picture you attach or paste and send straight away is no longer left behind: your Maestro waits a moment for it, and a picture it cannot read now says so instead of quietly disappearing.
- **When Claude is signed out, your Maestro says so in plain words and helps you sign in again.** When the Claude sign-in on the computer that runs your Maestro expires, a chat no longer answers with Claude's own technical message: it says Claude is signed out, and an admin presses **Sign in again** right there, in the health banner or in Settings → Status. A short guided panel, on the computer or the phone, gives a link to open on any device: sign in with the Claude account that has your plan, paste the code it shows, and your Maestro checks that Claude answers and offers to send your message again. Members see who to ask. At the computer itself, `mymaestro connect claude` in a terminal does the same. No restart is needed.
- **Copy a command with one tap.** Every code box in a chat message, such as a command an agent asks you to run, now has its own copy button in its top right corner (on the phone always shown; on the computer when you point at the box or move to it with the keyboard). It copies exactly the text in the box, line breaks included, and says Copied. Code boxes now also show their text exactly as written, without bold or line-break changes inside them. Works in replies as they arrive, older messages, group discussions, the archive and the hand-off status sheets on the computer, and on the phone in replies and in a worker's output.
- **Remote computers sets itself up with one button, and runs on a Mac.** The setup first checks that the computer your Maestro runs on can run it (Tailscale signed in, enough disk space), then one "Set it up" button installs the server, fills in that computer's name and address on your private network from Tailscale, picks free ports and starts it: no fields to fill in. Ports and the other settings are under Advanced settings, and a setup you already have is left exactly as it is: its steps show as done, and pressing "Set it up" on it changes no port, address or way of running. On a Mac it is new and not yet proven on a real Mac.
- **Add Linux and Mac computers to Remote computers, not only Windows.** "Add a computer" now asks what kind of computer it is and says what is proven for each. For Linux and Mac it gives one command to paste in a terminal, which downloads the agent for that link only; Windows links come with a QR code. Agents can look at Linux and Mac screens and run commands there; mouse and keyboard control stays Windows only. Linux is new: a test Linux computer joined, and the agent tools there are not yet proven. Mac is new and not yet proven on a real Mac.
- **Ring cameras fills in your time zone.** The Ring setup now takes your time zone from the computer your Maestro runs on, and its optional settings (houses, how long pictures and clips are kept, size limits, face settings) are under Advanced settings.
- **Context compression waits for a busy agent instead of failing.** When an agent was in the middle of another task as its compression came due, the compression never started and the chat said "compression failed: the agent didn't write its brief". Now it waits for that task to finish, then the agent writes its brief and starts fresh. If the agent stays busy for 20 minutes the chat says "compression postponed" and it tries again after a later turn, without the one-hour wait.
- **Your Maestro now offers the built-in add-ons instead of improvising.** Your lead agent now knows which add-ons your Maestro includes but has not set up yet, such as Remote computers, Ring cameras, Oura and Google Drive, and which are switched off or not open to it. When you ask for something one of them does, it offers that add-on and walks you through Settings → Data connectors instead of building a substitute with other software. An add-on that cannot run on your Maestro's computer, such as Remote computers on a Mac, is named as not available on this system yet.
- **Tap to talk is now a voice conversation.** Choose Tap to talk in your voice settings (beside the microphone, or Settings → Voices) and the microphone button starts a voice call in which the agent answers aloud, but it only listens while you ask it to: tap once and speak, then tap again to send, or hold the button while you speak and let go. A pause never sends, so you can stop and think, and a long message goes through whole. Tapping while the agent is speaking stops it and listens. The button reads the same way in every look: plain ink when it is ready ("Tap to talk"), green while it listens ("Tap to send"), and only Hang up is red. Between taps the microphone hears nothing. Hands-free calls are unchanged. Turning what you say into text in the message box is now called Dictation; if you used the old Tap to talk, you have Dictation now, and you can pick the new Tap to talk once.
- **Mute no longer throws away what you were saying.** Tapping Mute in the middle of a voice call now ends what you were saying at that moment and sends it to your Maestro, as if you had paused, even after a minute or more of talk. Nothing said after the tap is heard, and the reply is still read to you while muted.
- **See the password you are typing.** Every field where you type a password (sign-in, setup, invitations, Security, the Users page, backups and restore, the confirmation dialogs and wallet passphrases) now has an eye at its right end. Press it to show what you typed and again to hide it. It starts hidden every time, and hides again as soon as you press another button, leave the page or close the dialog. Password managers keep working, and API-key fields are unchanged.
- **Forgot your password? Reset it from the terminal.** On the computer that runs your Maestro, `mymaestro reset-password <email>` sets a new password for that account: you type it twice, hidden, and every other sign-in of the account is signed out. It works while your Maestro is running, with no restart, and the sign-in page now says where to find it. Two-factor is left as it is; if the phone is lost too, `mymaestro reset-2fa <email>` still turns it off. As an extra guard, your agents can't run either command from their own shell; what protects your accounts is that only someone at that computer can run them.
- **Subscription usage updates by itself after a sign-in change.** When the Claude or ChatGPT client on your Maestro signs in to another subscription, the usage shown in Settings, the chat header and the warnings under replies is read again within about 20 seconds, and the old "used up" state is cleared; you no longer need to press Read now. A Claude reply that goes through while the plan is marked used up also triggers a fresh reading, and near the limit the usage is read every minute for half an hour, then every five minutes, until it drops. Open pages update without a reload.
- **One home for every setting.** The gear (Settings) holds what you set and the ⋯ menu what you do or open now. Notifications for an agent, Messaging channels and the tuning controls (pre-scan, lazy tools, SDK workers, team guidance, terse, reply length, message history) are now in Settings, and the ⋯ menu says so. In Settings, notifications for an agent start on the chat you have open. On the phone, the menu groups Interface style, Notifications, Fold and Active at the top under This device, and an admin finds the rest in Settings.
- **Settings on the phone.** The phone app's menu now has Settings, and Simple mode's settings box has All settings, on the phone and the computer. They open the full Settings, with provider keys, web search, voice, backups and everything else, laid out for a phone screen. Close, Back and unsaved changes work as on the computer. Settings stay an admin's, as on the computer.
- **Settings no longer freezes when your Maestro doesn't answer a save, and OpenRouter ticks survive a search.** A save that gets no answer within 30 seconds now gives up: Settings takes typing again, keeps what you typed, and says which part wasn't saved so you can try again. Models you tick in the OpenRouter list stay ticked when you search for others, and Save keeps them all. The Browser rendering choice in Web search and fetch has its own line and is no longer cut off.
- **Deep research has a Thorough level, led by a lead model.** When your agent offers research, you can choose Yes, quick (a few minutes, as before) or Yes, thorough. Thorough runs in the background, usually for one to two hours, and you are told when it is done. A lead model (the strongest your agent's service offers) runs it the way a careful researcher would: it chooses the key sources, has readers go through each one in full, reads every note, sends readers back or gets a second, stronger read when something is thin or disputed, checks every figure against the source it cites, and has the report reviewed by a model from another company and a second reviewer until it holds up. The report lists where the sources correct the quick first answer and the sources found but not read in full. It is saved as a document with its sources in the agent's Files folder (with a PDF when Chrome or Chromium is installed). A line above the message box shows how far a run has got. If a run reaches one of its limits, the report says so at the top and lists what was left open. On pay-per-use models the question card shows what a run would cost. Always yes keeps running Quick research unless you choose Thorough for it. Admins set the limits and can choose the models under Settings; agents whose content stays on their own service keep the whole run there. Before it writes, the lead must search each part of the question by its subject, not only by the names of works it already knows, including recent work, and the report shows that search coverage under its limits. It reads papers from their full PDF rather than the abstract page, and it cites only sources it has read. It also reads (or sets aside with a stated reason) every source the first answer named and the best new results of each search before it writes, the reviewers' first round names any key work still missing for it to read, and the report counts what was found, read, set aside and not reached.
- **The Save button in Settings saves every section you changed.** A web search key, a spend cap or another setting in a section with its own Save button used to be left unsaved when you pressed the Save at the bottom of Settings, and Close then asked to discard your changes. Save now saves those sections too and names any part that couldn't be saved, keeping what you typed there. The health check and self-check settings no longer ask about discarding after you save them.
- **Deep research, when a question needs it.** When you ask something that needs real research (the current state of a field, comparisons, what is best, recent findings), your agent offers a deep research run and you answer Yes, No, Always yes or Never. A yes runs in the background while you keep talking: helpers search widely and read the sources themselves, then your agent's own model checks them, and the report arrives in the same chat with a verdict first, links, dates, disagreements and how sure it is. Always yes and Never are remembered for you and can be changed in Settings (on the phone under the menu's Advanced part); with Never you get a short reminder now and then, once a week by default, and "turn deep research back on" turns it back on. New installs have it on; on an existing one your lead explains it and you decide on the Changes page.
- **Changing an agent's model no longer cancels the tasks it handed out.** Switching an agent's model (or its effort, description, voice or other settings) used to end every task it had handed to another agent, and their reports were lost. Those tasks now carry on and report back. A task still ends if the agent that started it, or the one doing it, is deleted and made again under the same name; the agent that started it then gets what had been done so far, and if it is the one that was replaced, its owner gets a notice instead of the report.
- **Your Maestro tells you when web search is the thin free fallback.** Without a search key, agents on API keys, OpenRouter, Gemini and local models search through a scraped DuckDuckGo page that returns a few thin results. The setup checklist now warns about it, Settings → Web search and fetch says what answers searches today, shows whether your Perplexity key is being used, links to a Brave Search key with its cost, and has a Test web search button that says which search answered and how many results came back. Each search result an agent reads ends by naming the search that answered, and says so plainly when it was the free fallback. (`lib/web-search.js`, `lib/readiness.js`, `app.js`)
- **Task reports no longer get swapped for a later note.** When an agent finished a task another agent handed it while a test server it had started was still running, your Maestro used to send back the short note it wrote when that server stopped, instead of the real report. Now the full report comes first, and any shorter note written afterwards is added below it.
- **The command lockbox row explains itself instead of vanishing.** On an agent's settings page an admin always sees the Command lockbox row. When your Maestro can't check the lockbox (an expired sign-in, a version that needs a restart, an error), the row says why and what to do, instead of leaving no trace of the control.
- **Command lockbox (experimental, off unless you turn it on).** On Linux, your Maestro can run an agent's shell commands inside a lockbox: they can write only in that agent's own folders, can't read your Maestro's secret files or the keys it holds, and can't reach Docker, systemd or other programs running on the computer, however the command is written. Choose Off, Watch (commands run as today, and the agent's settings page lists what the lockbox would have blocked) or Enforce for each agent on its settings page, or for every agent under Settings → Agents.
- **Work handed between agents is called a task.** While an agent works on something another agent handed to it, its status reads "Working on a task from" that agent (or "Reading a task report from" it when the result comes back), in the chat header, the agent list and its tooltip on desktop and phone. The line above the message box reads "Tasks: 1 running · 1 done", each card says "Task for" the agent doing it, and such turns in the chat history are labelled "Task from…".

## [5.12.0] - 2026-11-20

What's new since 5.11.0: the Broadsheet House and Quiet Page interface styles on every page and in Simple mode; spend figures that count only what you pay per use; handing long work to another agent while you keep talking, with build partners; a nightly health check of the computer your Maestro runs on and protection for its own program files; Tiger Teams on the phone, with approvals, counted rounds and safer pages; how much of your Claude and ChatGPT plans is used; suggestions of newer models; and agents that say what they are doing right now.

- **Simple mode follows your interface style.** With Broadsheet House or Quiet Page chosen, Simple mode keeps its simpler layout and now takes that style's colours instead of switching to dark. Its settings show which style the colours follow, with the style picker right there; your Light or Dark choice is kept for Engineering.
- **Every page follows your interface style.** Agent settings, recordings, Tiger Team and the remote desktop viewer now take Broadsheet House's and Quiet Page's colours too, so their text is readable on the light paper, and form fields in the light styles have an edge you can see. Engineering looks exactly as before.
- **Spend figures count only what you pay per use.** The spend figure beside your agents and in Settings → Money and safety now counts only what you pay per use: calls through API keys (Anthropic, OpenAI, Google, Perplexity, OpenRouter) and paid cloud voices. Use of your Claude and ChatGPT plans no longer shows as dollars spent: with no pay-per-use calls the sidebar shows nothing and Settings says "No pay-per-use spend today", with one line giving the turns on your plans and their value at API prices as an estimate, not billed. Amounts under a cent show as "less than $0.01", and calls with no known price are listed apart. Daily spend caps count pay-per-use spend only, so plan use can no longer trip them. (`lib/ledger.js`, `lib/billing.js`, `lib/sdk-chat.js`, `app.js`)
- **Your agents say what they are doing right now.** While an agent works on something you didn't start (a hand-off, a question from another agent, a scheduled task), its chat header and its line in the agent list now say so in words, for example "Working on a hand-off from CNC · 9 min · waiting on 1 helper (RULES coder, 9 min)", or the step it is running, and keep up as it goes. The header no longer says "Idle" while it works.
- **Appearance tells you when a restart is needed.** If the page is newer than your running Maestro, Settings → Appearance and the phone's Interface style section say "Restart your Maestro to load the interface styles." instead of showing an empty box.
- **Choose your Maestro's interface style.** Settings → Appearance on the computer, and the ⋮ menu or Profile on the phone, offer three interface styles with a small preview of each: Engineering (the style you have today, still the default), Broadsheet House (warm paper, dark ink, replies as plain writing, using the full width) and Quiet Page (a calm light notebook). The choice applies to that device only, every control stays where it was, and Simple mode works with every interface style; an admin can pick the interface style new members start with.
- **A tidier phone menu with the interface style on top.** The phone's ⋮ menu now starts with the interface style (pick it right there), Simple mode, notifications, files, reload and your profile. Everything else sits under Advanced, in groups, and opens with one tap; your phone remembers whether you left it open. In Simple mode the interface style is now the first choice in Settings.
- **Hand-offs take one line in the chat.** Work your agent handed to another agent now shows as a single line above the message box ("Hand-offs: 1 running · 1 done"); tap it to see each one, tap again to close it, and your choice is remembered on that device. Status opens a readable view inside the app with who is doing it, its state, when it was last updated and the status itself (or the brief, while no status is written yet). Finished ones leave the line ten minutes after their report arrives; a finished one says "Done (report sent)", and one that waits for a scheduled next step says when it is due instead of looking stuck.
- **Reasoning no longer shows up as reply text after a dropped connection.** If the connection dropped while an agent was thinking, the chat could show the reasoning, with its panel's labels, as the reply until the real reply arrived. Now only what the agent has actually replied so far stays on screen.
- **An update stops and lists your Maestro's changed program files instead of breaking.** When the program files on your computer were changed (by hand or by an agent), an update or a channel switch now stops and lists them, and offers to put the changes aside and update, or cancel. Changes put aside are kept in git's stash and are never put back automatically; "Discard changes" is gone. `mymaestro update` lists them too and takes `--put-aside`.
- **The health check tells you about changed program files and agents that can't run.** Settings → Status → Health warns when your Maestro's own files were changed on this computer, and a self-check whose agents couldn't run now sends you a notice at once instead of after three nights.
- **Protect your Maestro's own code (waiting for your decision on existing installs).** When it's on, no agent can change your Maestro's program files on this computer; an agent that tries is told to describe the change to you instead. Your lead is also told to leave the code alone and never to put back changes that were put aside. Switch it in Settings → Security or on the Changes page.
- **A nightly health check of your computer (experimental).** Every night at 3:15, and after each start, your Maestro checks the computer it runs on: free disk space and how fast it is filling, memory, its databases, backups, the Claude and ChatGPT sign-ins, restarts, log sizes, the clock and local models. It also reads which security updates the operating system has waiting and whether it needs a restart (Debian, Ubuntu, Fedora, openSUSE and macOS), and whether Node.js misses security fixes; it never installs them. A critical problem such as a nearly full disk sends a notice to admins' phones, shows a red banner and is raised by your lead agent. Warnings appear on Settings → Status → Health, where you can also check now and change the thresholds. Each problem is told once: a disk hovering at a threshold doesn't send notice after notice. It only reports: it never deletes or moves anything.
- **Tiger Team rounds are counted and kept.** The team page shows "Round 2 of 5" for the coordinator's rounds instead of counting every member's turn, and once the maximum is reached the coordinator is told to finish. "Until Complete" has no limit, and Resume and Continue keep the same limit.
- **The Tiger Team message box lets you interject, continue or resume a team.** While a team works you interject; after it finishes you continue it; after a stop or a failure you resume it with a note, and the note stays in the box until the resume really starts.
- **Tiger Team cards show the time and how long each member took.** Each card's header gives the clock time, and a finished card says how long the member worked. A member that fails no longer shows chat advice that makes no sense inside a team.
- **A Tiger Team member that needs your approval asks on the team page.** A member that needs your approval shows Approve and Deny on the team page instead of waiting until it times out, and a team opened later shows what was decided.
- **Tiger Teams wait for agents on a call.** A member whose person is on a voice call counts as busy and is waited for, like a member busy elsewhere, instead of being put to work during the call.
- **Tiger Teams on the phone.** Admins find Tiger Teams in the phone app's menu: a list of teams, and a war room with a chip showing each member's current step, Stop always at hand and the message box at the bottom.
- **Safer Tiger Team pages.** Text a member writes can no longer take over the page's own controls, and pictures in it load only from your Maestro, never from another site.
- **Tiger Teams are lighter on your Maestro.** A member's streaming text costs one disk write per piece instead of two and other updates are grouped; what members write is still saved before you see it, so a crash never loses it. Members also use their own speed setting (Fast or Economy), and files they name get download cards.
- **Hand long work to another agent and keep talking (experimental).** A main agent can hand a long job, such as development or a long piece of writing, to another agent with a new tool and is free to talk with you at once. A small card above the message box shows the job and its state, the other agent keeps a status file next to the brief, and its report comes back to your agent when it is done.
- **Agents can hand long work to a build partner (waiting for your decision on existing installs).** When it's turned on, your main agents hand anything longer than a few minutes to their build partner instead of making you wait, and your lead creates a build partner along with each new agent for long development or creative work. Your lead also notices when an agent keeps waiting on long work without a partner and can suggest one; Settings has the threshold and an off switch. Each agent's settings page shows its build partner.
- **Your Maestro suggests newer models (experimental, on unless you turn it off).** When a newer version of a model an agent uses becomes available on the same subscription or key, or a challenger could get a stronger second opinion from another company's model, your lead agent tells you, explains it and recommends; nothing switches by itself. The agent's settings page shows the suggestion with Switch and Not now (declined suggestions stay quiet), "Keep this model" stops suggestions for that agent, and you can also ask your lead to switch it for you: it asks you to confirm, and you get a notice with the way back. Agents kept on this computer stay local, and an agent on a subscription is never moved to pay-per-use. Settings → Agent Defaults → Model suggestions turns it off.
- **See how much of your Claude and ChatGPT plans is used.** Settings → Subscriptions shows each plan's usage windows as bars, with the percentage used and when each resets in your local time: Claude's 5-hour, weekly and per-model allowances, and the ChatGPT plan as Codex reports it during its turns or when you press Read now (reading it costs nothing). Agents on ChatGPT show its weekly use in the chat header, Claude agents add the 5-hour window once it passes half, you get a notice when ChatGPT's weekly allowance passes your warning levels or runs out, and your lead can tell you both at once. It is on by default and can be turned off there; on the phone it is under Subscriptions in the menu. The ChatGPT figures appear soon after your Maestro starts, without waiting for an agent to reply, and a Codex agent's chat says "ChatGPT: reading…" until they arrive.
- **Members no longer receive admin-only notices when their page reconnects.** After a dropped connection, your Maestro used to resend recent hub-wide notices, such as plan warnings and halt notices, to every page that reconnected. Now only admins get them, as they already did while connected.
- **Your Maestro keeps Codex current and tells you when the Claude client or a local engine has an update.** Once a day it checks for new releases of Codex (the ChatGPT client), the Claude client and the local engines it runs. Codex updates itself once a release is a day old and nothing is using it; it keeps the previous version and goes back to it if the new one fails its check, then looks for the models the update unlocked. For the rest your lead agent tells you what is out, what it unlocks and how to get it. Settings → Status → "Software your Maestro relies on" shows it all, with Check now, Update Codex now and a choice of Automatic, Tell me or Off for Codex. When an update fails, it says why in one plain sentence.
- **Agents pick temporary workers from today's newest models.** When an agent hands work to temporary workers, it now sees the newest model of each family and the strongest model of each company it can reach, so it chooses from what is available today, not from memory.
- **Home folder sizes read naturally.** Settings → Status gives a home folder's size and the free disk space as "5 GB" or "1.5 GB" rather than "5120 MB".

## [5.11.0] - 2026-11-20

What's new since 5.10.3: hands-free voice calls with your agents, with free voices that run on your Maestro, an animated character or orb, and call recordings; Simple mode; sharing and downloading files (share links, whole folders as a zip, sorting); a starter team and guidance for agents working as a team; speed and price per agent; opening a remote computer's desktop from your phone; a self-check of your agents after every start and each night; changes to how agents behave that wait for your decision; and many safety fixes for agents' boxes, background jobs and secrets.

- **Sort your files.** The Files panel now lists the newest files first. On the desktop, click Name, Size or Modified to sort by it, and click again to reverse; on the phone, use the Sort row (Date, Name, Size). Folders stay on top, and each device remembers your choice. (`app.js`, `mobile.js`)
- **Simple mode uses the whole window again.** Its messages and message box were held to a 720-pixel column in the middle; they now fill the window like the main view, on the desktop and on wide phone or tablet screens, with the box lined up under the messages; a reply's time now sits under its text on the left. The greeting and its suggestions stay centred. (`index.html`, `mobile.html`)
- **Clearer notices about agents' boxes and home folders.** Settings → Status now shows their times in your local time ("Nov 18, 10:35 AM EST"), says in plain words why a home folder couldn't be moved (for example "a file in the home folder can't be read: cache/locked.bin"), and Move now says exactly why it didn't try.
- **A home folder that can't be moved stops being retried, and you can move it yourself.** If moving an agent's home folder fails three times in a row for the same reason, your Maestro stops trying on its own; Settings → Status says why and has a Move now button for admins, which tries once when the agent is idle. The free-space check before a move now counts files at their full length, so a large sparse file can no longer fill the disk mid-copy.
- **Agents' home folders are labelled and moved safely.** Each agent's home folder in its box now records which copy of your Maestro it belongs to, so another copy on the same computer never uses, cleans or removes it. Existing home folders move into labelled ones at each agent's next idle turn: copied, checked file by file, and only then switched, with the old folder kept for 7 days. If a move fails, the agent keeps its old home folder unchanged, tries again later, and Settings → Status says why.
- **Your Maestro recognises its own agents' boxes and leaves another copy's boxes alone.** Each agent's box now records which copy of your Maestro made it and with which settings. A box made with older settings or an older sandbox image is rebuilt at the agent's next idle turn, keeping its home folder. A box made by another copy of your Maestro on the same computer (a test copy or a restore, for example) is never used, stopped or removed: that agent's shell and file tools stay off, and Settings → Status says which box it is and how to free it.
- **Agents name files so you can download them.** When an agent gives you a file, it saves it in its Files folder and writes the file's full location, so the chat shows a download card for each one instead of a bare file name. This is how every agent works from now on, yours and your family's.
- **Stopping a boxed agent's job stops it, even right as it starts.** A background job of an agent that works in its own box could miss a stop that arrived while the job was still starting inside the box, and then run to the end. Now the stop always reaches it, or the job never begins.
- **A stuck system service can't freeze your Maestro.** Checking on background jobs used to wait for this computer's service manager (systemd), so if it hung, chats and calls could freeze for several seconds at a time. Those checks now run alongside everything else. While the service manager isn't answering, a job says so in its status instead of looking simply "running".
- **Download cards appear for file names with spaces, and for a file named without its folder.** When an agent names a file it made, your Maestro now shows its download card even when the folder or file name has spaces in it, and when the agent gives just the file name (found in that agent's own Files folder, if only one file there has that name). Agents are also told to give the full path.
- **On a call, "Let me check that" is said before the agent goes off to check.** With models other than Claude, a sentence your agent said just before using a tool (looking something up, running a command) was only spoken once the tool had finished, together with the answer. Now it is spoken as soon as the tool starts.
- **A call no longer reads out what other agents sent.** When something waits for you during a call (another agent's request, a scheduled task, a finished job), your agent now asks only who and what kind it is, for example "Sam has a request. Now, or after we're done?", and never reads its text aloud; the text stays in the list on screen.
- **An agent named "owner" can no longer schedule as you.** Scheduled tasks you make on the scheduler panel now carry an identity no agent can have, so an agent with that name can schedule only for itself, like any other agent, and its tasks never read as yours. New agents can't be named "owner" or "hub"; one you already have keeps working and keeps its name. A task you made on the panel before this update shows as "not confirmed as you" until you press **Mine** next to it.
- **Background jobs that start slowly are no longer reported lost, and stopping one really stops it.** On a busy computer a job can take a few seconds to start. Your Maestro used to tell its agent such a job had disappeared while it was still running, and a job stopped in that moment was reported stopped but ran on to the end. Now your Maestro waits for the job to start, and a stopped job is reported stopped only once it really has.
- **You can hear the thinking sound on a call.** While an agent works on its answer, the soft pops now come a second after you stop talking and then every three seconds or so, instead of every six or seven. They are about 9 dB louder and get the same loudness boost as the voice, so they sit a little below it instead of far underneath. The sound itself, its on/off switch and its volume are unchanged.
- **Members' limits follow the work they start.** When a family member uses one of your agents you've shared with them, everything that turn sets in motion counts as theirs: helpers it starts, agents it asks, and tasks, jobs and follow-ups it schedules. They all run at the member's reasoning and speed limits, and within the models you let members use when that limit is turned on.
- **On a call, ask to hear the details.** When an answer needs a list, a table or other detail, your agent gives the short answer on the call and puts the details in the chat, then says they are there and that you can ask to hear them. Say "tell me the details" (or anything like it) and it reads them all to you, starting with a reminder that you can interrupt at any time; say "stop reminding me I can interrupt" to turn that reminder off for you, or ask for it back.
- **Long work stays on track, and your agents suggest better ways of working.** When a main agent starts or hands off work that takes a while, it checks on it every half hour or so, unblocks it, and tells you only about decisions, blockers and the finished work; work that stalls is reported to you plainly. Main agents also suggest, in a line or two, a better way to do your kind of work (a specialist, a project lead, a batch of low-cost helpers, a cheaper model, a scheduled task) and remember a no. On an install that already has agents, both wait for your decision like the other changes.
- **Changes to how agents behave now wait for your decision.** When an update changes how agents behave, an install that already has agents gets the change switched off. Your lead agent looks at what it would mean for your agents, explains it with its recommendation, and links to the new **Changes waiting for your decision** page (also linked from Settings), where you turn each one on or leave it off. New installs start with them on. This update's changes wait this way: the team advice in agents' instructions, the starter team, the limit on members' temporary workers, weekly suggestions for new workers, primary agents asking the lead when they need a worker, check-ins that keep long work on track, and primary agents suggesting better ways of working.
- **Tell your lead agent which changes to turn on.** Instead of using the page, you can tell your lead agent in chat which waiting changes to turn on or off. It asks you to confirm each one, and your phone gets a notice with a link to undo it. Changes about security or spending limits can still be switched only on the page.
- **Your lead agent can suggest new workers.** Once a week (if you turn it on) it looks at how your agents were used, counts only, and when a kind of work keeps coming back, proposes one new worker or specialist in a few lines. It builds one only if you say yes.
- **Family members' assistants work as a team too, within your limits.** A member's assistant set up after this update (or one you switch it on for) gets the short version of the team advice and can hand parts of a job to temporary helpers. Those helpers run only on the assistant's own model or on the models you let members choose (Settings, the same list as for their own agents), and they get the same limits as the member: never Ultra reasoning, Standard speed.
- **An agent's box always has the agent's current folders.** A box that kept running used to keep the folders it started with, so a folder you gave an agent after its box started never showed up in it, and a box left over from another copy of your Maestro could be used with that copy's folders. Now, at the start of each turn, your Maestro checks the box: when its folders differ and nothing is running in it, it is made again with the right ones. When it still has a folder the agent may no longer use and something is running in it, nothing is stopped, but the agent's shell and file tools are off and no new background job can start in it until that work ends. Settings → Status says which box is waiting and why.
- **Settings → Status warns when your notices reach nobody.** If no admin has a phone or browser set up for your Maestro's notices, the setup checklist now says so, because security notices, self-check problems and finished work would reach nobody. The fix it gives: turn on notifications in the phone app's menu.
- **Speed and price per agent.** Admins can now choose Standard, Fast or Economy for an agent (Agent settings, "Speed and price"). For OpenAI, Gemini and OpenRouter agents, Fast answers sooner for about twice the price and Economy costs half but an answer can take minutes (best for scheduled and background work). For agents on the ChatGPT plan, Fast answers sooner and uses 2 to 2.5 times as much of the plan. Members' turns, and turns started by a member's agent, always run on Standard. The cost record follows the tier the provider reports. If a tier isn't available for a request, the answer runs on Standard and starts with a line saying so. Claude and Anthropic agents don't have this setting.
- **Set up your team on an existing install.** After this update, a one-time "Set up your team" card offers the same starter team new installs get (only the agents you don't already have, each with its model and how it is paid). Nothing is added unless you choose Create; "Not now" hides it, and adding `?team=setup` to your Maestro's address shows it again. When you later connect another AI service and a starter agent the hub set up could have a better model (another company's model for the Challenger, or a model on your plan instead of one billed per use), your lead agent mentions it once; changing it stays your choice.
- **A starter team on new installs.** When you set up your Maestro, the Welcome page now offers a small team next to your lead agent: a Challenger that checks important work and finds what is wrong, and three helpers (Scout for lookups and summaries, Builder for coding, Researcher for research and writing). The helpers use cheaper models on the plan you already pay for, and the Challenger uses another company's model when you have connected one; any agent that would be billed per use says so plainly before you create it. Rename, re-model or delete any of them later; a starter you delete is not set up again. `mymaestro team` shows which are set up.
- **Your agents are taught to work as a team.** Every agent that can hand out work now gets a short section on running a team: when to do a job itself and when to hand it off, which kind of model suits which job, how to write a brief, and how to get a second opinion and an adversarial check from a different model. Your Maestro gets the full version; small local models get a short one. Switch it to Light or Off in the More menu, or for one agent on its settings page. Agents that existed before this update keep their old instructions until you switch it on for them; your lead agent gets it at once. An agent marked as Challenger on its settings page is shown to the others as the one to ask for adversarial reviews.
- **Choosing Max reasoning on an OpenAI model now really asks for Max.** On OpenAI models that have their own Max level (the GPT-5.6 and GPT-6 families, on an API key or a ChatGPT plan), choosing Max, or Deepest in Simple mode, now asks for Max; before, it quietly stopped one level lower. Models without Max still get their highest level, and gpt-5.5-pro, which has no Low, now answers Low and Quick at Medium instead of skipping the setting. Admins can also pick Ultra (maximum reasoning with several helpers working in parallel, using much more of the ChatGPT plan) on ChatGPT-plan models that offer it; members and Simple mode never send it, every other model answers at its top level instead, and if Codex refuses Ultra the answer continues at Max with a short note.
- **Updating your Maestro's Node.js no longer removes the ChatGPT client.** Re-running the installer to update its own Node.js replaced that whole folder, and Codex went with it when it had been installed there. The installer now moves Codex out of the way first and checks afterwards that it still works, reinstalling it if needed; your ChatGPT sign-in is never touched. If Codex is ever missing, Settings → Status says so and gives the one command that brings it back: `mymaestro connect chatgpt`.
- **Agents can work inside a folder without repeating its full path.** A command such as `cd /tmp/project && cat > test/new.js` is now checked where the file really lands, so agents no longer have to repeat every path in full. A `cd` followed by `;` is checked in both folders, because the command goes on in the old one when the `cd` fails; the refusal then says to use `&&`. A refusal now names the folder it was about. A file named through a variable or a command, such as `$HOME/.bashrc`, now counts as outside the agent's folders.
- **Agents can read and search files outside the install folder again.** Agents that use Claude's own file tools couldn't open files outside your Maestro's install folder, such as pictures and documents in the shared, medical and legal folders, and had to fall back on shell commands. Your Maestro's safety rules now decide those reads, and still refuse sign-ins, its own data and other agents' private files, including through links. Helper agents can no longer search a folder as a whole when it holds such files, such as your Maestro's install folder; example files such as .env.example, the wallet's program code and installed packages don't count, so searching a copy of a project still works.
- **Simple mode: a calm view for everyday use.** Your Maestro now has two views. Simple shows your agents as a list of chats, a greeting, and one message box with attach, a reasoning level in plain words (Quick, Balanced, Thorough, Deepest, remembered per chat), the microphone and voice calls. While an agent thinks, a few lines of its reasoning, and a line naming the agent it is asking during a consult, appear briefly and vanish as soon as the answer starts; tool calls, models, costs and menus stay out of sight. Questions from agents, download cards and voice calls work as before, and Simple has a light theme, a dark one, or follows your device. Members start in Simple and admins in Advanced, today's full view, which is unchanged; anyone can switch in their own settings.
- **Members can answer an agent's questions.** When an agent asked a member a question, the member's answer was refused and the agent waited until the question timed out. Answers from members now reach the agent, on the desktop and the phone.
- **Your Maestro checks its own agents after every start and each night.** About a minute after it starts, and each night at a time you choose, your Maestro has a hidden test agent of each kind (a lead, an ordinary agent, an agent in a box, an agent shared with a member) read a file and a picture, write, edit, search and run a command, inside and outside its install folder. It then checks on disk that each step really worked, and that reading call recordings is still refused. You hear about it only when something fails: a security notice on your phone and a line on Settings → Status, saying which kind of agent can't do what, and since when. Settings → Status → Self-check shows every run and has Run now. The test agents never touch your real agents' chats, memory or files.
- **Agents can write files outside the install folder again.** Since the last update, agents that use Claude's own file tools, your lead included, couldn't create or edit files in their own folders outside your Maestro's install folder, such as the shared folder or the medical and legal folders. Your Maestro's own safety rules now decide those writes again, as before, and still refuse writes an agent isn't allowed to make.
- **Two-factor codes lock for a minute after five wrong tries.** After 5 wrong two-factor or recovery codes for an account, your Maestro refuses every code for that account for 60 seconds and says "Too many wrong codes. Try again in a minute." This covers sign-in and every place that asks for your password and a code. Each lock sends a notice to that person and the admins under Security and access. Passwords keep their own limit as before.
- **Agents can only start turns of agents with the same owner.** A queued task or a job report can now wake only the agent itself, agents that belong to the same person (or, for the hub's own agents, the other hub agents), or anyone when it comes from your lead agent. A member's agents can no longer start turns of your own agents. Each such turn now says who started it, in the message and in the note above it in the chat, such as "scheduled task set by maestro" or "queued task from worker", so it is never mistaken for something you typed.
- **Your agents' commands no longer see your Maestro's secrets.** API keys, tokens and passwords in your Maestro's `.env` file now stay inside your Maestro: no program it starts carries them, your lead agent's included. Commands your other agents run, their background jobs, the Claude and Codex programs they work through, and add-on tool servers also start with only the settings ordinary tools need (paths, language, temporary folders, the desktop keyring for mail), without the addresses of your computer's SSH and GPG key agents or a proxy password. Reading another program's start-up settings counts as reading a key file. If an agent truly needs one named setting, an admin can grant it to that agent alone.
- **Your Claude sign-in never goes into an agent's box.** Agents that run in a box used to get a copy of your Claude sign-in inside it. Now their Claude client stays on your Maestro's computer and only their tools run in the box, so nothing in a box can read or use your sign-in, and old copies are removed when your Maestro starts. These agents keep their tools and now continue their conversations like your other agents. After updating, sign out of Claude on your Maestro's computer and sign in again, so any copy taken before can't be used.
- **Agents load only what your Maestro gives them.** The Claude client behind each agent no longer picks up extra tool servers, claude.ai connectors, or hooks from settings files; agents that members can reach also leave out your personal Claude settings. Your own agents keep the document skills (PDF, Word, Excel, PowerPoint).
- **Local models can write longer answers.** When an agent on a local model (LM Studio, Ollama, oMLX, NInfer or your Maestro's own local models) has its own Max output tokens set, your Maestro now honours it up to what the model's context window leaves room for, instead of stopping at 32,000 tokens. A reasoning model no longer spends its whole allowance thinking before it writes. Hosted models keep their limits, and the log shows the limit used for each call.
- **Restart works on a Mac installed with the installer.** Restarting your Maestro on a Mac now restarts its background service, instead of starting a second copy that clashed with the first.
- **Stuck commands are cleaned up on a Mac too.** On macOS, commands an agent left running after its reply, and everything under a stopped reply, are now ended as they already were on Linux.
- **Download cards for files your agents make.** When a reply names a file in your Maestro's folders, a card appears under it with the file's name, size, a preview for pictures and PDFs, and one big Download button, on the computer and on the phone.
- **Save to your phone through its share sheet.** On the phone, Download prepares the file with your own sign-in and opens the phone's save and share sheet (Files, Photos, Drive and the rest). It no longer opens a page that asks you to sign in again, and only the file is shared, never its link.
- **Download a whole folder as a zip.** In the Files panel, Download as zip turns the folder you're looking at, or any folder in it, into one zip file. A folder that is too big says so in plain words before anything downloads.
- **The Files panel shows your agents' newest files first.** The Files panel now starts with the newest files your agents wrote, each with its own Download button, so you don't have to look through folders.
- **Share links for files.** In the Files panel, Share link on a file makes a short link you can open on your other devices, or send to yourself, to download that one file. It works for 1 hour, 24 hours or 7 days, can be limited to one download, and opens only for you, signed in to your Maestro. Shared links lists them, and Revoke ends one at once. Admins can switch share links off or shorten the longest time in Settings, Security, and get a notice whenever a link is made.
- **Screenshots of remote Windows computers no longer trip the antivirus.** Your Maestro now takes a screenshot through the same remote-desktop connection that Open desktop uses, so no script runs on the computer for it; Microsoft Defender had been blocking the old screenshot script as a hacking tool. Clicks, typing and commands are now sent as plain, readable PowerShell instead of an encoded form. If the antivirus still blocks something, your Maestro says plainly what was blocked and, when Defender reports it, under which name, instead of showing a wall of PowerShell error text. If a screenshot cannot be taken, your Maestro says why in plain words.
- **A remote desktop always has a way back.** The desktop page now has a Back button with the computer's name in its top bar, which ends the session and returns you to Remote computers. When a session ends, the page offers Back to Remote computers and Back to chat, and returns to Remote computers by itself after 5 seconds unless you choose to stay. Before, an app window could be left on a black "The session has ended" screen with no way out.
- **Data connectors and Remote computers in one tap.** Admins now find Data connectors in the ⋯ menu, and Remote computers in the ⋯ menu, the account menu, the phone's ⋮ menu and at the top of Settings whenever that connector is on. The earlier paths still work.
- **Choose how often agents ask to control a computer.** On the Remote computers page, the new Agent approvals box lets an admin set, for each computer, whether an agent's first Act or Drive needs your approval every session or once a day, and which agents are never asked on that computer. Every session stays the default. Each action is still logged with the setting that allowed it, the computer still shows a notice when an agent takes control, and you get a phone notice whenever the setting changes. Asking less (Once a day, an agent that is never asked, or turning off "Ask me before each session") now also needs your account password, and your two-factor code if you use one.
- **Calls no longer read out your Maestro's other work.** During a voice call your Maestro no longer reads out its other work, such as a scheduled task, a consultation or a finished job; that work lands in the chat as before. When something it marked for you comes in, the call gives a soft chime and "Something came in for you; it's in the chat." (a voice setting: Off, Chime or Short cue).
- **A call tells you when it has to finish something first.** If you speak while your Maestro is finishing something in the background, it says "One moment, I'm finishing something in the background", shows that on the call screen, and answers what you said as soon as it is done. Your words are no longer mixed into the background work. The line is a voice setting (Off, Show it, Say it).
- **Choose your notifications, agent by agent.** Each person now sets four kinds of notification separately. Questions are for when an agent needs your answer or approval. Requests you made are things you asked an agent to tell you about ("let me know when the work is done") and replies you asked to hear about with 🔔. Everything else covers reports and other notices. Security and access covers sign-in and passkey changes, wallet locks, failed backups, access changes and a halted Maestro. Each can be On, Off or "Only when I'm away", meaning only while none of your Maestro pages is open in front of you. Set your defaults in Settings → Notifications on the computer or under Notification settings in the phone's ⋮ menu, and give any agent its own setting from the 🔔 in its chat or "Notifications for this agent" in the menu. On the phone, the 🔔 still asks for a notification in one tap while a reply runs. The settings are yours alone and apply on all your devices. Until you change something, you get exactly the notifications you get today.
- **Voice calls read a short rest aloud.** When a reply has only a sentence or two more than the part read on a call, your Maestro now reads it too instead of saying the details are in the chat. It mentions the chat only when there is a real amount left, such as a long list, a table or code, and then says which ("I've put the full list in the chat"). How much is read is a voice setting, "Read short extra parts aloud" (up to 40 words by default).
- **Calls are heard through your car or Bluetooth headset.** On an Android phone connected to a car or headset, a voice call now uses the car's microphone and plays your Maestro through the car's speakers instead of the phone's. When the car is connected but the call cannot use it, the call says so on screen. Voice settings have a new Sound route list: it shows the microphones the browser offers, lets you choose one (on Android the call's sound follows it), plays a test sound, and explains what to allow when the car does not appear.
- **The phone shows an agent's model while it works.** In a phone chat, the agent's model now sits in the row under the name, beside the effort, and stays there while the agent works, so you can always see and change it. What the agent is doing shows under its name; tap the name to read it in full, with how long it has been at it.
- **Phones always open the phone layout.** Opening your Maestro in a phone's browser now goes straight to the phone layout, as an app on the home screen already did, so there is no need to reinstall an app that was added from the computer layout: it switches the next time it opens. Tablets and an unfolded Fold keep the full site. To keep the computer layout on a phone, choose "Use the full site" in the phone layout's ⋮ menu; "Open the phone layout" at the top of the computer layout goes back.
- **Setup offers every AI you connect.** When you connect both a Claude subscription and a ChatGPT subscription during setup, the model choice for Maestro now lists the Claude models (such as Opus and Sonnet) and the ChatGPT models together, with Claude as the default. Before, only the last one connected was listed, and Claude's models did not appear in your Maestro's model lists until hours later.
- **Leaving a remote desktop frees the computer for your agents.** Closing the desktop page or navigating away now ends the session about 10 seconds later (a reload in that time keeps it, and so does the same desktop still open on another device). If the connection drops (a phone switching apps, a lost signal) the session ends a minute later unless you come back, and coming back within that minute reconnects by itself. Before, agents couldn't type or click on that computer until the full 30 minutes had passed. On a Windows computer with display scaling, Ctrl with the scroll wheel now zooms one small step per click.
- **Zoom and pan on a remote computer's desktop.** On a phone, pinch with two fingers to zoom in on any part of the screen and drag with two fingers to move around; a two-finger double tap zooms to 2x and back. One finger still clicks and drags on the computer, at the right spot at every zoom level. The bar has − and + buttons and Fit to see the whole screen again. On a computer, Ctrl with the scroll wheel (or a trackpad pinch) zooms, and the wheel moves around while zoomed in.
- **Calls on a slow connection stay connected.** On a slow or relayed connection, a call no longer drops to "Connection lost" and says "Reconnected." while it is busy sending what you said, and what you said is never thrown away once your Maestro has heard it. A real loss of connection is still noticed within seconds.
- **Smoother read-back on calls.** While your Maestro speaks one sentence of a reply, it already fetches the next one, so the sentences follow each other without long pauses on a slow connection.
- **Bigger Mute and Hang up buttons on calls.** Mute and Hang up are now the same size and share the whole bottom row of the call screen, on phones, tablets and computers. On wider screens the other call buttons sit on a row of their own below them. When Interrupt or "Try the microphone again" is needed, it appears as a full-width row above, so Mute and Hang up never move.
- **Calls show who you're talking to.** The call screen now shows the agent's name and emoji in a small label at the top, beside Listening, Thinking or Speaking, with the owl, the orb or no picture, and in the call bar after Back to chat. A long name is shortened with "…" so the status always stays readable.
- **Open a remote computer's desktop from your phone or computer.** On the Remote computers page, each computer now has an Open desktop button. It shows that computer's live screen in your browser, and you use it with your own mouse, keyboard or touch, with nothing to install. A session lasts 30 minutes unless you end it sooner or change the length, one person at a time. While it's open, agents can still look at that computer but can't type, click or run commands on it. Admins can open a desktop unless the owner limits it to the owner only.
- **Turn voice on from your phone.** If you're an admin of your Maestro, the Voice sheet on your phone now has an Enable voice button, with a progress bar while the speech recognition and voices install. Anyone else is told that an admin can turn it on, and a Maestro on a computer where voice can't run yet says so plainly.
- **Calls no longer get stuck on "Hearing you".** If the microphone stops sending sound in the middle of what you're saying (an iPhone can interrupt it), the call sends what it heard, restarts the microphone and tells you. Anything you say for longer than a minute is sent at that point, and listening carries on.
- **A call says when it heard you but caught no words.** When your Maestro hears you speak but can't make out any words, it now says so on screen instead of silently doing nothing.
- **Less echo on iPhone and iPad calls.** On an iPhone or iPad, replies play at Normal loudness on the speaker unless you choose otherwise, the agent's own voice is less likely to count as you interrupting, and the echo guard after replies is 1.2 s. The music-pause sound used on Android no longer plays there. Android and computers are unchanged.
- **Mute during a voice call.** A Mute button sits just left of Hang up on every call screen. While muted your Maestro hears nothing (nothing is transcribed, sent or recorded, and your voice does not interrupt a reply), and the status reads "Muted". Tap again to unmute. Every call starts unmuted.
- **A tool call that was refused shows as refused.** When the hub's rules stop an agent's tool call, the tools panel now shows a red cross and "Denied by policy" instead of a green tick, the inline status says "Denied" instead of "Error", and on the phone a screen reader hears "<tool> denied". This works for every model, including Claude through the subscription, where the refusal arrives wrapped in the client's own error text. (`lib/ui-tool-denied.js`, `app.js`, `mobile.js`)
- **The owl character downloads the first time you choose it, with a progress bar.** The owl character is now offered on every Maestro, listed as "Owl · downloads 37 MB" in the voice panel, the call bar and the agent settings page, and choosing it fetches it once from our published release: "Downloading the owl… 42% · 15 of 37 MB", then "Installing the owl…". A call that starts meanwhile shows the orb and switches to the owl when it is ready. The file is checked against its published size and fingerprint before anything is installed, and a failed download says why and offers Retry. `mymaestro face install owl` does the same from the command line.
- **Music stays paused for the whole voice call.** On Android, music paused when a call started but could come back a second later, during the quiet moments before your Maestro spoke. It now stays paused until you hang up, still without any hiss from the phone's speaker. Music is not restarted after the call.
- **Your chat shows your own conversation.** Consultations from other agents, scheduled tasks and job notices no longer fill your chat: you see your messages and the agent's replies, plus any reply the agent marked for you. While the agent works on one of those turns, one small line at the bottom says what it is doing ("Answering a consultation from Forge · 2 min"). "Agent work" (desktop toolbar) or "Show agent work" (phone ⋮ menu) shows everything, and your Maestro remembers the choice on each device.
- **"Load earlier" reaches back to your first message.** Each tap brings the earlier part of your conversation, however many agent turns happened in between; messages older than the chat's recent part come from your Maestro's full record, as text, marked "from the archive".
- **One call layout in the chat.** "Back to chat" on the owl or orb screen now gives the same simple call bar as a call with no display, with a "Show display" button to go back to the owl or orb. The older call panel above the message box no longer appears during a call; everything it held is in Controls.
- **Controls shows each call setting once.** During a call, the Controls drawer no longer repeats what the call bar already has (the status line, Display, Hang up, Captions) or what its own Voice settings already have. A note still says why a chosen character is not shown. Outside a call, the voice settings are unchanged.
- **A call with no display uses the same simple call bar as the owl and the orb.** With Display set to None, the chat stays on screen and, for the length of the call, the message box row is replaced by the call screen's own bar: Hang up, Display and Controls, with the call's status above it. Controls opens the same drawer as on the owl and orb screens. The message box comes back the moment the call ends.
- **No more static in the quiet moments of a call.** The near-silent sound that lets your Maestro pause other apps during a call is now far below anything a speaker can play, and on the phone the "Keep Bluetooth awake" hiss plays only while the call uses Bluetooth or a car, never on the phone's own speaker. Turning "Keep Bluetooth awake" on or off now takes effect at once, mid-call.
- **Levels opens the voice settings during a call again.** On the phone, with the orb or a character on screen, the Levels button in Controls opened the voice settings behind the call screen, so nothing seemed to happen. They now open on top.
- **A busy agent always shows as busy in the agent list.** An agent replying while it also runs a background job now keeps its yellow dot and yellow status line, with the job line below. An agent that starts a new turn before its previous one has finished no longer drops to idle in the list for the rest of the reply.
- **A recorded call announces itself once per person.** By default the recording line is now spoken only on the first recorded call between an agent and each person; later calls record without it, and the Recording badge still shows every time. An agent's "Announce recording" setting can choose every call or never instead. The default line is now "This conversation is being recorded."; a line you wrote yourself is kept.
- **Hand an agent a picture while it is working.** You can now attach screenshots and photos to an interjection on the phone and the computer, with or without words; the agent sees them in the reply it is writing. Pictures you send, as an interjection or a normal message, now also come back when you reopen or reload the chat.
- **A message you add while an agent is working stays in the chat.** An interjection now shows in its place in the conversation, between the parts of the reply it came between, after you switch to another agent and back, reload, or open the chat on another device, on the phone and the computer.
- **The character moves more naturally in quiet moments of a call.** After about 13 seconds of silence, calm everyday movements join the listening ones, so the same few gestures no longer come back every minute and a half. The moment you speak, it turns back to listening.
- **After a dropped connection, the call asks you to repeat yourself.** If you spoke while the connection was down, the call now says "Say that again." right after "Reconnected.", since those words never reached your Maestro.
- **The phone's Voice sheet has the Voice loudness settings.** "Voice loudness, speaker" and "Voice loudness, Bluetooth / car" are now in the Voice sheet as well as in the voice panel, and both stay in step.
- **Keyboard use of the phone's + menu.** Choosing Voice settings from the + menu puts the cursor in the voice panel, and tabbing out of the menu closes it.

- **The agent list says when an agent has a background job running.** An agent running a long job, such as a test run, shows a grey line under its name, like "Background job: full suite · 4 min", with the job's own name and how long it has run. A job alone does not make an agent busy: the Active section, the "working" count and "Showing only working" list only agents that are replying or working on a turn right now. Admins only.
- **The agent's voice is louder on calls.** On the phone or computer speaker, replies on a voice call play about three times louder than before, with peaks kept from distorting. Voice settings has two new choices on each device, "Voice loudness, speaker" (Louder by default) and "Voice loudness, Bluetooth / car" (Normal by default, since a car has its own amplifier); each offers Normal, Louder and Loudest, and the call switches between them by itself when a car or headset connects or disconnects.
- **Every voice on your Maestro speaks at the same, clearer level.** The voices that run on your Maestro itself are now brought to one even loudness, about twice as loud as before, with the loudest moments kept from distorting. Cloud voices are unchanged.

- **Keep recordings of an agent's voice calls.** The owner of your Maestro can switch on "Keep call recordings" for an agent on its settings page and tick who may download them. Each call is kept losslessly on this computer, encrypted: the person's voice at the microphone's own quality, one file per thing they said, with its transcript. The agent says a short line at the start, and the call screen shows Recording with a button to pause it. The people ticked can play, download and delete the recordings on the new Recordings page (in the menu on the computer and the phone); every download and delete is logged, and agents can never reach them. Recorded calls need speech recognition on this computer. Recordings are in your backups, and a restore never loses one. If a recording stops during a call, the people ticked get a notice.

- **Patient listener: voice defaults for an agent.** An admin can give an agent its own call pacing on the agent settings page. The "Patient listener" preset waits 4 seconds of quiet before replying and 8 seconds for you to go on, is harder to interrupt and speaks a little slower. Every device follows these unless the person changed that setting on that device. The voice settings also offer "Very long" pauses of 4 and 8 seconds.

- **A voice call tells you when the connection drops, and hangs up if it doesn't come back.** If your phone or computer loses touch with your Maestro during a call, you hear a short falling tone and the call screen says "Connection lost". If it is back within 10 seconds you hear a rising tone and "Reconnected." and the call carries on; otherwise the call ends cleanly and the chat says "Call ended: connection lost".

- **Starting a voice call asks Android to pause your music.** When a call starts, your Maestro claims the phone's audio the way a music player does, so an app like Spotify should pause for the call instead of playing over the conversation. Where the browser cannot do that (iPhone, or if the phone refuses), the call shows "Music playing? Pause it for a clearer call".

- **A calmer message bar on the phone.** The bottom of the chat is one row: a + button (Attach file, Camera, Voice settings), the message box with most of the width, the microphone and Send. The 🔔 Notify bell moves to the chat header beside Stop while a reply runs.

- **The Hands-free button shows only during a voice call.** In ordinary typed chat it no longer takes a row of the screen; you can still choose Hands-free or Tap to talk in Voice settings.

- **On a voice call, the agent reads only its short spoken answer.** Tables, lists, headings, code and everything after them stay in the chat instead of being read out as strings of numbers and letters; the agent reads at most three sentences and then says the details are in the chat. A reply that is only a table or a list is announced with that one line. The read-aloud button on a message still reads the whole reply.

- **On a voice call, agents talk instead of writing.** Agents now answer in one to three plain spoken sentences, with no tables, lists, codes or file names, and numbers and times said the way a person says them. When an answer really needs detail on the screen, the agent says so and offers to put it in the chat after the call. This takes effect after your Maestro restarts.

- **Hands-free calls show only the buttons you need, and the display choice is one tap away.** On the character and orb screens you just talk, and talking over a reply cuts it short; Hang up stays where it was. If you want a button for cutting in (somewhere talking over the reply doesn't register), turn on "Show an Interrupt button" in the voice settings: it then appears while the agent is thinking or speaking. If the microphone is lost, a "Try the microphone again" button appears in the same place. A Display choice (follow the agent, none, orb or a character) now sits in the call bar and on the character screen itself, and the Controls panel has a Close button and closes with a swipe down, a tap on the picture or Escape.

- **Hands-free calls can wait for a wake phrase.** In the voice settings you can now turn on "Wait for the wake phrase" for an agent and set a phrase such as "Hey Watchman". The call then stays up and ignores everything it hears until the phrase is said: a soft chime, and what you say after the phrase goes to the agent. After a quiet spell (10, 20 or 45 seconds) or when you say "that's all", it goes back to waiting. Offered only when your Maestro's speech recognition runs on its own computer, so nothing heard while waiting leaves it; the app must stay open with the screen on. Off by default.

- **A finished worker no longer shows as running.** If your Maestro's page missed the moment a temporary worker finished, its row stayed in the Workers list as running, with a timer and a stop button. The page now checks running workers against what your Maestro is really doing every few seconds and on reconnect, marks one that is gone as ended, and shows how it finished when that was recorded. On the computer and on the phone; a reload of the page is enough.

- **Character displays stay visible through connection problems.** Your Maestro keeps the character's picture and speaking beak available while clips recover, and checks pack availability with fewer, smaller requests. A confirmed pack removal returns to chat without ending the call.

- **Character displays keep captions readable and blend into their background.** Your Maestro keeps the character above long captions, preserves its edges during wide gestures, and downloads fewer clips on metered or slow connections. Removing a character pack moves it to a recoverable archive; an ongoing call returns to chat without ending the conversation.

- **Character calls show their first picture sooner on slow connections.** Your Maestro keeps the greeting available while its clip loads, shortens transitions between different poses, and keeps the beak following speech when speaking clips cannot load. Temporary track failures get two spaced retries, and goodbye uses an already loaded clip when available.

- **Voice calls work better in the car and through Bluetooth speakers.** After the agent finishes speaking, your Maestro waits a moment before it listens closely again, so the car's echo of the reply is not taken for you talking (Echo guard after replies: off, 0.6 s, 1 s or 1.5 s). An inaudible hiss keeps a car or speaker awake during the call so the first word of a reply is not cut off (Keep Bluetooth awake during calls). If the microphone changes or drops, for example when the car starts or the phone leaves its range, the call opens it again and says so; if it cannot, the call stays up, the call panel says "Microphone lost", and a "Try the microphone again" button brings it back. The call shows which microphone it is using, falls back to a basic microphone mode when a car or headset refuses the usual one, and a new Car or Bluetooth check plays three short sounds, measures the echo and sets the echo guard for you.

- **A phone that installed the computer layout as its app now opens the phone layout.** If the app on your phone's home screen was added while the computer layout was showing (for example with "Request Desktop Website" on), it now switches to the phone layout by itself each time it opens, and you stay signed in. In a phone's browser the computer layout stays where you opened it, with a bar offering the phone layout; to keep the computer layout in the app on purpose, open `/?desktop=1` once on that phone (`/?desktop=0` undoes it).

- **A Reload button for the app.** The installed app on a computer or phone has no browser reload button, so a screen that falls out of date could not be refreshed. On a computer, ⋯ → Reload loads the page and its scripts fresh, and the installed app also shows a ↻ button at the top next to ?; on the phone it is ⋮ → Reload app. The chat you had open and the text in its message box come back, a reply still being written carries on, and during a voice call it asks first, because reloading ends the call.

- **Agents that are working show up in an "Active" section at the top of the agent list.** On the computer and on the phone, every agent that is busy right now (replying to you, running a scheduled task, answering another agent, or waiting for your answer) also appears at the top, with its status line and how long it has been at it, and stays in its usual group too. When it finishes it shows as done for three seconds and leaves; the section disappears when nobody is working. The list holds still while your pointer or finger is on it. Turn it off with "Show active agents at the top" in Settings → Chat on the computer, or "Active agents at the top" in the phone's ⋮ menu.
- **Choose an animated character, a glowing orb or the chat during voice calls.** Your Maestro remembers your display choice on each device, with optional large captions and a way back to chat without ending the call. Admins can install character packs and set an agent’s default; your device choice takes precedence.

- **Voice calls wait for you to finish your thought, show a calm thinking sound, and never keep your microphone after you leave.** When what you said sounds unfinished (it ends on "and", "to", "because" and the like), your Maestro keeps listening for up to 3 seconds and joins the rest into the same message; "Wait for me to go on" sets 1.5, 3 or 5 seconds. A small voice button beside the microphone in every chat, on the computer and the phone, opens the everyday settings (talk mode, voice speed, pause, wait, mic level, interrupt sensitivity, thinking sound and room check), and a label beside the microphone always shows Hands-free or Tap to talk. When a reply takes more than about 2 seconds, a soft low pulse plays until the agent starts speaking, and after about 20 seconds the agent says once that it is still thinking; nothing plays after you finish speaking. If you leave the page, the call lets go of the microphone and speakers at once (or keeps going in the background where the phone allows it), and when you come back it says the call ended, with one tap to call again.

- **Voice calls let you finish your sentence, read at the speed you choose and stop narrating.** A short pause no longer ends your turn: your Maestro waits about 1.2 seconds, and pieces said close together go to the agent as one message. "Pause before I'm done" (short, normal, long) and "Voice speed" (0.75x to 1.5x) are new per-device settings under Settings → Voices, in the call bar and in the phone's Voice sheet; Google voices ignore the speed. Spoken answers no longer read out dashes, symbols, links, file paths, code or tables, and agents are told to keep the spoken part plain. The call no longer says what the agent is doing at every step: it shows it in the call bar and says "Still working on it." once after a long silence ("Say what the agent is doing" turns the old lines back on).

- **Talk to your agents and hear them answer, with free voices that run on your Maestro.** An admin turns it on under Settings → Voices → Enable voice; your Maestro then downloads its speech engines once (0.6 to 1.2 GB depending on the computer, each file checked against a fixed checksum; they are left out of backups and downloaded again after a restore). After that, you can talk with an agent hands-free (below), or switch Talk mode to Tap to talk so the microphone button turns what you say into text; the ▶ button on a reply reads it aloud, on the computer and in the phone app. Speech is turned into text and replies into speech on your Maestro itself, with no cloud service and no cost, and no recording is kept. Each device has its own Mic level with a live meter, so you can raise it in a noisy room or a car and lower it in a quiet one. Each agent can have its own voice, with a Play sample button on its settings page; when your Maestro's voice is unavailable, the device's own voice reads instead, but only a voice that works offline. Voice is off on new installs.

- **Hands-free voice calls with your agents, and you can cut in at any time.** Tap the microphone in a chat to start a call: just talk, and the agent answers aloud in plain speech. Start talking while it speaks and it stops at once; what you say goes to the agent as a correction, and "stop" or "cancel" stops its work. While it works, the call bar shows what it is doing, and it reads its questions to you so you can answer by voice. A call bar shows whether it is listening or speaking, with Mic level and Interrupt sensitivity you can change during the call, and Settings → Voices (the Voice sheet on the phone) has a five-second Room check that sets both for the room you are in. The screen stays on during a call; calls work with the app open, not on a locked screen or through CarPlay or Android Auto.

- **Stop now stops the step an agent is running.** Pressing Stop, or saying "stop" on a call, ends a command the agent is in the middle of right away, also inside an agent's sandbox, instead of letting it run to the end.

- **An agent on a call with you is not pulled away.** While you talk with an agent, its scheduled tasks, requests from other agents and finished-job notices wait. The agent tells you briefly when something comes in and asks "now, or after we're done?": say now, later or skip, or tap the buttons. Turn on Do not disturb in the call bar and everything waits quietly. Emergency alerts still come through. An agent that asked for help hears that its request is queued until the call ends, and when you hang up the agent tells you what came in while you talked, which then runs in order.

- **Choose a paid cloud voice or listener for an agent, with the free one as backup.** On an agent's settings page, Voice now lets an admin pick who turns your speech into text (your Maestro, OpenAI or Google) and whose voice reads the answers (your Maestro, OpenAI, Google or ElevenLabs, with a choice of voice). Your Maestro's free engines stay the default and stay installed as the backup: whenever a cloud engine fails or has no key, the free one takes over at once. OpenAI and Google use the keys you already have under Settings → providers; ElevenLabs gets its own key field there. What each cloud call costs is recorded with your other usage. An agent whose data must stay on this computer (a medical or legal agent, or one kept on this computer) keeps the free engines unless the owner of this Maestro confirms a warning that what you say and what it answers would go to that company.
- **"Auto" is a choice in the chat header's model picker, and an agent on Auto shows it.** Auto (the hub picks the model and effort for each turn) is the first entry in the picker, on the desktop and the phone: choose it to turn Auto on, choose any model to turn it off; you no longer need the agent's settings page for that. An Auto agent's picker reads "Auto"; on the desktop it then reads "Auto · claude-sonnet-5-5" once a reply shows which model Auto picked, while the phone keeps plain "Auto". It used to jump to whatever model the agent was set to, as if Auto were off. The effort picker hides while Auto is on, as before. Changes made in quick succession (a model, then Auto, then back) run one after another per agent and the last choice wins; the model test, the OpenRouter window (desktop) and sheet (phone) go through the same path, so choosing a model there also turns Auto off, even the agent's own model. After each change the picker shows what the hub actually saved. If only part of a change succeeds, it says so ("Switched to X, but could not turn Auto off"). Turning Auto on or off is for admins only: a member sees an Auto agent's picker read "Auto" and can still pick one of the models allowed to members, which leaves Auto on. On the phone, a change that finishes after you have moved to another agent no longer changes that agent's picker. Also fixed: when an Auto agent started a reply, the header's model picker, effort picker and plan badge were replaced by the text of every model in the list, run together across several lines. (`app.js`, `mobile.js`)
- **Context compression accepts a working brief the agent wrote just before it.** When an agent asks to compress, your Maestro can use a working brief written within two minutes before that request, provided it belongs to the current session. Compression prompts also require a fresh write, and failures explain why the session was kept and when it can retry.

- **On a Mac, a backup no longer fails just because Docker isn't running.** On a Mac with Docker Desktop installed but not open, the backup stopped with "The agents' boxes could not be checked … Is Docker running?", even with no agent boxes at all. Now, when Docker on the Mac isn't running, there are no running agent boxes to pause and a backup made from Settings → Backups goes ahead: it still waits for any agent that is starting, and checks Docker again when the copy is done. If Docker started during the copy, that backup is not kept and you are asked to try again. Whether Docker is stopped is worked out from the Docker the Mac is set up to use and whether anything answers there, not from the wording of an error. On Linux and Windows, and for a backup started from a terminal, Docker still has to be running when agents run in boxes. Other Docker problems still stop the backup, and now say what to do: permission denied on Docker's socket, a remote Docker host that doesn't answer, or Docker not answering in time. (`lib/backup/create.js`)

## [5.10.3] - 2026-11-17

What's new since 5.10.2: a security fix. Your Maestro's safety check for shell commands now reads the whole command, so a command written after a block of text, or under a disguised name, can no longer get past it. For a hub on 5.10.2, this is the only change.

- **Commands after a heredoc are now checked.** Your Maestro stopped reading a shell command at its first block of text passed with `<<`, so anything written after that block, even `rm -rf`, went through without the safety rules or an approval card. It now reads the whole command, line by line, checks commands hidden inside `$( )` and in text blocks fed to a shell, sees a command's real name when it is written with quotes or braces (`r''m -rf`), counts `&>` as a file write, and judges anything it can't read at least as strictly as before. A false "writes outside its folders" card on some multi-line commands is gone too.

## [5.10.2] - 2026-11-16

What's new since 5.10.1: phones always open the phone layout, in the browser and as an app on the home screen. For a hub on 5.10.1, this is the only change.

- **Phones always open the phone layout.** Opening your Maestro on a phone now goes straight to the phone layout, in the phone's browser and in an app on its home screen. An app that was added to the home screen while the computer layout was showing switches by itself the next time it opens, so there is no need to remove it and add it again. Tablets, an unfolded Fold and touchscreen laptops keep the full site. To keep the computer layout on a phone, choose "Use the full site" in the phone layout's ⋮ menu; "Open the phone layout" at the top of the computer layout goes back.

## [5.10.1] - 2026-11-15

What's new since 5.10.0: setup lists every AI you connect, so a Claude subscription's models (such as Opus) show up next to ChatGPT's. For a hub on 5.10.0, this is the only change.

- **Setup offers every AI you connect.** When you connect both a Claude subscription and a ChatGPT subscription during setup, the model choice for Maestro now lists the Claude models (such as Opus and Sonnet) and the ChatGPT models together, with Claude as the default. Before, only the last one connected was listed, and Claude's models did not appear in your Maestro's model lists until hours later.

## [5.10.0] - 2026-11-11

What's new since 5.9.1: data connectors for your Ring cameras, Oura Ring and Google Drive (a copy of every backup there), Remote computers for a computer you set aside for your agents, the wallet unlocked with Face ID or a fingerprint, Maestro building new agents with you, consultations and scheduled tasks folded into cards in the chat, a Workers list, a memory check for every agent, an updated Claude client that can run Fable 5.2, an easier question card, and fixes for the phone keyboard, agent sandboxes and Claude extra usage.

- **Answering a question card is easier.** The answer box is now a text area: it starts at three lines, grows as you type to about ten, then scrolls, and where the browser offers a resize handle you can drag it taller. Return starts a new line; ⌘Return (Ctrl+Enter on Windows and Linux) sends. When a question offers nothing to pick but Skip, the text box shows first, without the "or type a custom answer" line. Skip is now a button beside Submit that answers at once, instead of one more choice to select and then submit; when a card holds several questions, the button skips them all. Same on the phone page.

- **Agents can run Claude Fable 5.2.** The Claude client built into My Maestro is updated to Agent SDK 0.3.322 (Claude Code 2.1.322); a newer Claude Code installed on the computer is still used first. On an install using the earlier built-in 0.3.281 (Claude Code 2.1.281), an agent on `claude-fable-5-2` stopped with "400 Claude Code 2.1.281 does not support this model; version 2.1.290 or newer is required." Fable 5.2 now appears among the models you can assign. After updating, restart My Maestro AI (the update installs the new package). (`package.json`)

- **Consultations, scheduled tasks and hub notices fold into cards in the chat.** A turn your Maestro starts by itself (another agent asking one of yours a question, a scheduled task, a finished job, a resumed session) now shows as one closed card instead of its whole prompt and reply: violet for a consultation, gold for a scheduled task, grey for other hub notices. Each card shows who started it, when, and the first line of the reply; tap it to see everything as before. Three or more in a row fold into one line. When an agent's reply needs you (an answer, a decision, or something you asked to be told), it shows open below its card and your phone gets a notice. Opening a chat lands on your last real conversation. To show every turn in full again, untick Settings → Agents → Chat on the computer, or turn off "Fold automatic turns" in the phone's ⋮ menu; each device keeps its own choice.

- **On the phone, fixing a misspelled word no longer closes the keyboard.** Tapping a red-underlined word in the message box, or pressing Backspace while the phone's spelling menu is open, used to hide the keyboard while the cursor stayed in the word. Your Maestro now brings the keyboard straight back with the cursor where it was, so you can fix the word in place. If you close the keyboard with Back within a second of tapping the box, or straight after typing a letter, it may come back once; closing it again keeps it closed.

- **Agent sandboxes no longer fill up with finished processes.** Each agent's box now starts with a small init process that cleans up finished programs the agent left behind (headless Chrome above all), so they no longer pile up until the box runs out of process slots. A box made before this is made again the next time it is found stopped, with its workspace, Files folder and home kept as they are; a box that is running is never touched, so to move one over now, ask Maestro to stop it while its agent is idle and the next use makes it again.

- **Claude extra usage is no longer reported as the plan refusing.** When the weekly Claude allowance is used up and extra usage is paying for your replies, your Maestro now says so once per agent ("the weekly Claude plan is used up until … ; extra usage is paying"), shows "100% · extra usage" in the warning colour instead of the refused one, and sends no "Claude plan stopped" notice. You get one notice when extra usage nears its monthly limit, and a real refusal now says why (extra usage not turned on, its credit used up, its monthly limit reached) and when it comes back.

- **The Remote computers setup can now be finished in order, and says which computer it means.** The installer link used to answer "not found" until the connector was switched on, which the setup only allows at the end; it now works during setup, still once and for 15 minutes. The setup and guide now say the tailnet name and address are those of your Maestro's computer, not the PC you want to control, that Ask Maestro can run the administrator command (if it has administrator rights there) so you needn't be at that computer, and not to sign in to your Maestro on the PC; the download size is one true number, about 210 MB.

- **After a backup restore, agents ask for your OK again before each data connector session.** Your Maestro clears every agent’s no-ask setting when restoring or undoing a backup, while keeping the restored access levels. Untick “Ask me before each session” again to allow an agent to work without asking.

- **Choose each agent’s computer access beside its name.** Your Maestro now shows Look, Act and Drive choices in the agent list, including your lead agent. Asking before each session stays on by default; an admin can turn it off for an agent after a warning, with a phone notice and an audit record, while computer notices and command logs remain on.

- **The Workers list shows every worker running on your Maestro.** The Workers menu on the computer and on the phone now lists every running worker you may see, not only those of chats you have open, grouped under the agent that started it with its model and how long it has run; tap one to open that agent's chat with the worker. The busy chip counts agents and workers apart, for example "1 agent · 6 workers working".

- **Choose how many workers may run at once on each AI service.** Settings → Agents → Workers at once has one number (1 to 32) per service your Maestro uses, with the default shown. A change applies at once: raising it lets waiting work start, lowering it stops new starts until fewer are running. If a service pushes back, your Maestro drops to one at a time and climbs back up in steps (1, 2, 4, then doubling) to your number.

- **Let chosen agents use a computer you set aside for them.** A new Remote computers data connector installs MeshCentral (open source, pinned) on your Maestro and connects the computers you add, starting with Windows. Agents get three levels: Look (list the computers, their details, screenshots), Act (run commands) and Drive (mouse and keyboard). Every agent starts at Look; you raise an agent's level in its settings. The first time an agent wants to act on or drive a computer, your phone asks you, and the answer holds for that agent and computer for 30 minutes; the computer then shows a notice. Screenshots go straight to the agent that asked and are not saved in shared folders. A one-time link opened in the computer's own browser downloads its installer, so nobody signs in to My Maestro on that computer. On Linux, MeshCentral runs as its own locked-down service under its own account, which you install once with one administrator command the setup shows (Maestro can run it for you). That way a flaw in MeshCentral is kept away from your Maestro's files, and the service can only talk to this computer and the computers you allow. Use a computer with nothing personal on it: an agent you allow to act has full control of it.

- **Unlock the wallet with Face ID or a fingerprint.** After a restart the wallet no longer needs its passphrase typed: open the Wallet on your phone (the ⋮ menu has a new 👛 Wallet) or in the Wallet panel on a computer, choose "Add this phone" (or "Add this device") and type the passphrase once; from then on "Unlock with Face ID / fingerprint" does it. The unlocking key comes from your passkey (WebAuthn PRF): My Maestro stores nothing that opens the wallet without the passphrase or your passkey and its face, fingerprint or screen lock check. It works on My Maestro's secure tailnet address (https), not on localhost or a number address. Your password manager may copy the passkey to your other devices; each one still asks for your face, fingerprint or screen lock. Removing a passkey stops it unlocking this wallet; copies of the wallet file made before still accept it. Admins get a phone notice whenever a passkey is added or removed, and a minute after a restart "Your wallet is locked" with a tap to the unlock screen (the Wallet panel turns that one off). The passphrase keeps working everywhere. Needs a browser with passkey PRF support (current Chrome and Android, Safari on iOS/iPadOS 18 and macOS 15).

- **A wrong wallet passphrase no longer sends you to the sign-in page.** In the desktop Wallet panel, a passphrase the keystore refuses now shows its error in place.

- **The phone's ⋮ menu scrolls when it is taller than the screen.** On a short screen (a folding phone, a phone held sideways) the bottom of the menu, with Users, Sign out, Update hub and Restart hub, ran off the screen and could not be reached; the menu now stops at the bottom edge and scrolls inside itself.

- **Connect your Ring cameras.** A new Ring cameras data connector receives your cameras' motion and doorbell events, saves a picture of each and tells the agent you choose. That agent can also ask for the latest or a live picture, a short clip and the event history. You create a private app in Ring's developer console (the setup shows the four addresses to give it) and link your Ring account with a one-time code. Ring has to reach your Maestro from the internet, through Tailscale Funnel or a tunnel such as Cloudflare's; only the connector's own addresses are reachable that way. Pictures go into that agent's Files folder, and face recognition is optional and stays on this computer.

- **Choose whether admins must use two-factor sign-in.** Settings → 🔐 Security has a new switch, "Require two-factor sign-in for admins", on by default. While it's on, no admin can remove two-factor from their own account. Turning it off asks for your password and a current code; an admin may then remove two-factor and sign in with a password alone. Every change is recorded and sent to admins' phones, and the security check notes it while it's off. Opening My Maestro directly to your network still needs an admin with two-factor. Your own two-factor is changed only from Security in your account menu, no longer from your own row on the Users page.

- **Connect your Oura Ring.** A new Oura Ring data connector lets your agents read your sleep, readiness, activity, heart rate, blood oxygen and workouts when you ask, read-only. Only your lead agent can read it unless you tick others during setup. You register your own Oura app once (the setup shows the exact address to paste in), then sign in on Oura's page and come straight back. Services like Oura that sign in this way, and that hand out a new sign-in key on every refresh, now stay connected.

- **Keep a copy of every backup in your Google Drive.** A new Google Drive data connector copies each nightly backup into a folder in your Drive called My Maestro AI Backups. It can see only the files it puts there, nothing else in your Drive, and backups are encrypted before they leave your computer. Each copy counts only when Google's own fingerprint of it matches, the same keep rules as on your computer apply, and a backup kept only in Drive can be restored from Settings, Backups. Setting it up takes about 15 minutes once: the guided setup walks you through registering your own Google app, then you sign in by approving a short code.

- **A failed copy to a backup folder no longer leaves a half-made file behind.** When copying a backup into another folder failed partway, the unfinished file stayed in that folder, a new one every night. It's now removed.

- **Modules are now Data connectors, with a guided setup and Maestro on hand.** The Modules page is now called Data connectors, in Settings and in the account menu, and admins can open it from the phone menu too. Each connector's card says when it was last checked against its service, which version of the service it was built for, and whether it's official or community-made. Connectors you've switched on are checked once a night, and you get one phone notice when one stops working. Services that offer it can be connected by signing in with a short code: the page shows the code, you approve it on any phone or computer, and the page carries on by itself. Every setup step has an Ask Maestro button that opens Maestro with the connector, the step and any error already described. Your own connectors in Settings are now under Custom connectors (advanced), and they show your lead agent as always allowed instead of offering every agent.

- **Data connectors are now for your lead agent unless you choose otherwise.** Every data connector is now available to your lead agent (Maestro) and to no other agent until you pick which agents may use it. Before, a new connector was open to every agent unless you narrowed it. Connectors saved that way by an older version become lead-only, and the setup checklist names them so you can choose. Temporary workers never get a connector, a lead agent gets money tools only when you name it for them, and an agent that consults another never reaches that agent's connectors. Maestro can also give or remove an agent's access when you ask in your own message, and before giving or removing access it asks you to confirm with one tap. It can't do this in scheduled or other automatic turns, it leaves connectors with money tools or sensitive data to you in Settings, every change is logged, and you get a phone notice.

- **Maestro builds new agents with you, with the personality and know-how you ask for.** Ask Maestro for an agent and it first asks whether you want a straightforward helper or one with a real personality. Then it asks what the agent is for and who will use it, what it must know and what you're interested in, and, for a personality, offers a name, icon, character and voice for you to take or change, one question at a time and skipping what you've already said. You choose which AI runs it: Maestro compares the two or three models that suit the job, with what each is good at, where it is weaker and what it costs, says which it would pick, and the same question has a drop-down of every model your Maestro can use, if you would rather just pick one. It writes the agent's files itself, shows you the plan with the agent's limits, tests the new agent before handing it over, and can change it later when you ask. An agent for someone in the household with their own sign-in becomes theirs, so it shows in their list and greets them. Every Maestro ships with this playbook (`AGENT-PLAYBOOK.md` in its workspace), and the setup interview builds your first agents the same way. Before, an agent was drafted from one paragraph by a small model, and only when an Anthropic API key was set; without one it got a one-line personality. The `create_agent` tool now takes the files and Records Maestro wrote, a display name, icon and one-line description, and the person it is for, and saves the files as written. A new agent also no longer takes over what a deleted agent of the same name left behind (its files, Records, chat history, Claude or Codex session, memory and transcript archive): that name stays taken, from the Agents page too. (`lib/agents.js`, `lib/sdk-chat.js`, `lib/hub-map.js`, `templates/workspaces/maestro/`)

- **Tables in replies now wrap to fit your phone's screen.** On the phone page, a table's text stayed on one line, so a wide table ran off the right edge and had to be scrolled sideways to read. Its cells now wrap to the width of the screen, keeping whole words, on any phone, tablet or foldable. On the phone and the desktop page, a long file path or other code in a table cell now breaks onto the next line too. Only a table that still can't fit, such as one with many columns, scrolls sideways inside its own message. (`mobile.html`, `index.html`)

- **Other agents' conversation history is now guarded like their chat files.** The searchable archive of every agent's conversations (`data/transcript.db`) was missing from the files an agent may read only as an admin action, so an agent running directly on the computer could open it with a shell command and read other agents' chats, tool results included. It is now on that list with the chat files and the memory database, and so are the per-agent archive files and deleted agents' bundles. Agents still search their own history with `recall`. (`lib/tool-policy.js`)

- **A long chat no longer holds up other agents while a reply is saved.** While an agent replies, its progress is saved about every 5 seconds, to limit what an interruption loses. Each save read and rewrote the agent's whole chat file, and every agent's turn waited while it did: about 13 ms with a busy chat and up to 50 ms with long replies, every 5 seconds per replying agent. A save now replaces only the reply's own line, in well under a millisecond, and opening a chat reads only the messages it shows. A save that fails, for example on a full disk, is logged instead of stopping the hub, and a reply's next progress save tries again. (`lib/sdk-chat.js`)

- **Agents keep the whole of what their tools returned in their searchable history.** The history agents search with `recall` kept only the first 2,000 characters of each tool result (a command's output, a file or web page an agent read, a worker's or another agent's answer), so most of a long review or report was gone from what an agent could look up later. It now keeps the whole text of each result, up to 64 KB per entry with the beginning and end of anything longer, on every route: Claude, ChatGPT and API-key models, with a mark when the call failed or was interrupted. It keeps the text the model read, so words stay searchable, and names an image rather than storing it. The chat still shows the short version. (`lib/transcript.js`, `lib/sdk-workers.js`, `lib/sdk-chat.js`, `lib/codex-cli/`)

- **What a worker did is kept after it finishes.** A temporary worker, an agent consulted or a sub-agent ran in a turn of its own that kept nothing, so once its card was closed or the page reloaded, its instructions and steps were gone and only its answer survived, inside the reply of the agent that started it. The searchable history of that agent now also keeps each worker's run: its instructions, every tool step, its answer, its model, how long it took and whether it finished, failed, was stopped or was cut off. These entries never count as the agent's own conversation. (`lib/transcript.js`, `lib/sdk-chat.js`)

- **Each agent's searchable history is its own file, so searches stay fast however much the other agents talk.** All agents' history used to share one database, so every search ranked every agent's matches before keeping its own: the more one agent wrote, the slower everyone's searches got. Each agent now has its own file (`data/transcripts/<agent>.db`): on this install a search for a common word went from 30 ms to 17 ms for the busiest agent and to about 1 ms for most others. One file per agent also keeps each nightly backup copy small, and an agent's history can be moved, archived or removed as a single file. The combined file of earlier versions is split once when your Maestro starts after this update (a few seconds; every entry keeps its number, so references to earlier entries still work; only entries an earlier version wrote after a rollback may get new numbers), and it is kept beside the new files as `transcript.db.pre-split` (left out of backups: the new files hold the same rows). If you go back to an earlier version afterwards, it starts with an empty history; nothing is lost, and the next start of this version adds what was written meanwhile. (`lib/transcript.js`, `server.js`, `lib/backup/collect.js`)

- **Deleting an agent keeps everything it had, out of the way, and its name is free again.** Deleting used to take the agent off the list only. Its folder, chats, sessions, memory, searchable history, scheduled tasks and sandbox box all stayed under its name, so that name stayed taken ("its folder is still here. Pick another name.") until someone cleared them by hand. Now everything the agent left moves into one folder, `data/archived-agents/<name>-<date>/`, with a `manifest.json` that says what it was. Its sandbox box is removed, and the box's home folder is kept there as `box-home.tar`, without the sign-ins copied into it. Its scheduled tasks leave the schedule. Its history and files are kept, and nobody has to clean up after it. A new agent of that name starts with nothing of the old one's. If a part can't be moved straight away, the folder's name ends in `.partial` and the hub finishes it at the next start, or when someone wants the name again. Until the agent's files and history are put away, its name stays taken. A sandbox box that couldn't be removed yet (Docker not answering) doesn't hold the name, because each new agent gets a box of its own. An agent that is working (a reply or a background job) can't be deleted or renamed until it stops. Names left taken by agents deleted before this change are freed the same way, the first time you give one to a new agent. A name stays taken while you have given it wallet access, a root grant, a connector or an API token, until you remove that: a new agent of that name would otherwise have it too. Each new or renamed agent also gets a sandbox box of its own, so it never starts in a box an earlier agent of that name left behind, and a box made for other folders is made again before it starts.

- **Agents working in the background no longer take over your screen.** When a scheduled task, a job notice or a job report started an agent's turn, its window jumped to the front and pushed aside the chat you had open. Now that agent's window opens as a tab marked unread, and the chat you were looking at stays put. Only what you do yourself changes the screen: sending, clicking an agent or a tab, or tapping a notification. When you open a tab that changed while you weren't looking, it shows its newest message.

- **Renaming an agent keeps its history, and frees its old name.** Renaming used to move only the agent's folder, so it lost its chat, its Claude or ChatGPT session and more, and the old name stayed taken. Now everything it keeps under its name goes with it: its chat, session, memory, notes, searchable history, scheduled tasks and compression history. If a step fails, what had already moved is put back and the agent keeps its name; you are told if any of it couldn't be. An agent you gave wallet access, a root grant, a connector or an API token is renamed once you remove those; then grant them again to the new name.

- **Approving a member's request for a new agent works.** It used to fail every time, because the name it picked (the member's login, an underscore and the agent's name) wasn't an allowed agent name. Agent names may now contain an underscore, and a name that is already taken gets a number at the end.

- **Backup setup no longer says the recovery key is shown only once.** `mymaestro backup --setup` now says you can show it again in Settings → Backups → Show recovery key. Setting up backups in Settings no longer sends the recovery key to the page, which never displayed it, and an unused password-suggestion route is gone.

- **Fix what the memory check finds, with one click.** Next to a finding in Settings → Status → Memory is the button that answers it: ask the agent to condense its Records, turn its compression on, have it compress earlier, or tidy the search index of its conversation history. Before an agent is asked to condense, a copy of its Records as they are is kept in its workspace (the three newest copies stay), and it is asked to read every Record first and keep the facts it still needs. If the agent can't take the request (it just started other work, or your Maestro is paused), you are told so, and nothing is asked. A long tidy goes on in the background and the list updates when it's done. You can also delete a deleted agent's folder, or the combined conversation history kept after it was split per agent, for good; you type the agent's name (or "delete") first. A button does something only when you press it, and nothing waits for you to press one.

- **A memory check for every agent.** Every night, and whenever you press Check now, your Maestro looks at how each agent's memory is doing and says what it found in plain words: its Records against their size limit, how full its recent conversations got, whether its last compression worked, how big its conversation history is and how quickly its searches answer, and its chat. Settings → Status → Memory lists the agents that need attention first, with the reason for each. An agent that turns red also goes on the setup checklist, and admins get one phone notification. On the phone, the ⋮ menu shows a Memory line while any agent needs a look. The check only reports; it changes nothing, and a measurement it couldn't make is shown as such, never as fine. An agent's working brief now loads first among its Records, so when they are full, other files are left out before it. From 75% of the limit, or as soon as a file doesn't fit, the agent itself is told to condense them, and saving a Record that won't fit now says so. Agents on models other than the Claude and ChatGPT subscriptions are measured against the smaller limit their model's window allows.

- **One Workers button replaces the row of worker cards.** When agents ran workers, each worker got a card under the header, and the cards stayed until you closed each one, so a busy day filled the screen. Now there is one button by Files that says what is going on, for example "3 working · 2 done". Its list shows each worker with its model, how long it has run and a Stop button, and clicking one opens it full size, as the card did. A finished worker leaves the list 2 minutes after it ends. A failed one stays until you open it, or for 10 minutes; at most 3 are kept, and the button turns red while one is waiting. When nothing is running, the button just says "Workers". "All worker history" opens a panel with every worker your agents called, newest first and grouped by day. You can search what they were asked and what they answered, filter to named agents, temporary workers or failures, and pick whose workers to see (admins can see all agents at once). Click an entry to see its brief, its answer and the work it did, or open the whole run full size.

- **The phone gets the same Workers list and history.** In a chat on the phone, a small chip under the agent's name appears while workers are listed, with the same counts and red warning as the desktop button. Tap it for a full-screen list (with Stop for running workers), then tap a worker to see it full screen: its tool calls, its words so far, any error. The worker history is in the ⋮ menu as "Worker history", with search, filters, whose workers to see, and each past run full screen. Temporary workers now show their label instead of "temporal" in a reply's tool panel. A worker someone stopped shows as stopped rather than failed, and when the phone missed how a worker ended (while it was asleep, for example), it asks the worker history instead of calling it done.

## [5.9.1] - 2026-11-11

A security release. For a hub on 5.9.0, this is the only change.

- **Security: Node.js 22.23.5 for new installs, and a warning for older ones.** Node.js issued security fixes on 2026-11-11 (the highest rated HIGH for the 22.x line), touching how incoming HTTP requests are parsed, TLS session resumption and server names, and HTTP/2. New installs now get Node.js 22.23.5 (its checksums taken from nodejs.org's signed list), and the automatic tests run on it. An install made with the one-line installer keeps its own Node.js until the installer runs again: running the same one-line command again updates that install in place to the newest version of its channel, replaces its Node.js and keeps your settings, agents and data (an install that follows experimental adds `bash -s -- --channel experimental`). A hub that runs on the computer's own Node.js gets the fix from the system's updates; restart the hub afterwards. Once a hub has this update, a Node.js older than 22.23.5, 24.22.3 or 26.13.1 turns the security check red, with the exact fix for that install.

## [5.9.0] - 2026-11-04

What's new since 5.8.1: encrypted backups with a copy every night and a warning before any restore, a ChatGPT subscription as your first AI during setup, agents working in your local time, the time of every message in the chat, and notification clicks that open the tab you already have, plus security fixes and many smaller fixes. Press Update in your Maestro to get it; on 5.7.0 or later it also tells you when an update is ready.

- **Back up everything, encrypted, and restore it with a warning first.** Settings → 💾 Backups makes one file that holds everything your Maestro needs to come back after a reinstall: settings and provider keys, accounts and two-factor, agents with their memories, Records and chats, Files and team folders, and the Claude and ChatGPT sign-ins. Every backup is encrypted with one backup password you choose (typed twice, masked). If you forget it, the backups can't be opened, unless you keep the optional spare key (Show recovery key in the panel; it also opens backups without My Maestro, with the free `age` tool). Copies go to this computer and to any folder you add: pick a folder your cloud app keeps in sync (iCloud Drive, Google Drive, Dropbox, OneDrive) and that app uploads each backup (check that it shows them as synced), or download a backup and save it anywhere. To restore, pick a backup from the list (or a file). My Maestro opens and checks it, shows what will change, and asks you to type RESTORE and your account password. The swap is safe even if the power fails part-way. Agents stay paused until you press Resume, and work that was waiting in the backup (due scheduled tasks, queued tasks and requests) is held for you to run or skip, because it may already have happened. Undo puts the previous setup back for 7 days. Today's sign-ins are kept when you restore over an existing install. A fresh install offers "Restore from a backup" on its Welcome page, and `mymaestro backup`, `mymaestro backups` and `mymaestro restore` do the same from a terminal. The old `mymaestro backup` archive was unencrypted and missed folders on older installs; it is replaced.

- **Nightly backups.** Once backups are on, one is made every night at 3:30 AM in your time zone (change the time under Backups → When). In each place, the last 7 nights and one backup a week for 4 weeks are kept. Only copies this computer made there are ever tidied, and only after tonight's backup is safely written. If a night's backup fails, or none has been made for 3 days, admins get a phone notice; the Backups page and the setup checklist also say when older copies aren't being tidied.

- **Connect a ChatGPT subscription during setup.** The "Connect your first AI" step now offers your paid ChatGPT plan alongside Claude, and Settings → LLM Providers has the same option for later. Run `mymaestro connect chatgpt` in a terminal: it installs OpenAI's Codex and signs you in, then Check proves it with a one-word question and the ChatGPT models appear in the pickers. If it's the only AI you connect, Maestro runs on it.

- **Agents now work in your local time.** Before, the times agents read were in UTC with no zone named: the hub's search hits, past messages, recall results, summaries and session notes. Agents on the Claude subscription were told only the date, not the time, and every install read scheduled times as US Eastern. So an agent could take this morning for last night. Now every message an agent gets starts with your local date and time, and every time it reads is in your local time with the zone named; "tomorrow at 9am" in a scheduled task means 9 AM where you are. Your time zone follows the device you are using: each message you send carries it, and the page also tells your Maestro when you tap or type (a page left open somewhere else, reloading by itself, doesn't). To keep one zone wherever you are, choose it in your new Profile (the account menu on the desktop, the ⋮ menu on the phone), which also shows the name and sign-in your Maestro knows you by. Agents that belong to another person use that person's time, and your Maestro's own agents use the first admin's. Tasks already scheduled keep their times, and times are still stored in UTC.

- **See when each message was sent and when each reply finished.** A small date and time now sits under every message in the chat. Under yours it shows when you sent it; under an agent's reply it shows when the reply finished and how long it took, for example "Oct 29, 6:42 AM · 1m 08s". Times are in your device's time zone, and the year appears only for an earlier year. Older conversations get them too, from the times the hub has always saved. On the desktop the line sits in the space already between messages, so the chat takes no more room; on the phone it sits just under each bubble. Group discussions show one under each agent's reply.

- **Clicking a notification in a desktop browser opens it in the tab you already have.** It used to open a second tab on the phone page (`/mobile`). Now the open hub tab comes forward and shows what the notification is about: that agent's chat, Backups for a backup warning, the update card for an update. A click while the page is still loading isn't lost, and a notice for the Users page brings that page forward. With no hub tab open, or one still running an older version of the page, the desktop page opens in a new tab instead. The phone app's notifications work as before. (`sw.js`, `app.js`, `lib/ui-open-target.js`)

- **The rest of an agent's reply now shows after you answer its question, even minutes later.** On the desktop, when an agent asked you something and you answered more than about 90 seconds later, the agent carried on, but the page showed nothing more of that reply until you reloaded it. The page stopped reading the reply while the question was open, and its check for a dead connection then gave up on it. It now keeps reading while a question waits, and a question answered on another device no longer holds the page up either. A reply that really does go silent for 90 seconds now reconnects in a chat with one agent, as after a lost connection, instead of being shown as finished; in a group chat it now says it may be cut off. And a page that reconnects to a reply in which the agent asked a question, on the desktop or the phone, now shows the whole reply instead of the question.

- **The chat fills the window, and nothing pushes it sideways.** On the desktop, the messages and the message box were held to 1200 px in the middle of the window, so a wide screen showed broad empty margins; they now use the full width at every size, with a margin that grows with the window (12 px on a phone to 32 px on a wide screen). One setting, `--chat-max-width`, holds the width, so a "limit the width" option later is one value. Wide tables, long code lines, long links and long unbroken words now scroll or wrap inside their own message, and the chat scrolls only up and down: before, a wide reply let the desktop page at phone width slide left and right while you scrolled (the chat was 1046 px wide on a 390 px screen). The phone page's chat is locked the same way.

- **Change the backup password, or move your backups to a new key if one may have leaked.** Changing the password updates the backups My Maestro keeps to open with the new one; the recovery key stays the same and can be shown again. If a backup may have got out, a new key replaces the old one: the copies My Maestro keeps are re-encrypted (each new copy is checked before the old file goes) or deleted, and every backup from then on uses the new key. A copy that has already left (downloaded, copied elsewhere, leaked) still opens with its old password or recovery key.

- **Answered questions and finished workers no longer pile up under a long reply.** On the desktop, each question an agent asked left a yellow line under its reply, and each worker or consulted agent a green "is Complete" line, so during a long reply they stacked up at the bottom and pushed the reply itself up the screen. A question's line now leaves a few seconds after it is answered or closed, and a worker's line a few seconds after the worker finishes; a worker that fails or is stopped keeps its red line. On the phone, an answered question's box leaves the same way.

- **On the phone, Activity moved into the ⋮ menu.** The Activity button in the bottom bar was rarely needed and easy to tap by accident. It now sits in the ⋮ menu, with its count of new events beside it, and the bottom bar keeps Agents and Chat.

- **On a phone, the desktop page's header no longer overlaps itself.** The ☰ now has a row of its own in the open agent list, with "My Maestro AI" and the version line below it instead of under it. In a chat, the top row holds the ☰ and the Files, Schedule, Settings, Help and ⋯ buttons, and the open agents sit on their own row below, which scrolls sideways when many are open; every header button is at least 36 px.

- **The notices at the top no longer cover the ⚙️ Settings button.** On a new install, the setup and security notices sat on top of the header, so Settings couldn't be reached. The page now moves down below them, and back up when they go.

- **Agents on ChatGPT can use their My Maestro AI tools again.** Codex asks before using any tool that can change something, and My Maestro AI was refusing those requests, so agents on ChatGPT models could not save notes, consult other agents or ask you questions. The hub's own tools are now accepted, and the usual tool policy still applies to each call.

- **Web search no longer fails when an agent names a search service you haven't set up.** The search tool lets an agent ask for a particular service, and some models picked Brave on installs without a Brave key, then reported that they couldn't reach the web. A named service is now tried first, and your working services answer if it isn't set up or finds nothing.

- **gog's Google sign-ins are now guarded in the folder gog really uses.** My Maestro AI was guarding `~/.config/gog`, a folder gog doesn't use. Its real folder is `~/.config/gogcli` (`$XDG_CONFIG_HOME/gogcli` when that's set, `~/Library/Application Support/gogcli` on a Mac). It's now treated like your other secrets, for agents reading it and for agents changing it, and the security check lists it with your personal credentials.

- **The security check no longer says your Maestro's account can become root when passwordless sudo only reaches another, unprivileged account.** Any `NOPASSWD` line in `sudo -l` used to count, so a rule like `(maestrotest) NOPASSWD: ALL` raised "The hub's user can become root" and "agents … can become root". Now only passwordless rules that can run as root count, read the way sudo reads them: the last matching run-as entry wins (`(!root, ALL)` allows root), and a group root belongs to, another account with uid 0 (looked up on the system), a netgroup or anything that can't be checked counts as root, and so does `exempt_group` membership, which skips the password. A rule limited to certain commands names them. Passwordless access only to other accounts is shown as information, because whether those accounts can become root isn't checked. (`lib/security-check.js`)

- **A settings request can no longer change My Maestro AI's built-in objects.** A crafted request from a signed-in admin's page could slip `__proto__` keys into the settings. They are now removed at every level.

- **Telegram: pin a sender to one agent.** A sender in the Telegram allow-list can carry an `agent`. Their messages then always go to that agent, an `@agent` prefix no longer switches, and `/start` names the agent. Useful when several people share one bot, for example each child reaching only their own tutor. Ask Maestro to set it up (it uses `POST /api/comms/telegram/senders`; the agent must be one of the channel's agents).

## [5.8.1] - 2026-10-28

One change since 5.8.0: install My Maestro AI as an app on your computer, with the Maestro icon. Press Update in your Maestro to get it; on 5.7.0 or later it also tells you when an update is ready.

- **Install My Maestro AI as an app on your computer, with its own icon.** Chrome and Edge ("Install page as app") and Safari on a Mac (File → Add to Dock) now make an app called My Maestro AI with the Maestro icon, which opens the desktop layout in its own window. Before, only the phone page described itself as an app, so an app made from the desktop page got a small or plain icon. If an app you made earlier still shows the old icon, remove it and make it again. The phone app is unchanged.

## [5.8.0] - 2026-10-27

Five changes since 5.7.3: a setup interview you can pick up where you left off, dialogs that ask before discarding your unsaved edits, your version and an About box, Maestro marked as the lead agent unless you've already chosen one, and your agent's tool activity in one expandable panel. Press Update in your Maestro to get them; on 5.7.0 or later it also tells you when an update is ready.

- **A setup interview you leave can be picked up again.** Closing the window or stepping away no longer ends Maestro's setup interview. Maestro keeps its place in a note (its Record `setup-interview.md`) and carries on from there when you answer its last question or say "continue the setup interview"; an unanswered question pauses the interview instead of ending it. The Welcome page's "You're all set" screen points back to the interview until it is finished, and its phone line now points to steps that exist (ask Maestro, or Help → The phone app) instead of a Settings entry that was never there. Installs whose copy of the interview guide was never edited get the new one at the next start.

- **Dialogs ask before discarding your unsaved edits.** Escape now closes any dialog, panel, sheet or image viewer, innermost first: an open list or picker inside it, then an image opened from it, then the dialog. A dialog where you changed something asks **Discard changes?** first, with **Keep editing** as the default; Escape or Enter on that question keeps editing. The same rule applies to Close, Cancel, ✕, a click outside the dialog and, on the phone, the Back gesture, which now closes the open sheet instead of leaving the screen. Typing something and deleting it again doesn't count as a change, and search and filter boxes never do. A dialog that is still saving stays open and says so. Tab stays inside an open dialog, and closing it returns the focus to where you were. Closing or reloading the tab with unsaved changes in a dialog, or in an agent's settings window, makes the browser warn first, and when your Maestro restarts or updates, an open page reloads itself only once no dialog holds unsaved changes. An agent's question and the "resume interrupted work?" choice still need an answer, so Escape leaves them open.

- **See which version you're running, and an About box.** A small line under "My Maestro AI" at the top left now shows the version and channel: `v5.8.0 · stable`, or on the experimental channel `v5.8.0-dev` followed by the short commit it runs, in purple; any other branch shows its name in blue. An amber dot next to it means a restart is pending: the code on disk is newer than the running hub. Click the line, or choose **About My Maestro AI** at the top of the ⋯ menu, for the version, channel and branch, commit and its date, when the hub started, the Node.js version and, for admins, whether an update is ready (with the same Update action as the update card), plus **Copy details**, a plain-text block to paste into a bug report. On the phone the version line and About are the first item of the ⋮ menu. The page reads it from `GET /api/version`, open to any signed-in user and never to visitors.

- **Maestro is marked as the lead agent, unless you've already chosen one.** New installs now mark Maestro as the lead agent (👑 Lead agent in its settings). Before, nothing was marked, and an install with no mark counts every primary agent you own as a lead, so agents you created later, such as a health organizer, also got the lead's extra rights, like managing other agents' schedules. The first time your Maestro starts after this update, if no agent is marked and Maestro is yours (not a member's) and already counts as a lead, Maestro is marked, and agents that were leads only because nothing was marked lose that. Tick 👑 Lead agent on any agent that should keep it. The check runs once and respects later changes: to choose a different lead, tick that agent before unticking Maestro, because with no agent ticked the old rule applies again and every primary agent you own counts as a lead.

- **See your agent's tool activity in one expandable panel.** A reply's tool calls now sit in one Tools panel under its Reasoning panel, closed until you open it, instead of a line per call between the reply's text, so a reply that runs many tools no longer keeps growing. The panel's header updates in place: how many calls are done, a red count of any that failed, and what is running now and for how long; when the reply is done, the number of calls and the time they took. Open it for one short line per call, and click or tap a call to see what went in and what came out; ⤢ shows every call with its output at full size, and the grip under the panel sets its height. The text the agent writes between calls stays in the reply. On the desktop and the phone.

## [5.7.3] - 2026-10-25

Two security fixes since 5.7.2. Boxed agents' file tools now check where links lead before following them, and a way for chat messages to run script is closed. Press Update in your Maestro to get them; on 5.7.0 or later it also tells you when an update is ready.

- **Security fix: boxed agents' file tools check where links lead before following them.** An agent that runs in a box could reach files elsewhere on the computer through a link. The file tools that work outside the box (Read, Write, Edit, Glob and Grep) and Records now check where a path really leads and refuse it when it ends outside the folders that agent may use. A Record that links into a folder that agent may use keeps working; a Record that links outside those folders is no longer loaded or written.

- **Security fix: closes a way for chat messages to run script.** A specially crafted message, for example text that a model copied from a web page, could make the desktop chat run script with your signed-in session, without a click. This release fixes the formatting step that allowed it, in the desktop chat and on the phone.

## [5.7.2] - 2026-10-24

One change since 5.7.1: the Stop button now also stops the agents a reply asked for help, and the requests it had queued for busy agents. Press Update in your Maestro to get it; on 5.7.0 or later it also tells you when an update is ready.

- **The Stop button now stops the helpers too.** Stopping an agent stopped only that agent's own reply: the agents it had asked for help (consultations, temporary workers, stand-ins) kept working to the end, because each runs as a reply of its own. ⏹ Stop on a worker card stopped nothing at all, and the group-chat and orchestration Stops only stopped the page from listening. Now Stop on an agent also stops the agents that reply asked for help, and the ones those asked in turn, and drops the requests it had queued for busy agents; background jobs keep running, as they always have. ⏹ Stop on a worker card stops that one call (a call still waiting for its agent never starts, and a stand-in running it stops too); the caller is told the owner stopped it and carries on. A Claude-client sub-agent runs inside its caller's reply, so its Stop stops that reply. Group-chat and orchestration Stops now stop their agents. Cards and notices say "Stopped" only once the hub has stopped the call, and still do after a reload. Members may stop only calls of agents they can use. Consultation ids no longer repeat when two calls start in the same millisecond.

## [5.7.1] - 2026-10-24

Three changes since 5.7.0: package updates that clear 11 security advisories, a security check of your computer that Maestro offers in the setup interview, and a fix to the command policy found while testing it. Press Update in your Maestro to get them; on 5.7.0 it also tells you when an update is ready.

- **Package updates for 11 security advisories.** `npm audit` flagged 11 of the packages My Maestro AI depends on (1 critical, 7 high, 3 moderate), mostly in parts of the agent-tool (MCP) library that it never runs. All of them now use their fixed versions, among them the agent-tool library (1.29.0 to 1.32.2), undici (7.24.7 to 7.30.1) and zod (4.3.6 to 4.6.7), and `npm audit` finds nothing. Updating installs the new packages before any code moves, as before.

- **Maestro offers a security check of your computer.** During the setup interview, Maestro now offers to check the install and the computer it runs on for security problems: network services other devices can reach, missing security updates, known vulnerabilities in the software, and weak settings such as password logins or a disk without encryption. It follows a step-by-step guide (`docs/SECURITY-REVIEW.md`), only looks, changes nothing without your yes on each change, and never asks for your password. You can ask for a review any time; the Help page has a new Security section.

- **A file named reboot-required no longer counts as a reboot.** The command policy refused any command that mentioned `/var/run/reboot-required` (the file that says an installed update waits for a restart), as if it were a reboot. Reading that file is now allowed. Everything that really restarts or stops the computer still counts, and a few more forms now do too: `kexec`, `init 6` and `telinit 0`, the sysrq trigger, and the D-Bus Reboot call.

## [5.7.0] - 2026-10-24

Eleven changes since 5.6.0: see how a model reasons before it answers, a notice when an update is ready, Tiger Teams whose members work side by side, security warnings at the top, API keys kept in Settings, new installs that keep their folders inside the install, a plain message when a reply runs out of steps, and fixes for the phone, the model list and the workers bar. Your Maestro on 5.6.0 gets them when you press Update.

- **One card per agent in the workers bar.** When an agent asked another agent for help several times, the desktop's workers bar opened a new card for every call, so a review that went back and forth left a row of identical cards. Now an agent that already has an open card gets its next call in that card: the card goes back to working, and the new request and reply appear under the earlier ones after a "Called again" line. Calls that overlap each stream into their own reply, and the caller's chat still gets one notice per call. Temporary workers and the Claude client's own sub-agents still get a card per call. A card you close stays closed, and the agent's next call opens a fresh one. A page reloaded in the middle of a call rebuilds the single card, with each call's request (it used to show the card's label instead). Worker names and descriptions, which can come from a model, are now shown as text, never read as HTML. ⏹ Stop on a card now says what it does: the page stops following the call, which the hub may still finish.

- **Security warnings show at the top too, and can be hidden; critical problems can't.** The security banner used to appear only for critical problems. Warnings now show in a dark-yellow banner with an × that hides it in that browser until the list of warnings changes: a new warning brings it straight back, and a critical problem always shows, in red, with no ×. Running the check in Settings updates the banner at once. The notices at the top of the page now stack below each other instead of covering one another, also when the window narrows.

- **See how a model reasons before it answers.** Models that think before they reply (Claude, Codex, and the reasoning models on OpenRouter or on local servers) now show that reasoning in a panel at the top of the reply, on the desktop and on the phone. It streams in while the model thinks, stays with the saved reply, and follows a reply that was started on another device or before a reload. It starts minimized, showing only its header with a word count and "thinking…" while the model works: click the header to open it (and again to close it), drag its bottom edge to any height, or press ⤢ to read it at the size of the window (full screen on the phone). The reasoning is never part of the reply and never goes back to the model. On Claude it is Claude's own summary of its thinking, which costs nothing extra; Codex shows its short reasoning summary when it writes one. Turn it off in Settings → Agents → Agent Defaults → Reasoning.

- **The phone keeps your own last exchange when you load earlier messages.** On the phone, "Load earlier" and "Copy chat" rebuild the chat from a local copy of its history, and a reply you had just sent from the phone (with your message) was never added to it, so loading earlier messages made the exchange disappear until the chat was opened again; a reconnected reply could also appear there twice. Now, when a reply finishes in the open chat, the phone reads the chat's history back from your Maestro, which has already saved the reply with its tool calls and reasoning.

- **The model list in the chat header opens complete on the first click.** It used to fill in only after the first click, while the list was already open, so it showed one line, then jumped and was cut off. It is now filled when the chat opens, and a click that comes before the list waits for it.

- **All API keys in one place.** Keys used to live in two files: the ones typed into Settings in `data/settings.json`, older ones in `.env`, so finding or changing a key meant looking in both, and a key in `.env` needed a restart. Now every AI provider and web-search key is kept in Settings (`data/settings.json`, readable only by your account). When the hub starts, it moves any key it finds in `.env` into Settings, keeps the old file as `.env.bak-<time>` and leaves a note in `.env` saying where each key went. Settings → AI models shows which keys come from the environment instead (a service file or Docker), and those keep working. `HUB_KEEP_ENV_KEYS=1` keeps keys in `.env`.

- **New installs keep their folders inside the install.** The hub keeps your agents' Files folders, members' folders and team folders (`share/`, `users/`, `medical/`, `legal/`) in its "hub home". That used to be the folder above the install, which for the one-line installer's `~/mymaestroai` is your home folder itself, so those folders landed loose in it. New installs now keep them in `~/mymaestroai/hub-home/`. Installs whose folders already sit beside them keep them there. If yours sit loose in your home folder, `mymaestro move-home` shows what would move and `mymaestro move-home --yes` moves them: the hub stops and starts again, a link stays at each old place so paths your agents wrote down keep working, and the security check points to it. `mymaestro backup` now includes `hub-home/`, and `mymaestro help` no longer prints a stray line.

- **The hub tells you when an update is ready.** Other installs used to stay on whatever version they had until someone thought to press Update. Now, soon after the hub starts and then once a day, it asks GitHub whether its channel (stable or experimental) has something new. When it does, admins see a card with the new version and what's new, and two clear buttons: **Update now** (the same update as the Update dialog, then a restart; it warns first if agents are working) and **Later** (hides the card for a day; a newer version shows at once). On the desktop the card sits at the bottom right with a chip in the sidebar; on the phone it sits on the agent list, the ⋮ menu's Update item says a new version is ready, and each new version arrives once as a notification that opens the same choice. An entry starting with "Security" in the release notes marks the update as a security fix. The check reads only; it never installs anything by itself. It is on by default; Settings → Status → Updates turns it off and has Check now.

- **A reply that runs out of steps says so.** One reply on the Claude subscription may take up to 200 tool steps. A long job that used them all ended with "The agent's process stopped unexpectedly", which read like a crash. It now says the reply stopped at the step limit, that everything done so far is kept, and that "continue" picks up where it stopped.

- **Tiger Teams work with several members at once.** Members work at the same time, but the war room used to pour everything into whichever card was newest: some members' cards stayed empty, as if they had skipped their turn, and their replies showed up under someone else or under the coordinator. Each dispatch now has its own card, headed by its task, with that member's tools and reply. Every team also gets a shared folder, `share/common/tiger-teams/<team id>`, that every member can read and write, sandboxed or not, and the coordinator is told to put the team's files there; a draft the coordinator saved in its own folder was invisible to sandboxed members, so their first round failed. A team now keeps working when its page is closed, reloaded or loses its connection (it used to stop eight seconds later): the page follows it again and redraws what it missed, and a team opened later is redrawn card by card from its own history. Only Stop ends a team early, and the page says "Stopped". One member's failure no longer ends the whole team: the coordinator is told why, in plain words, and carries on; a member that is busy with another conversation is waited for, up to ten minutes; a roundtable skips a participant that can't speak; and a challenger that can't review stops the run with the reason, so Resume runs only the review again. Failures that must stop a team still do: a Stop, an action whose outcome is unknown (it may have changed something, so it waits for you to check), and a required data source that failed. A read-only tool that fails (Read, Grep, the team's archive) is just an error the agent sees, not a stop that needs the operator. Members on a Claude subscription model are answered through the Anthropic API key in a team: the war room now says so when the team starts (or warns that they will fail without a key), and their use is booked as API spend, so the monthly credit meter counts it.

- **The phone app no longer throws away a message you're typing.** When a new version of the phone app arrived, or the hub restarted, the app reloaded itself as soon as no reply was streaming, and whatever was in the message box was lost. Now each chat keeps a draft of its message box, so a reload, a restart or switching chats brings the text back, and a send clears it. The app also waits to reload while you're typing (the box is focused or holds text), for up to ten minutes.

## [5.6.0] - 2026-10-21

Five changes since 5.5.1: the phone's Send button and keyboard, the Claude plan figure, a monthly API credit meter, safer updates, and a test that no longer fails at random. A hub on 5.5.1 gets them by pressing Update.

- **The Claude plan figure no longer drops to about 1%.** After any reply on the Claude subscription, the plan chip and badges could read "Plan 1%" for a week at 76%, until the next check put it right. The Claude client reports usage with each reply as a fraction (0.76), and the hub stored it as if it were a percentage. It's now converted, so the chip, the warnings and the Settings → Claude plan box stay on the real figure.
- **The phone's Send button takes the whole touch.** On a phone the first tap on Send could still only close the keyboard, leaving the message in the box. The Send and 🔔 buttons now cancel the touch itself and handle it themselves, so the browser can't turn it into a scroll or move focus off the message box. Once the message has gone, the box lets go and the keyboard closes; a tap with nothing to send leaves it open. As on any button, sliding off before letting go does nothing, and only the main mouse button counts. Mouse, keyboard and screen-reader activation still send, and a screen reader's send closes the keyboard too.
- **See your monthly API credit at a glance.** Set a provider's monthly credit in Settings → Money and safety → Spend: an amount, and the day it renews. One example is the API credit that comes with a Claude Max plan. A chip beside today's spend then reads "credit $41.20 of $200". It turns amber at 75% and rose at 90%, and its tooltip names the provider and the period. On the phone, the same figure sits at the top of the ⋮ menu. It counts calls made through the hub, at the cost its spend ledger books, so the provider's billing page stays the exact figure; calls with no known price are listed apart, not counted as free. Claude subscription turns never count. Admins only; nothing shows until an amount is set.
- **Updates install packages safely, and say so when they can't.** When an update changes the hub's packages, the in-app updater used to run a plain `npm install`. That ran install scripts, could rewrite the lockfile (which then blocked the next update), and on failure still reported success, so the page restarted the hub into code whose packages were missing. Now it installs the way the installer does: `npm ci --omit=dev --ignore-scripts`, then a rebuild of better-sqlite3, using the npm that ships with the hub's own Node. npm gets only the environment it needs: none of the hub's keys or tokens, nor the desktop's SSH agent or keyring. The packages for the incoming code are installed in a side folder before any code moves, and they replace the old ones only once every dependency is in place and the database module loads. So a hub stopped during a slow install still starts, on its old code with its old packages. If the install fails, nothing changes and the update says why in plain words; the pages and `mymaestro update` restart only after a successful update. A channel switch that changes the packages now installs them too, a package missing from an install is put back by the next update, and two updates can no longer run at once, from the pages or `mymaestro update` (if an update is ever killed mid-way, its lock file is named in the message, to be deleted by hand).
- **A job-runner test no longer fails at random.** It cancelled a job before the job had recorded its process, then deleted the job's folder while the job was still starting, which collided on busy machines (seen once on GitHub's test runner). It now waits for the process to start and to be gone.

## [5.5.1] - 2026-10-21

A security release. For a hub on 5.5.0, this is the only change.

- **Security: Node.js 22.23.4.** Node.js issued security fixes on 2026-10-21 (the highest rated HIGH for the 22.x line), touching outgoing HTTP connections, DNS lookups, TLS checks of IP addresses and Brotli decompression. New installs now get Node.js 22.23.4 (its checksums taken from nodejs.org's signed list), and the automatic tests run on it. An install made with the one-line installer keeps its own Node.js until the installer runs again: running the same one-line command again updates that install in place to the newest version of its channel, replaces its Node.js and keeps your settings, agents and data (an install that follows experimental adds `bash -s -- --channel experimental`). The installer now refuses to move an install whose branch has commits of its own that GitHub does not have. A hub that runs on the computer's own Node.js gets the fix from the system's updates; restart the hub afterwards. Hubs no longer miss this quietly: once a hub has this update, a Node.js older than its line's last security release turns the security check red when Node rated that release HIGH or CRITICAL (the admin banner shows it, with the exact fix for that install), and Maestro raises it with you at the start of its next reply and offers to do the upgrade, which it does only once you agree.

## [5.5.0] - 2026-10-19

Everything since 5.4.0 (2026-09-22). For a hub that was already on the previous stable (2026-10-18), only the first five entries below are new.

- **Tool calls stand out in the phone app.** In a reply, each tool call used to be grey code-style text that was easy to mix up with the reply. It is now light blue on a faint blue panel with a blue bar, with the tool's name in bold ("✓ **Bash** · grep -c error server.log"). A call that failed is red. The reply's own text is unchanged. Phone app version v50.
- **Claude on an API key no longer fails while it thinks.** Claude 5 models think by default, and while they do, Anthropic's stream carries only a keep-alive ping about every 30 seconds and hands over the whole thinking block at the end (measured on `claude-fable-5-1` at effort Max). The hub's stream reader dropped those pings, so its two-minute silence timer cut off any longer think as "The model returned nothing (empty stream from anthropic)", about every other turn for an agent on Max effort. Now:
  - **Thinking keeps the connection alive:** every event without output passes a keep-alive to the silence timer. A connection that really goes silent still closes, with "Anthropic sent nothing at all for 120 seconds" in place of "returned nothing".
  - **Anthropic's own errors are shown:** an error inside an open stream (for example "Overloaded") now says the provider is busy, instead of "returned nothing".
  - **Room to think:** Claude 5 models (Fable, Opus, Sonnet, Haiku) may now use up to 128,000 output tokens, the API's own limit (it was 32,000). Above Medium effort a turn gets at least 64,000 unless the agent has its own Max tokens or the hub's Max tokens was lowered below its 32,000 default; tokens are billed only as used.
  - **No paid retries of an empty think:** when thinking uses the whole allowance and nothing was written, the turn stops and explains (send again, or lower the effort). It used to ask the model to "continue" up to five times, and each time the model started thinking again from scratch.
  - **The right context window:** Claude models on the API were sized at the 128,000-token default, so long conversations lost recent turns they had room for. They now get the same window as on the Claude client: 1,000,000 for Fable 5, Opus 4.7+, Sonnet 5+ and Haiku 5.5, and 200,000 for older models.
- **Settings in six groups instead of one long list.** The ⚙️ panel's 17 sections are now folded into **Status** (setup checklist, security check), **AI models** (providers, OpenRouter, Claude plan, local models, auto model classifier), **Agents** (defaults, sandboxes, member permissions, approval cards), **Notifications**, **Tools and data** (web search and fetch, data connectors, modules) and **Money and safety** (spend, emergency stop). The groups start closed. Each header has a one-line summary, for example "Setup: all good · Security: 6 warnings", "5 provider keys · OpenRouter: 10 models · Fable 100% this week", "Today $4.12 · no daily caps". Click a header to open it; this browser remembers which groups you left open. A search box at the top shows only the sections that match (for example "sandbox", "push", "privacy"), opens their groups and marks them; Escape or clearing it puts the groups back. **Status opens by itself, its summary in red, when the setup checklist or the security check finds something critical.** Links into Settings open the right group first: the Claude plan badge, today's spend in the header, and the setup and security banners. A group the hub opens by itself (a critical finding, a link, a search) is not remembered as your choice, a red Status stays in view during a search, and the summaries follow changes made inside Settings. Desktop page only.
- **A message lost on the way is no longer answered with an older reply.** When the connection dropped as a message was sent (desktop or phone app), the page looked for the message in the agent's history by its words alone. So a message the hub never received, with the same words as an earlier one (a second "Build it"), was answered with that earlier message's reply, hours old. Now a history entry counts only if the hub saved it after the message left; the send time is read on the hub's own clock (the history response's Date header), so a device clock that is off doesn't matter. A message the hub has no record of says so and goes back in the message box, with a hint to reload the chat before resending if unsure; one it did get still shows its own reply when the connection comes back. Phone app version v49.
- **Automatic tests on every pull request.** A GitHub Actions workflow (`.github/workflows/tests.yml`) runs the full test suite on each pull request into `dev` or `main`, on each merge into them and on demand, installing as the installer does (Node 22.23.3, packages without install scripts, then a rebuild of better-sqlite3). Its actions are pinned to full commit hashes, its token is read-only, and no run after a merge is ever replaced by a later one. `npm test` is now that suite (`scripts/run-tests.js`: every test file at any depth except the two that need a running hub or real agents, skipping hidden files such as macOS `._` copies; it stops if it finds none). Two integration test files that had been left out are back, with their stale expectations updated, and two tool-policy tests no longer assume the hub sits in `~/agent-hub`. `CONTRIBUTING.md` and a pull-request checklist describe the flow.
- **Know whether a model will work before an agent depends on it.**
  - **The hub remembers what each model did.** When a reply fails for a reason that belongs to the model or its provider account (blocked by the privacy setting, can't use tools, gone, key refused, out of credit, local server not running), the model gets a mark in every model picker, desktop and phone: "nemotron-3.5-super-vl:free · API $ — ⚠ blocked by the privacy setting". The next reply that works clears it. Passing trouble (rate limits, busy servers, the network) leaves the record alone.
  - **A quick test before switching.** Moving an agent to a model this hub hasn't seen answer first sends one tiny request through the same route the agent will use, with one tool to call. It costs a fraction of a cent, and nothing when refused. If the model is refused, or answers without using the tool, you see why and what to do, and choose whether to switch anyway. Claude and Codex subscription models are not tested per request. The agent settings page's ⚡ Test button runs the same test.
  - **Warnings in "🔎 More OpenRouter models…":** free versions say when the privacy setting blocks them and name the paid version; models that can't use tools or whose context window is too small for the hub's instructions say so; models that worked here show "✓ Works here". Blocked ones are listed last.
  - **An agent that consults a failing agent** now gets the same plain explanation the person sees, not the raw provider text.
  - **Fixed:** the spend log recorded every failed API reply as successful.
- **Errors that say what to do.** When a model's provider refuses or fails a reply, the chat used to end with the raw text (`[Error: Provider 404: {"error":{…}}]`). It now says what happened and what to do, with the provider's own message on a last "Details" line. Examples: a free OpenRouter model blocked by the privacy setting suggests the paid version and its price; an empty account says where to add credit; a refused key says where to paste a new one; a conversation too long for the model says how to start a new session; a local model server that isn't running says to start it. Plain rules over the status and the message, so it works when every provider is down. The explanation is saved with the reply, so a reload or another device shows it too, and failed replies no longer become session notes.
- **Every OpenRouter model from the chat header, on the phone too.** The model picker lists only the OpenRouter models ticked in Settings → OpenRouter (8 by default, out of about 400), and the phone app had no way to reach the rest. The OpenRouter group in the picker now ends with **🔎 More OpenRouter models…**, on the desktop and in the phone app. It opens a search over OpenRouter's whole catalogue: tool-capable models newest first (models without tools on request), each with what it can do, its context window and its price. Choosing one switches the agent to it and adds it to the OpenRouter list, so every picker offers it from then on. If the hub could not keep it in the list, the confirmation says so. Admins only, like the picker.
- **Reasoning effort for OpenRouter models.** The effort picker in the chat header (desktop and phone) now also shows for OpenRouter models that take a reasoning level (OpenRouter's catalogue says which, the same flag the hub already used to send it), and hides for those that don't. The level goes to OpenRouter as `reasoning.effort`; these models take low to high, so Extra high and Max are sent as High. The pages read the flag from the OpenRouter list (admins), so the picker appears a moment after the chat opens.
- **OpenRouter's "latest" aliases can be saved.** Ids such as `~x-ai/grok-latest` (which follow a vendor's newest model) were dropped when the OpenRouter list was saved, from Settings as well; the list now keeps them.

- **OpenRouter as a provider.** One key (Settings → LLM Providers, or the Welcome page's API-key step) gives agents models from many vendors (Grok, DeepSeek, Kimi, Qwen, Mistral, GLM, Llama, MiniMax, and Claude, GPT and Gemini too), as `openrouter/<vendor>/<model>`, with the same tools, memory and policy as every other agent (the hub's own tool loop). **Settings → OpenRouter** lists OpenRouter's catalogue with search (🛠 tools, 🧠 reasoning, 🖼 images, window, price): tick the models the pickers offer; until you do, the hub offers the newest tool-capable model of each vendor it has no key for. Each call's cost comes from OpenRouter and goes into the daily spend; Claude models through OpenRouter get the hub's cache breakpoints; reasoning effort (low, medium, high) works where the model takes it; context windows and image support come from the catalogue. **Privacy:** by default the hub asks OpenRouter to use only providers that do not store or train on prompts (a switch in the same box). The key is checked with OpenRouter's free key lookup, never by spending.

- **Phone notifications only when you want them.** Finished replies no longer notify your phone on every turn (they did for every agent, including the ones Maestro consults behind the scenes). While a reply is running, a **🔔 Notify me** button sits next to the Interject button, by the message box, on the desktop and on the phone (it disappears as soon as the reply is done): tap it and you get one notification when that reply is done, on your own devices; tap again to cancel. It works for any running reply (started on the desktop, the phone, a scheduled task or an alert), and every screen you have open shows whether it is on. A question an agent asks you (or an approval) notifies only once it has waited **3 minutes** unanswered; change or turn that off in Settings → Notifications (`settings.notify.questionAfterMinutes`). Question reminders go to the agent owner's devices (a member's own agents notify that member only). Members can now also read their own agents' running-turn view.

- **Agents' questions reach the phone app.** A question an agent asks (ask_user) now appears in the phone app also when it was asked before the app joined the reply (the app was closed, or opened in the middle of a turn: joining a running turn fetched the question and dropped it), when it arrived while another screen was open (it was parked under the wrong name and never shown), and after the chat is closed and reopened (the unanswered question is put back). A question for a chat that is not open shows a notice, "❓ Maestro is asking you something. Tap to answer.", that opens the chat.

- **`mymaestro` finds its service on more machines.** A broken link among the user's service files (left by a removed service; `gnome-remote-desktop.service` on Ubuntu, for example) stopped the search, so on installs without `data/install.json` (those made before the installer) `mymaestro start` started a second, unsupervised copy instead of the service, and `restart`/`status` lost track of it. Unreadable files are now skipped, on Linux and on a Mac.

- **The Welcome page knows whether Claude is ready.** When Claude Code is on the computer, the AI step checks its sign-in by itself (one quick question), so a signed-in owner sees ✓ and Continue without pressing anything, and a signed-out one sees the sign-in steps. Resuming setup and "an AI is connected" now count Claude only when it is really signed in (its saved sign-in or, on a Mac, its Keychain entry exists) or a Welcome check passed (`claudeOkAt` in `data/welcome.json`), no longer merely because the `claude` program is installed. The installer says in one line whether Claude Code is on the computer and signed in. A failed Claude or API-key check now shows what to do, with the provider's own message under Details (it used to show only the raw message, such as "Not logged in · Please run /login"). A Claude check is no longer reported as a local engine in `GET /api/welcome/state`.

- **Setup resumes where it stopped.** Signing in to Claude can open its page in the same browser tab as the Welcome page, and a new owner had no way back. Now the hub remembers that setup started (`data/welcome.json`) and, until Maestro's first answer or "Skip for now", its address sends the administrator back to the Welcome page at the step they reached; the installer's Desktop shortcut opens that address and the installer says so. The Welcome page shows how to get back on every step, warns in the Claude card that sign-in may take over the page, checks Claude by itself on return, re-reads progress after the Back button, and offers "Skip for now" and "Use a different AI".

- **The code is public:** https://github.com/mymaestroai/mymaestroai (license unchanged: PolyForm Noncommercial 1.0.0). The installer clones it without a sign-in: `curl -fsSL https://mymaestroai.ai/install.sh | bash` (the website serves the same script as install/install.sh; hubs installed from the old private repository move with Update, or with https://mymaestroai.ai/move.sh when Update says "Update blocked"). SECURITY.md says how to report a security problem privately (GitHub private vulnerability reporting). The repository starts with a fresh history; installs that followed the earlier private repository move to it with an update.

- **Phones and second computers follow a running reply live again.** The hub refused its live event stream to every page opened through the tailnet address (`*.ts.net`, how the phone and other computers reach it through Tailscale Serve) unless that name was listed in `HUB_ALLOWED_HOSTS`, which only `tailscale-setup.sh` writes. Those pages fell back to slow polling: a reply's text arrived in jumps and its tool calls never showed. Tailscale names are now accepted, as the rest of the hub already did. Also: a page that follows a turn without a live stream (refused, asleep, a proxy that buffers) fetches the turn every 4 s; the phase bar ("Running Bash · 12s"), the token counter and the context line now reach every window that follows a turn (new event `turn_progress`, also in the turn view), also once the sender's browser has gone; a reply saved in progress (every 5 s) is flagged in `/api/history` (`inProgress`) and no longer shows as a text-only copy above the live turn; the history copy never rolls the live text back; the phone's header keeps the line under the agent's name for what it is doing (effort, plan and context moved to their own row; the Stop button is a square on narrow phones).

- **A reconnected reply reads like a live one.** After a reload, a reopened chat or from another device (desktop and phone), the running reply shows its text and its tool calls (and workers) in the order they happened, as it does for the window that started it; the phone now lays out its own replies that way too (it used to put every tool call above one block of text). The hub records where in the reply each call started (`item.at` on `turn_activity` and `GET /api/agents/<name>/turn`). Saved replies keep the tool calls of their turn (`activity` on the assistant entry in `data/conversations/<agent>.jsonl`, offsets in the saved text, output clipped, at most 120 per reply), so history shows them too after any reload. Text that resumes after a tool call starts a new paragraph, so saved replies no longer glue sentences together ("Checked.Found it."). Older history is unchanged.
- **One name: My Maestro AI.** Every place a person or an agent sees the product's name now says My Maestro AI: page titles and headings (the desktop sidebar, the phone app's top bar, which keeps the full name next to the owner picker on narrow phones), restart dialogs, push notification titles, the authenticator label for new two-factor enrolments (existing entries keep their old label; the codes keep working), agent prompts and new agents' IDENTITY.md, generated config comments, the startup banner, README, LICENSE (commercial licensing through www.mymaestroai.ai), NOTICE and the hub map. Internal names (the install folder, `data/` files, settings keys, the `agent-hub` tool server, the Hyperliquid agent name) are unchanged, so existing installs keep working.
- **Removed: an unused exchange add-on** (a module that was never used with a real account) and the last mentions of the old delegation bridge. The modules framework is unchanged; its tests use the fixture module in `test/fixtures/modules/`.
- **Pre-publication scrub** (Sentinel's review of 2026-10-17, items 1-12): test fixtures no longer use this machine's Tailscale addresses, ports or tailnet name, a real Slack channel id, a test user named after the owner, or a family case (mobility aids, a deed, a power of attorney, lab values); install-specific agent names in tests and defaults are neutral (the Telegram default is the lead agent only). Removed: the leftover workplace usage dashboard (`/ai-dashboard`, its API stub and public route prefix, the Snowflake settings block), `PORTING-GUIDE.md`, and a stock tiger image whose licence does not allow redistribution (the Tiger Team page uses the project's own SVG). The Maestro user template is written for a household instead of a workplace. `scripts/clean-bundle.sh` builds from tracked files only (`git archive HEAD`), so files in the working folder never reach a bundle. The installer sets the code's GitHub location in one variable (`REPO_SLUG`, `MM_REPO_SLUG`); README and installer texts no longer assume a private repository.
- **Claude plan: warnings instead of silent model switching.** When a weekly allowance of the Claude subscription (Fable, Opus, Sonnet, or all models) passes a warning level (default 75% and 90%, `settings.planWarn`), the hub says so once per level: a chip in the sidebar header ("⚠ Fable 90%", click for the Settings box), a push to admins' devices (push subscriptions now record the account that registered them), and one line in each affected agent's next reply. Every chat with an agent on the Claude subscription shows its usage next to the model ("Fable 90% this week", gold past the first level, orange past the last; "Fable 90%" in the phone header); no pop-up. Brief toasts on the desktop now appear near the top instead of over the message box. **Settings → Claude plan** shows the windows with their reset times, the levels, and every agent on the Claude client with a model picker. The automatic switch to a cheaper model (`settings.planFallback`) is now **off by default**; turn it on in the same box. A refused turn says to pick another model instead of promising a fallback.
- **Context size always visible.** The line under each chat's toolbar shows the context from the first reading on ("context 29% · 275K of 950K tokens · compression: on at 90%") and moves during a reply; it used to appear only past 50% and vanished after every compression. The phone shows "N% context" in the chat header.
- **One-line installation.** One command (see Quick Start in the README; the script is `install/install.sh`) installs My Maestro AI on a Mac or Linux machine without sudo: its own Node.js 22 (SHA-256 pinned per platform), the code with git, packages (`npm ci --ignore-scripts`, then the database module), private `.env` and `data/`, a service that starts it by itself (systemd user unit with linger, or a launchd agent), the `mymaestro` command, and the Welcome page in the browser. For a private repository it uses the user's GitHub SSH key or a read-only token kept in a 0600 file. `--dry-run` changes nothing; `--uninstall` keeps your data.
- **Welcome page** (`/welcome`, replacing the old setup wizard): the first account needs the one-time setup code the installer prints (`data/setup-token`; `mymaestro setup-link`), so no other program on the machine can claim the hub; then two-factor with recovery codes, one AI proven by a real request (a Claude subscription check, an API key listed without spending, or a local engine), and Maestro. `/setup` and `/setup-admin` redirect there; the old routes that rewrote `.env` wholesale are gone; an empty `.env` no longer counts as configured. **Upgrade note:** an install with no account yet needs the setup link to create one (`node scripts/hub-cli.js setup-link`, or the line in the server log).
- **Maestro's setup interview.** A fresh install's Maestro interviews the owner: who they are, which agents they want (Doc, Counsel, Developer, Personal Assistant, others), the model for each (it picks from what the install can use; the lead agent's brief now lists the models it can assign), their personalities; it builds them, runs a sample task with each, walks through the phone app (Tailscale), and says plainly that nothing needs a restart.
- **The `mymaestro` command** (`scripts/hub-cli.js`, `lib/service-manager.js`): status, start, stop, restart, logs, open, setup-link, update, doctor (including a real Claude sign-in test), backup, reset-2fa, service install/remove, uninstall. Works while the hub is stopped, and finds the service of installs made before the installer.
- **Help.** A **?** button at the top right opens Help beside the chat (also in the phone menu and on the sign-in page): creating and changing agents, models, reminders, files, family members, the phone app, and what to do when something is wrong. A Claude turn that fails because the sign-in is missing or expired now says how to fix it, in the chat.
- `scripts/tailscale-setup.sh` works on Linux as well as macOS and restarts the hub through its service. Browser tabs and the phone app are named My Maestro AI.
- **Removed:** `setup.sh` (asked for Node 18 and wrote provider keys to a world-readable `.env`); the installer and the Welcome page replace it.

- **Task scheduler view.** The 📅 panel opens on what is live: active or paused scheduled tasks, running background jobs and enabled TASKS.md tasks. A bar at the top switches to **Last 24 hours**, **Last 7 days** or **Everything** (past runs appear under a time range), turns whole sections on or off, and opens the new-task form, which now stays closed until you ask for it or edit a task. Each trimmed section says what it is not showing ("Not shown: 16 done, 10 cancelled") with a link to everything. The choice is remembered per browser. Scheduled tasks now report their last change time, so a task cancelled today counts as today.
- **Update channels.** The Update dialog now asks, every time it opens, which channel to follow: **stable** (branch `main`, promoted code) or **experimental** (branch `dev`, the latest work). The current channel is preselected and the dialog shows what the other would add or leave behind; choosing it switches branches and updates in one step, and you can switch back the same way. Branch names can be overridden with `HUB_STABLE_BRANCH` / `HUB_EXPERIMENTAL_BRANCH`. The lead agent's "this hub" brief names the branch and channel. The phone app gains the same **Update hub** entry in its menu (admins only), with the channel question, the incoming commit count, and the restart that follows.
- **Security check.** Settings → Security check reviews the installation's security configuration and says what to fix: accounts and two-factor, exposure (bind address, Tailscale Serve or Funnel, tunnels, notification endpoints), secret file permissions with a one-click tighten, secrets in git, personal credentials in the hub user's home, agent policy overrides and folder reach, member agents on the host, approval cards, web-fetch private access, container hardening, the Claude sign-in inside containers, API tokens, root (sudo without a password, the docker group, grants, the audit), services open to the network, SSH, backups, the Node.js line, a pending restart, local edits and the lock file. It runs nightly (`HUB_SECURITY_CHECK_HOURS`), a red banner names anything critical, and `node scripts/security-check.js [--json] [--fix-modes]` runs the same check from a terminal with no hub and no agent (exit 2 critical, 1 warnings, 0 clean). Reviewed with the security agent; nothing it prints is a secret.

- **Removed: an unused delegation bridge** (its files, routes, desktop worker tabs and settings). Nothing in the hub used it, and it had been the one route handled before the login gate.

- **Sandboxed agents stay inside for background work.** A sandboxed agent's `run_job` (and `Bash` with `run_in_background`) now runs inside its container through `docker exec`, with the job's working directory checked against the box's folders; a cancel or timeout stops the process inside the box too; when the sandbox is unavailable the job is refused instead of running on the host. Every admin-side container also mounts `share/common`, one folder the owner's agents share. Changing an agent's folders, sandbox mode or hands rebuilds its container on the next turn.

- **Root grants: the operator can hand one agent root for a while.** On an agent's settings page (Tool policy → Root) an admin grants root for 15 minutes to 24 hours with a note; the grant is enforced by the policy gate on the agent's next root command, expires on its own, can be revoked at once (there and under Settings → Approval cards → Root grants), and is written to `data/root-commands.jsonl` and the hub's audit table. Never for a member's agent or for an agent whose shell runs inside a container; the hub's own service identity cannot create one, so no agent can grant itself root. `lib/root-grants.js`, routes `/api/root-grants`.

- **Root is the lead agent's alone, and visible.** The policy gate recognises `sudo`, `doas`, `pkexec` and `su` at the head of a shell command (in `Bash` and `run_job`, under any tool prefix): the command is at least an admin action (the inner command can make it destroy), every root command is written to `data/root-commands.jsonl` with its outcome, and any agent other than the lead is refused outright, whatever its admin rule says. New setting `approvalClasses` (Settings → Approval cards → "Always ask for"): the listed kinds (root commands, wallet and exchange, destructive, hub data, sending) get an approval card even while cards are off overall, so the owner can confirm each root command without turning every card on.

- **Security, first batch (from the 2026-10-16 architecture review).** *Static files:* an allow-list of the UI's pages and assets (`lib/static-files.js`, real path inside the install) replaces the fallback that served any existing file under the install folder (`.env`, `data/`, the release tarball) to any signed-in user. *Policy gate:* the hub's hands under their MCP names (`mcp__hub__Bash` …) classify exactly like the client built-ins (they fell through to "read", so an agent on hub hands was never gated); `RestartHub` is an admin action; on the gateway path the gate resolves relative paths against the same directory as the hands; temporary workers use their parent's sandbox and carry its owner; a consult's owner check runs before any stand-in worker. *Requests:* a malformed cookie or path escape answers 400 instead of ending the process. *Access:* `/v1` refuses admin sessions that have not finished two-factor; a token sees only its agents' turns; a member changes an agent's model only within `memberModels`; a member's agent never runs Codex with its sandbox bypassed; browsers and tokens cannot set the hub-internal chat fields (`image_files`, `consulted_by`, `origin`; members also not `override`, `ephemeral`, `tiger_team`, `consultation_depth`); `walletOwner` is no longer accepted by `POST /api/settings` (`HUB_WALLET_OWNER` or the settings file); when no lead is flagged, a member's assistant is never a lead by default. *WebFetch:* private addresses are refused for everyone by default (`webFetch.allowPrivate` default `none`; `admin` restores the old behaviour); the hub's own port, its local model ports and link-local/metadata addresses are never fetched whatever the setting; hex IPv4-mapped IPv6 addresses are recognised. *Downloads and headers:* HTML/SVG/XML/script files from the Files panel are always attachments and inline text documents are sandboxed; every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: SAMEORIGIN` and a baseline Content-Security-Policy (`base-uri`, `form-action`, `object-src`; a script policy follows once the pages drop their inline handlers). *On disk:* settings, OAuth tokens and `.env` are written owner-only and the `.env` writer strips line breaks. *Loader:* the hub's own installed SDK copy is preferred over a newer global install.

- A model call that returns nothing at all (no text, no tool call, no finish reason, no usage) is no longer saved as a blank reply. For a local engine, which may still be loading or whose proxy is re-reading its config, the same request is sent again after 2.5 s and once more after 6 s, with a notice in the chat; otherwise, or after a third empty answer, the turn ends with a visible error. Proven on a test hub with an engine that answers its first call with a non-stream body.

- **Local models: one proxy for every local engine** (lib/local-models, `/local-models` page, provider `local/`). The hub installs a pinned, checksum-verified llama-swap release and writes its config from a registry the owner edits on the page: llama.cpp models (GGUF, with vision projector and speculative draft files), NInfer models (`.ninfer`), or any command that serves an OpenAI-compatible API on `${PORT}`. The proxy starts the engine a request needs, keeps the model loaded while in use, swaps on a different model and unloads idle ones (per-model or global idle timeout); it runs detached, so loaded models survive hub restarts, and starts with the hub when switched on. The page detects engines (llama-server from the hub's own build, PATH, Homebrew or LM Studio's bundled binary; ninfer-serve), builds llama.cpp for the machine as a background job (CUDA when present; brew on a Mac), scans model folders, loads, tests and unloads models, shows the proxy log, and refreshes the hub's model list. Models appear as `local/<id>` everywhere a model is chosen; they are free in the ledger; the registry's context window feeds the elastic context; the setup checklist reports a missing proxy or engine.

- **The hub map for the lead agent** (`docs/HUB-MAP.md`): a complete operational map of the software, written for the agent that helps with setup and configuration: where every file and folder is, what each `lib/` module does, every `.env` variable and settings key, accounts and access (roles, sessions, API tokens, exposure rule), the agent record and workspace, turns, memory and context on each model route, tools and the policy classes with the role defaults, sandboxes, extensions, the API by area, a troubleshooting table and sixteen step-by-step setup recipes. The shipped Maestro template (`templates/workspaces/maestro/SOUL.md`) now tells a fresh install's Maestro to read it before any installation, configuration or repair conversation. The lead agent also gets a short **"this hub" brief on every turn** (`lib/hub-map.js`, all three model routes): version and commit, when the process started and whether code changed since (restart pending), install and hub-home paths, port and exposure, supervisor, accounts, agents by category, providers with keys, Claude sign-in, sandboxes, the setup-checklist summary, the operating rules in one line and the map's table of contents. The text is stable between state changes, so a resumed Claude session is re-sent it only when something changed; `hubBrief: false` in settings turns it off. The full map is never loaded automatically.

- **API tokens for programs** (lib/auth tokens, lib/access TOKEN_ROUTES). A script, bot or dashboard that calls the hub signs in with `Authorization: Bearer hub_…` instead of a person's session. An admin creates tokens on the Users page ("API tokens for scripts") or with `node scripts/hub-token.js` (works with the hub stopped, `--out` writes the secret to a file with mode 600). Each token names its scopes (chat, interject, status, wallet-executor, openai-api) and, for chat/interject, the agents it may address; by default it is accepted from the hub machine only (a request through a proxy such as Tailscale Serve does not count); optional expiry; revocable; shown once, stored hashed; creation, revocation and use are audited. Calls outside the scopes get 403 token_scope. The OpenAI-compatible endpoints (/v1/models, /v1/chat/completions) now require a token with the openai-api scope or a signed-in admin once accounts exist (they had been open to anyone who could reach the port). Why: cron bots written before accounts existed had been refused with 401 for days and read the refusal as "agent busy".
- **Old password login retired once accounts exist.** HUB_AUTH_USERNAME/HUB_AUTH_PASSWORD (an admin without two-factor, compared with plain `===`) are honoured only while the hub has no accounts; with accounts they are ignored, the hub warns at start and the setup checklist asks to remove them. Network exposure (HUB_BIND_HOST) with accounts requires an admin with two-factor enabled; the hub's own loopback calls no longer attach the pair (they carry the per-process service token).

- **Reasoning effort per agent** (lib/effort): Default, Low, Medium, High, Extra high, Max. Chosen next to the model in the chat header (desktop and phone) and on the agent settings page; admins only (members see the level their admin set; the field is not member-editable). Translated per route, checked against the live APIs: Claude client (Agent SDK `effort`) and Anthropic API (`output_config.effort`) take all levels; OpenAI API and Codex (`reasoning_effort` / `model_reasoning_effort`) top out at xhigh; Gemini at high; non-reasoning OpenAI models and local servers get nothing, and the pickers hide for them. OpenAI refuses function tools with reasoning_effort on /chat/completions, so such turns go to /responses. Proven with real turns on all five routes (the Claude client reported CLAUDE_EFFORT=low). Before this, Claude agents ran at the client's default (medium here).
- Phone app: change an agent's model from the chat header. Tap the model line under the agent's name (▾): the phone's own picker lists every model the hub can reach, grouped like the desktop (Anthropic · Subscription, Anthropic · API $, OpenAI · Subscription (ChatGPT), OpenAI · API $, Google, Perplexity, Local); same route as the desktop; admins only; a toast confirms (or says the switch happens after the current reply). Also fixed: the header Stop button showed on idle agents (the button style overrode the hidden flag). App cache hub-mobile-v30.
- **Resumed Claude-client sessions now see context changes** (lib/context-refresh). The Claude client keeps the system prompt a session started with; on resume the hub's fresh personality, Records, memory and settings text was ignored, so an agent never saw anything changed after its session began (a canary Record was invisible; the reported system-prompt size never moved). The hub now remembers, per agent and session, what the session has received and puts only the changes at the top of the next message (<hub_context_update>: changed sections in full, appended records as the appended part, removed ones listed; oversized ones named with "read the file"). A session with no baseline (every session older than this change) gets the full current context once; a client-side compaction resets the baseline. Per-message search hits now travel with the message on this path too. Proven on a test hub: a Record and a personality rule added mid-session were seen and followed on the next resumed turn, with no resend after that.
- **Modules**: optional capabilities with a guided setup (Modules page). One folder per module (modules/<id>/: module.json, setup.json, optional index.js; format in modules/README.md); core in lib/modules (manifest validation, pinned npm installer with scripts off, step engine: explain / outside / install / secrets / check / settings / grant / finish, state in data/modules.json). A module runs as a data connector whose command is lib/modules/mcp-guard.js: unlisted or "off" tools are hidden, the module's guard() checks every call with live settings (invalid values fall back to the safe default), money calls are reserved before they go out and run one at a time, every non-read call is logged with secrets blanked; batched JSON-RPC, reserved ids and id-less calls are refused. Money modules reach wallet agents only, never member agents; module connectors cannot be edited from the Connectors page; module changes are refused from the hub's internal service identity. Connectors: "money" tool class, one start at a time per connector. Setup checklist lists unfinished modules.
- A chat turn for an agent that does not exist is refused with 404 ("No agent named …") instead of running on a default model under that name, which hid lost agent records.
- Prompt caching on every API-key route. Anthropic: cache breakpoints on tools, system prompt and the latest message (settings.promptCache {enabled, ttl 5m|1h}). OpenAI: per-agent prompt_cache_key (hashed). All gateway providers: the opening of each request stays identical between calls: past messages carry absolute times instead of "[5m ago]" (which changed every turn and defeated every provider's cache, NInfer/LM Studio prefix caches included), old messages are dropped in blocks of 12 instead of one per turn, and per-message search hits travel with the current request instead of the system prompt. Usage counts cached reads/writes (Anthropic cache fields, OpenAI/Gemini prompt_tokens_details.cached_tokens); the ledger prices them at cache rates; a [cache] log line per turn. Measured on a throwaway hub: Claude API 98-99% of input from cache after the first turn ($0.097 -> $0.007 per tool turn on Sonnet 5.5); GPT-5.5 94-96%; Gemini at Google's discretion (0-44%). Subscription agents were already caching (verified in the client's usage records) and are unchanged.
- Creating agents at the same time no longer loses some of them: createAgent re-reads the agent list after the personality step (a model call of several seconds) instead of saving the list it read before it.
- anthropic/ (API key) route: tool use works. The hub's OpenAI-format history is now converted to Anthropic's format (assistant tool calls -> tool_use blocks; tool results -> tool_result blocks in one user message, ahead of any note or image the hub adds; consecutive roles merged; a tool call left without a result answered as not run). Before, the second model call of every tool-using turn failed with 400 "Unexpected role \"tool\"" (reported by a tester running a cloud install). Proven against the real API: parallel tool calls, results, a follow-up turn.
- Token usage on the gateway path: the Anthropic stream reports input (incl. cache) and output tokens, OpenAI and Google streams ask for usage, and the tool loop books each turn's provider-reported tokens (summed over its tool rounds; Gemini's running totals counted once, thinking tokens included) so the ledger prices API-key turns instead of booking them at $0. Anthropic max_tokens now maps to finish_reason length, so the existing cut-off resume applies.
- Update button: a rewritten GitHub history (for example after personal details were scrubbed) is recognised instead of reported as hundreds of "local commits not pushed". Local commits are matched to their rewritten copies by author and committer time plus subject or changed files; the dialog explains it and offers "Move to GitHub's History & Restart" (old position kept as a backup/before-rewrite-<time> branch; files the new history stops tracking are copied to data/backups/update-<time> and kept when now ignored; data/ and workspaces/ untouched). Commits with no copy upstream are listed and need a tick; plain local work stays blocked. Copies still on the old Update code need the one-time `git fetch origin && git reset --hard origin/main`.
- Settings: a hand edit of data/settings.json (walletAgents, walletOwner, teamTemplates and other settings the UI does not offer) is picked up while the hub runs and is no longer overwritten by the hub's next save; a half-written file keeps the loaded settings.
- Tests: the wallet tests use their own dummy owner address instead of reading the install's settings; look-alike address fixtures no longer derive from a real address.
- Desktop: streamed replies lost their copy button. The page rebuilds a reply bubble on every streamed chunk, and the rebuild for replies with tool steps (and for group and synthesis messages) never put the button back. Every rebuild now re-adds it. Test test/ui-copy.test.js.

### Added
- **No personal details in the code.** Team membership (medical/legal folders, Files folder, keep-on-box) now
  comes from each agent's own folder grants instead of hard-coded agent names; the wallet agent (`walletAgents`),
  the owner's receiving address (`walletOwner`) and the "Create team" templates (`teamTemplates`) are settings,
  none by default. Comments, docs and test fixtures use neutral names; the trading-agent workspace template is no
  longer shipped; `.gitignore` ignores all of `data/` except the example; real names were removed from the AI
  dashboard page; the license notice keeps the copyright holder's name only.
- **Member agent permissions (grants).** Admins decide what member-owned agents may do beyond their own folders,
  in three layers, each overriding the one before: a hub default for every member agent (Settings → Member agents:
  permissions, `settings.memberPolicy`), a per-member grant (Users page → Agent permissions, `user.grants.policy`),
  and a per-agent override (agent settings page). Grantable: web search and fetch, reading and writing outside
  their folders, sending off the machine; each allow, ask (approval card) or deny. Changing the hub, destructive
  actions and money stay denied for member agents at every layer. A member grant can also name outside agents its
  agents may consult (for example `maestro` to request a new specialist). The agent settings page shows where each
  rule comes from. Grants are sanitised server-side and every change is in the audit log.
- **Subscription vs API credits, said everywhere (`lib/billing.js`).** Every model id says who pays: `claude-sdk/`
  and `codex-cli/` run on a subscription sign-in, `anthropic/`, `openai/`, `google/` and `perplexity/` on that
  provider's API key (credits), local providers free. `/api/models` carries the billing per model; the chat header
  picker and the create-agent list label each group, the agent settings page labels each family, and agents on an
  API key wear an "API $" badge in the agent list. The Claude Code client never receives the Anthropic API key, so
  adding a key for `anthropic/` models cannot move subscription agents onto the API bill.
- **Setup checklist (`lib/readiness.js`).** The hub checks its own machine and says what is missing and the exact
  step to fix it on that platform (macOS or Linux): admin account and two-factor, a way to run models and the Claude
  sign-in, Docker and the sandbox image when members or sandboxed agents exist (with a one-click build), the
  tools-default warning about a sign-in inside a member's box, PDF reading (poppler), JavaScript page rendering,
  the search chain, and how the hub is restarted (service manager or relauncher, last restart result). Shown on
  the Settings page, as a banner for admins while anything is critical, on the Users page before an invite, and in
  chat when a sandboxed agent's shell is withheld. Route `GET /api/readiness` (admin).

### Fixed
- **Members could change their own agents' permissions.** `PATCH /api/agents/:name` accepted every field from the
  agent's owner, including its policy, folders, sandbox, tools, owner and sharing. Members may now change only
  conversation settings (blurb, context and output limits, compaction); everything else answers 403 for an admin.
- **A shell command can no longer hold a turn open (`lib/client-watch.js`).** An agent's turn hung for 20 minutes
  after its reply: a grep with a pathological pattern kept running after the client's Bash tool timed out, the
  Claude client waits for its child shells before exiting, so the hub never saw the result and the owner's next
  message queued behind a finished turn. The hub now spawns the client itself (the SDK's `spawnClaudeCodeProcess`),
  knows its pid, and once the model has ended its turn without a result for 45 s, lists and kills whatever still
  runs under the client, says so in the chat, and lets the turn close; a cancelled turn kills the whole tree. The
  hub's own Bash tool runs commands in their own process group and kills the group on timeout, so a pipeline
  cannot outlive the call either.
- **Spend ledger prices (a tester's report).** The Claude rows were a generation old (Opus $15/$75, Sonnet
  $3/$15, Haiku $1/$5), overstating "API-equivalent" spend by 1.5 to 10 times. Now the published 2026-10 rates:
  Fable 5.1 $10/$50, Opus 5.5 $4/$20, Opus 5 and 4.5-4.8 $5/$25, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50, Haiku
  3.5 $0.80/$4; cache reads at 2.5% (Fable 5.1), 5% (Opus 5.5, Sonnet 5.5) or 10% of the input rate. Figures
  already in `data/ledger.db` were booked at the old rates.
- **Restart on unsupervised installs (for example a Mac started by hand).** The Restart button handed the job to a bash chain that could
  fail without a trace, and the page then saw the old server answering `/api/health` and reported success, so an
  updated hub kept running the old code for days. Now: `/api/health` carries a boot id; the page compares it before
  and after and treats "same process still answering" as a failure, showing `data/restart.log` and the server log
  (`GET /api/restart/log`). Installs with no supervisor restart through `scripts/relaunch.js`, a Node relauncher
  started with the hub's own node binary, environment and arguments: it waits for the old process to exit (the hub
  signals itself), waits for the port, starts the new server and checks health, logging every step. macOS launchd
  jobs restart with `launchctl kickstart -k`; systemd installs keep the exit-75 path. (`lib/restart.js`,
  `scripts/relaunch.js`; tests `test/restart.test.js`, `test/relaunch.test.js`.)

### Added
- **No-accounts banner.** A hub updated from before multi-user has keys but no admin account, so the setup wizard
  never asked for one and the hub runs with no login and multi-user features off. `/api/me` now reports
  `accounts`, and the page shows a banner linking to `/setup` until an admin account exists. The account chip
  hides cleanly in that state instead of throwing.
- **Model picker in the chat header (desktop).** The model shown at the top right of a solo chat is now a select:
  the operator changes the agent's model from inside the session, grouped by provider from `/api/models`, through
  the same route as the settings page. Claude to Claude keeps the client session; another provider continues from
  the conversation history. A change while the agent is busy is noted and applied after the turn. (app.js
  `fillModelPick` / `changeChatModel`; test `test/ui-model-pick.test.js`.)
- **One set of hands for every model path (`lib/hub-tools.js`).** Bash, Read, Write, Edit, Glob and Grep are now one
  implementation with Claude Code's names and parameters, shared by the gateway loop (every OpenAI, Gemini,
  Anthropic-key, Perplexity and local agent), the Claude Code client and the Codex client. Read returns cat -n style
  lines, reads images and PDFs (text, and page images for scanned pages or a `pages` range) and notebooks; Edit
  requires a Read in the same turn, an exact unique match (or `replace_all`), refuses a file that changed on disk and
  shows the edited region; Write refuses to overwrite an unread file; Grep has ripgrep's modes, context, type and
  glob filters and paging, with a pure-Node fallback when rg is missing; Glob sorts by modification time; Bash caps
  output and can run detached as a hub job. Images from Read reach the model on every path (MCP image content for
  the clients; a follow-up message for gateway models with vision). A sandboxed agent's hands act inside its
  container (Bash through `docker exec`, file tools confined to its mounts). Per agent **Tools** = hub default |
  client | hub on the settings page (`agent.tools`), hub-wide default `settings.toolsDefault` (client) in the
  Settings page's sandbox box; gateway and local models always use hub tools. With `hub`, the Claude client runs
  on the host with its built-ins disallowed and the hub's versions served as the MCP server `hub`
  (`mcp__hub__Read` and so on), so a sandboxed agent never carries a sign-in into its box; Codex gets the same tools
  through its bridge with its own shell confined to read-only. Tests `test/hub-tools.test.js`,
  `test/tools-parity.test.js` (the three paths carry the same eight tools with identical schemas).
- **Web search and fetch, hub-native and the same for every model.** `WebSearch` walks a chain of backends in the
  owner's order and returns the first that answers, in one result shape (rank, title, URL, date, snippet, backend):
  Brave, Perplexity (the provider key), Serper, Tavily, a self-hosted SearXNG, and DuckDuckGo's lite page as the
  zero-key floor; an agent may name a backend (`backend: perplexity`) or ask for fresh results (`freshness`).
  `WebFetch` returns pages as markdown with links, headings, lists, tables and code kept, reads PDFs through
  pdftotext, pretty-prints JSON, pages long documents with `offset`, renders JavaScript-only pages in a real browser
  (Playwright Firefox through `lib/web-render.py`) when the plain fetch comes back empty or on `render: true`, and
  refuses private, loopback, link-local and Tailscale addresses (after resolving the name, and after redirects)
  unless `settings.webFetch.allowPrivate` lets the agent's kind through (default: admin-side agents only); an
  optional Jina Reader fallback is off by default. Ten-minute cache. The hub can run SearXNG as a Docker container
  (`hub-searxng`, loopback only, JSON output on) from the Settings page. Settings box **Web search and fetch**
  (order, keys, SearXNG, fetch guards, try-it rows); routes `/api/websearch/*`. (`lib/web-search.js`,
  `lib/web-fetch.js`, `lib/web-render.py`; tests `test/web-search.test.js`, `test/web-fetch.test.js`,
  `test/ui-websearch.test.js`.)
- **Agent sandboxes.** An agent's shell and file tools can run in a container of its own (`sandbox/Dockerfile`,
  image `agent-hub-sandbox`), holding only that agent's folders mounted at their host paths: no hub data, no keys,
  no other agents; read-only root, no capabilities, pid and memory limits; no network for gateway-path agents.
  Claude-client agents run the client itself inside the box through a per-agent wrapper with a minimal
  environment; hub tools (memory, Records, consultations, the policy gate) stay in the hub process, so memory and
  the shared pool are unaffected. Per agent `sandbox: inherit | off | container`; `settings.sandboxDefaults`
  (members: container, admins: off). Without Docker or the image, a sandboxed agent gets no shell rather than
  running on the host. Routes `/api/sandbox/status`, `/api/sandbox/build` (a job), `/api/sandbox/agents/:name/reset|stop`;
  Settings box and a per-agent selector. `lib/sandbox.js`.
- **Data connectors.** Outside services (a patient portal such as MyChart, a bank, any MCP server, or
  one of the built-in skills) plug into the hub as data, not code: `data/connectors.json`, managed from
  the Settings page ("Data connectors"). Each connector has access grants (every agent, or a named list;
  only on the agent's own turns, never through a consultation), password protection per service or per
  service group (one "medical" passphrase unlocks every medical connector; unlocks expire after an idle
  timeout, `connectorsUnlockMinutes`, default 240, and on restart), a data home folder, and a policy
  class per tool (read, write, send; a *sensitive* connector classifies its reads as `admin`, so workers
  and members never read patient data silently). Secrets are AES-256-GCM encrypted under an scrypt key
  from the passphrase (or a purpose-derived hub key for always-on connectors); lowering protection needs
  the current passphrase and is logged. An MCP connector runs with a minimal environment plus its own
  secrets only, its stderr and errors redacted. A wrapped skill leaves the ungated skill path. Tools are
  named `<connector>__<tool>` on both dispatch paths; the agent's context lists its connectors and lock
  state. Routes under `/api/connectors` and `/api/connector-groups` (admin). `lib/connectors.js`.
- **Catch up on a running turn, and see workers on the phone.** A page that opens or wakes while an
  agent is mid-turn used to show a dead "still working on the server…" bubble until the final reply,
  because only reply text was broadcast and a fresh page got no replay; and the mobile page ignored
  worker events altogether. Now the hub keeps the running turn's tool calls and workers per agent and
  serves them at `GET /api/agents/:name/turn` (message, text so far, activity, workers, or the turn
  that just ended), and publishes compact `turn_activity` and throttled `turn_worker_delta` events on
  `/api/events`. Both pages fetch the turn so far on load, wake, focus and event-stream reconnect, then
  follow live. Mobile gains an activity feed inside the in-progress bubble: tool rows and worker rows
  with spinner, tick or cross, tap to expand a worker's text and tool lines, collapsed to a one-line
  summary after the turn, and a live status line ("running Bash: npm test · 2m 10s"). Desktop feeds the
  same data through its existing worker cards and tool activity. Service worker `hub-mobile-v19`.
- **Wake recovery and a re-sync button.** After a laptop lid close or a phone app switch the event
  connection often looked open to the browser while being dead on the wire, so nothing arrived until
  the tab was closed and reopened. The hub's heartbeat is now a real `ping` event every 15 s; both
  pages treat 45 s of silence as a dead connection and reconnect, detect a sleep (a 5 s timer landing
  20 s late) and re-sync, and reconnect on wake only when the stream is actually stale. A deliberate
  reconnect asks the hub to replay from the last event seen (`/api/events?since=<seq>`), so no event
  falls in the gap. A ↻ re-sync button sits in every desktop chat's action bar and in the mobile chat
  header: new stream, fresh agents and status, re-attach and catch-up, with a toast saying what it did.
  Service worker `hub-mobile-v20`.
- **An optional decider behind Auto model, off by default.** `settings.autoClassifier.backend` picks who
  classifies a prompt into simple / code / math / vision / reasoning / hardest: `builtin` (today's chain,
  the default and unchanged), `local` (any OpenAI-compatible local server: NInfer, LM Studio, Ollama; the
  model thinks briefly, about half a second, or answers in ~150 ms with thinking off), `perplexity`
  (Perplexity's Decisions API, pplx-decider-v1.1-27b, ~250 ms, calibrated confidence, two cents per
  million tokens), or `local+perplexity` (local first, hosted when the local server is down). Guards: a
  confidence floor (default 0.6) keeps the agent's own model; a per-agent `minModel` never routes below
  that family; `keepOnBox` agents (medical and legal teams by default) never use a hosted classifier;
  `shadow: true` logs every verdict next to the keyword rule and changes nothing. Unreachable or
  unconfigured backends fall through to the builtin chain; a turn never fails because of the
  classifier. Settings page: a classifier box with a try-it field that shows every backend's verdict side
  by side (`GET/POST /api/auto-model/classifier`, `POST /api/auto-model/classify`). The routing tables
  moved to the current models (Sonnet 5.5, Opus 5.5, Fable 5.1) and are owner-editable in settings.
- **Subscription usage windows and automatic fallback at the weekly limit.** The hub now reads the
  Claude plan's usage windows (5-hour, 7-day, per-model weekly such as Fable) through the Claude client
  every ten minutes and from the rate-limit events the client streams during turns
  (`GET /api/plan-usage`, `POST /api/plan-usage/refresh`). When a model family is at the owner's
  threshold (default 90%) or the plan has refused it, agents on that family run their turns on the
  substitute: Fable → Opus 5.5, Opus → Sonnet 5.5, Sonnet → Haiku 5.5 by default
  (`settings.planFallback` `{ enabled, at, map }`; per agent `fallbackModel`, "none" to opt out). Per
  turn only: the configured model stays and the first turn after the reset is back on it. The chat shows
  a one-line notice on a fallback turn; both pages toast the first fallback and any refusal.
- **Open windows follow a model change.** Changing an agent's model, name or icon on its settings page
  now reaches every open page through a hub event: the sidebar and the agent's open chat relabel at once
  when idle, or at the end of the running turn (the header shows "→ model after this turn" meanwhile).
  The server already picked the model up on the next turn; the pages just didn't know.
- **Pictures, charts and diagrams in the chat.** Fenced blocks of type `svg`, `mermaid`, `chart`
  (a Chart.js config as JSON) and `html` are drawn instead of printed, on desktop and mobile: SVG is
  sanitized (DOMPurify plus a second pass), mermaid runs in strict mode with the dark theme, charts get
  the hub palette and start at zero, and html runs in a sealed frame (`sandbox="allow-scripts"`, a
  CSP that forbids any network) with expand and source toggles. A parse error shows the source and a
  one-line note. Libraries are vendored (DOMPurify 3.4.16, mermaid 12.1.0, Chart.js 4.5.1) and loaded
  on first use. Every agent's instructions now carry a hub-generic guide on showing an image file,
  drawing charts and diagrams, screenshots, PDF pages and video frames, with the dark palette.
- **`generate_image` tool.** A picture from a description, or an edit of a reference image, made by
  Google's Gemini image models (default) or OpenAI's GPT image models (`provider: "openai"`), fast or
  best tier, saved in the agent's Files folder and returned as the markdown line that shows it inline.
  Models are the owner's choice in `settings.imageModels`. Claude models have no image output; this is
  how an agent gets one. Service worker `hub-mobile-v21`.
- **Authorize an external Hyperliquid agent wallet from the Wallet panel.** A bot that keeps its own
  key outside the keystore can be approved by address and name (`POST /api/wallet/hl/approve-agent`,
  owner passphrase required, keystore unlocked). The approval is signed by the main wallet's key, the
  hub's own agent is untouched, the result is checked against the exchange's `extraAgents` listing,
  recorded and audited. The panel lists the agents the exchange reports on the account.
- **Key files are secrets by name.** `agent-key`, `private.key`, `*.pem`, `*.secret`, `id_ed25519` and
  the like are admin-class reads for every agent, wherever they sit, so one agent's bot key is not
  readable by another.
- **License.** The project is released under the PolyForm Noncommercial License 1.0.0 (`LICENSE`,
  `NOTICE`, `package.json`): free for noncommercial use, commercial licenses from the copyright holder.
  The README used to claim MIT with no license file. Bundled third-party libraries keep their own licenses.

### Fixed
- **Restart button never restarted a systemd install** (reported by a tester, with the cause). The
  button spawned `safe-restart.sh` with its output discarded; the script appended to `server.log`, which a
  unit's `StandardOutput=append:` creates as root, so the redirect failed and the script died before
  `restart.sh` ran. Now one path for every install (`lib/restart.js`): under systemd the server signals
  itself (SIGUSR2), shuts down cleanly and exits with code 75, which `Restart=always` and
  `Restart=on-failure` both restart, so no second server ever races for the port; elsewhere
  `safe-restart.sh` runs detached with its output in `data/restart.log` (or the temp dir) and reports a
  failed restart instead of hiding it. `scripts/restart.sh` gained a systemd branch (asks systemd to restart
  the unit, user or system scope; signals the server when systemctl is not permitted). The RestartHub
  tool uses the same path. README documents the unit settings.
- **1M context for the models that have it by default.** The hub's window table treated every Claude
  id without `[1m]` as 200K, so an agent on plain `claude-fable-5-1` was told it had 200K and compacted
  early. Fable 5.x, Mythos, Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5 and the picker aliases for
  them now read as 1M; the suffix still marks the 1M variant of Opus 4.6 / Sonnet 4.6. The Claude client's
  picker no longer lists `[1m]` aliases, so agents configured on `claude-fable-5-1[1m]` keep running but
  the id is absent from the chooser; the agent editor now always keeps the configured model selectable,
  labelled "(current; not in the hub's list)", so a Save cannot switch an agent off its model.
- **Only a few Claude models in the agent editor after an in-app update.** The updater deleted the
  discovered-models cache, so until the next discovery finished the hub had no list; a page opened in
  that window got a short list built from quick probes and cached it for five minutes, and a second
  caller during a discovery run was handed the old cache. Now the updater keeps the list and marks it
  stale, a caller during a run joins that run, a probed-only list is never cached, `/api/models`
  reports `discovering` / `stale`, and the agent editor says "model list is rebuilding" and refetches
  until it is final. (Reported by testers; a related fix fb6846d makes a newly saved
  provider key's models show at once.)
- **Spend ledger booked the session total on every turn.** The Claude client reports a running total
  for the whole (resumed) session; the ledger recorded it per turn, so a day of work showed $17K.
  Now each turn books the increase since the previous result of that session, or a prompt-cache-aware
  estimate of its own usage (cache reads at 10%, writes at 125% of the input rate). Existing rows
  were recomputed. `o3-mini` / `o3-pro` get their own prices.
- **Pages re-attach to a running turn** when they load or wake (laptop lid, blank screen, phone lock,
  message sent from another device): the chat shows "working on the server" and paints the reply on
  turn end instead of sitting on Idle with nothing.
- Twenty-five bugs surfaced by the new behavioural unit tests, among them: a corrupt `agents.json`
  was silently replaced by the defaults (now preserved, with a `.bak` and atomic writes); the event
  stream's sequence id was overwritten by approval ids so those events never replayed; the
  OpenAI-compatible endpoint hung on a bad body (now 400/500); the image route served any image
  path on disk (now only hub folders) and accepted any upload type (now png/jpeg/gif/webp, 20 MB);
  "approve for 1 hour" hashed calls ignoring nested arguments; `gpt-5-chat` lost its output cap;
  invite acceptance returned the raw user record; a good sign-in did not reset the failure counter;
  cloning an agent dropped its owner and category; settings crashed on a null provider; memory
  context could exceed its byte cap; shared-memory search treated `%`/`_` as wildcards; the Edit
  tool expanded `$&` in replacements; "tues"/"thurs" one-offs parsed as recurring; `every 0 minutes`
  was accepted; a paused task could still fire; Linux default-route detection used the macOS command;
  git sync hid the "branch not on remote" message; task-queue list order and date validation.

### Changed
- **Approval cards are off by default.** An action an agent's policy marks "ask" (sending, destructive,
  admin, writing outside its folders) now just runs unless the owner turns on *Ask before risky actions*
  in Settings. Denies (member sandbox, wallet rules) apply either way. When on, "approve this kind for
  1 hour" covers the whole class for that agent (destination still matters for sending and money),
  and words inside quoted strings (a grep pattern, a commit message) no longer count as commands.

### Added
- **Elastic context for gateway and local models.** The hub now learns each model's real context
  window (the agent's `contextWindow` setting, else LM Studio's loaded context length, else a table)
  and fills it by priority: the agent's own files and Records first, then the most recent turns
  verbatim, then recall hits, with room reserved for the reply. As Records grow the recent window
  shrinks; nothing older than the agent's last compression is replayed, because the working brief
  covers it. A small local model never drowns and never gets a silently truncated prompt. Each turn
  logs its budget. Plus an **assisted** compression mode, default for local models at 60%: the hub
  feeds the recent transcript in slices sized to the window, the agent extracts facts and decisions
  into its Records from each slice, then writes its brief on a fixed template, then starts fresh.
  The agent writes every word; the hub only paces the work.
- **Agent-authored context compression.** No provider summarises an agent's session any more. Each
  agent has a compaction mode (`off` / `dry` / `on`, default `dry`) and a threshold (default 75% of
  its context window). At the threshold, or when the agent asks (`compress_context`) or the owner
  presses *Compress now*, the hub runs the agent's own compression turn: the agent updates its Records
  with every fact not yet there and writes a working brief (a Record) of what to carry forward
  verbatim. In `dry` mode nothing else happens: the owner reads the brief and decides. In `on` mode
  the hub then opens a fresh provider session seeded with the Records, the most recent turns verbatim
  from the transcript archive, and recall for everything older. The provider's own compaction is
  pushed to the top of the window as a last-resort guard. Settings per agent on its settings page;
  progress on the event stream. Nothing is lost at any step: the archive keeps every turn.
- **Transcript archive and Recall.** The hub now keeps every turn of every agent in full, in its own
  database (`data/transcript.db`): the message, the reply, each tool call and each tool result, on every
  path (Claude, OpenAI, Gemini, local, Codex). Nothing is trimmed or summarised by a provider. A
  full-text index makes it searchable in milliseconds. Agents get `recall` (search their own archive)
  and `recall_context` (the exchange around a hit); the hub also attaches the best hits for each new
  message to the agent's context, labelled as search hits. People get a 🔎 Recall panel on every chat
  (desktop) and a Recall sheet on the phone. Existing history was backfilled from the hub's chat logs
  and the Claude client's session files. An agent's working memory now belongs to the hub, not the
  model vendor: switch the model and the history comes along.
- **Records.** Per-agent documents the hub loads in full into the agent's context on every turn, never
  searched for relevance, never trimmed (`workspaces/<agent>/records/*.md`, symlinks allowed, size cap
  per agent). They are the agent's source of truth: a patient summary, a matter file, a job file, open
  positions. Agents keep them with `record_write` / `record_list`; owners edit them on the agent's
  settings page. The hub adds an index of the agent's Files folder so nothing uploaded goes unnoticed.
  The standing rule in every agent's context: Records are the facts, Recall covers the rest, say
  plainly when something is in neither.
- **Files: upload, download, browse.** A 📁 Files button (desktop header, mobile ⋮ menu) opens the
  files folder of the agent whose chat is open: GP and the medical team keep `~/agent-hub/medical`
  (inbox/, patients/), Counsel and the legal team `~/agent-hub/legal`, every other admin-side agent
  gets `~/agent-hub/share/<agent>` (on the Samba share), and a member's agents share `users/<id>/files`.
  Each agent's startup context names its folder. With no chat open the panel shows the owner's general
  folder. Upload (multiple, drag and drop, progress), download, new
  folder, rename, delete, and "Use in chat", which drops the server path into the composer. The
  paperclip accepts any file: images stay inline, anything else is uploaded and referenced by path.
  Members only ever reach their own folder; admins open any owner's through the owner switcher.
  Paths cannot leave the root (dot-dot, symlinks), uploads land whole or not at all, per-file limit
  `filesMaxUploadMb` (default 512). Routes: `/api/files`, `/api/files/upload`, `/download`, `/mkdir`,
  `/rename`.
- **Every member starts with an assistant.** Accepting an invite (or being created by an admin) gives a
  member one personal agent, owned by them, which introduces itself on first contact and asks what to be
  called (`rename_me`). It can spin up the hub's temporary workers on any provider inside the same
  sandbox; the Claude client's own sub-agent tool is off for member-owned agents.
- **Agent requests.** Members cannot create agents, so their agents have `request_agent`: a request for
  one specialist or a whole medical/legal team lands on the admin's Users page, the event stream and
  push; approving creates it for that member automatically, declining sends a note into the requesting
  chat. Routes: `/api/agent-requests`.
- **Multiple users.** The hub has accounts: a login page (first visit creates the admin), passwords
  (scrypt), sessions in secure cookies, TOTP two-factor with recovery codes and "trust this browser
  for 30 days" (required for admins), invite links, login rate limiting and an audit log. Roles:
  **admin** sees every agent and all settings; **member** sees only the agents they own or that an
  admin shared with them, and no admin controls. Every agent has an **owner** (a user, or none =
  infrastructure) and a **shared with** list. Enforcement is server-side on every route and on the
  event stream; consults, agent rosters and shared memory are scoped to the owner's pool. A member's
  agents run under a tight policy (nothing leaves the box, writes only in the owner's folder under
  `users/<id>/`). Admins get an owner switcher at the top of the agent list (Mine / Infrastructure /
  each member), a Users page (`/users`: invite, create, roles, disable, reset password or 2FA, delete,
  audit, **create a whole medical or legal team for a member from a template**), owner and sharing
  fields on each agent's settings page, and an account menu (Security: enrol or disable 2FA, change
  password, sign out everywhere). Mobile has the same switcher, security sheet and sign-out.
  Routes: `/api/auth/*`, `/api/me`, `/api/users*`, `/api/agents?owner=`. The hub's own internal
  calls use a per-process service token; the old `HUB_AUTH_USERNAME` basic auth still works as an
  admin for older integrations.
- **Cleaner desktop header.** The top bar keeps the chat tabs, Scheduler, Settings and a "⋯"
  menu. Messaging, Wallets, Dream, Update from GitHub and Restart live in the menu; an "Advanced
  controls" checkbox (off by default, remembered per browser) reveals the six tuning controls with
  plain labels (Reply length limit, Message history sent, Pre-scan, Lazy tools, SDK workers, Terse).
- **Per-agent tool policy and action-level approvals.** Every tool call on every path (Claude SDK
  `PreToolUse` hook, gateway tool loop, Codex MCP bridge, and Codex shell/file-change approval
  requests with `approvalPolicy: untrusted`) is classified into an action class (read, write inside
  own folders, delegate, write outside, send off the machine, admin, destroy, money) and decided per
  agent: allow / ask / deny. Defaults by role: workers and specialists deny everything outside their
  roots and nothing leaves the box; team heads ask before sending or writing outside; the lead agent
  asks for destructive actions too; wallet agents keep the wallet firewall. `ask` pauses the exact
  call on an approval card (desktop, mobile, web push) for 10 minutes, then denies; "approve this
  kind for 1 hour" remembers (agent, class, destination). Overrides and extra roots per agent in
  Settings (`policy` in agents.json). The old all-or-nothing confirm-tools prompt with its 2-minute
  auto-approve is gone. Routes: `/api/approvals`, `/api/policy/<agent>`.
- **Spend ledger.** `data/ledger.db` records every turn (agent, origin, model, tokens, API-equivalent
  cost, duration). Daily caps per agent and hub-wide are configurable and OFF by default; over a cap
  an agent's decided actions become `ask` for the rest of the day. Routes: `/api/ledger/today`,
  `/api/ledger/days`, `/api/ledger/caps`.
- **Provider pacing: parallel until it is not.** `lib/provider-pacing.js` paces every fan-out path
  (consult_agent, spawn_workers, stand-ins) per provider: a concurrency cap (Claude 6, OpenAI 4,
  Gemini 4, Codex 2, LM Studio 1), and on a transient failure (rate limit, overload, network
  timeout) the provider drops to one-at-a-time for a cooling-off period (2 min or the provider's
  retry-after), the call is retried twice with backoff (10 s, 30 s), and the limit ramps back
  1 → 2 → 4 → cap as calls succeed. Every agent path now reports a typed `turn_error` (SDK result
  error flag honoured, SDK crash, gateway failure, Codex stop/crash) instead of handing "API Error:
  429" to a coordinator as a specialist's answer; the coordinator gets `[TRANSIENT FAILURE]` /
  `[FAILED]` text that says what happened and what to do. State: `GET /api/hub/status` (`pacing`),
  `status_snapshot` (`pacing.paced`), events `provider_paced` / `provider_ramp` /
  `provider_recovered` / `provider_retry`, a web-push notice when a provider is paced, amber
  banners on desktop and mobile with "Resume full speed" (`POST /api/hub/pacing/reset`), and a
  test hook `POST /api/hub/pacing/fault {provider, count}` that fails the next N delegations
  synthetically so the fallback can be proven on the live hub.
- **Desktop interject whenever the agent is busy.** A send to an agent the hub reports as working
  (a turn from the phone, a schedule, a consult or another tab) is delivered into that turn as an
  interjection instead of bouncing as "busy"; a 409 from the hub is turned into an interjection
  once; if the turn has already ended the text goes as a normal message. Messages with images
  still go the normal way.
- **Provider down = fail fast.** A refused or unreachable connection (LM Studio off, wrong port)
  is classified `down`: the provider is paced at once, nothing is retried (neither the gateway's
  three network retries nor pacing's 10 s / 30 s), and the coordinator gets `[PROVIDER DOWN]`.
- **Mobile interject.** While the open chat's agent is working, the phone's send button becomes
  Interject and posts into the running turn (same `/api/chat/interject` as the desktop); Stop
  moves to the header for every busy state.

### Changed
- **Reads are policed too.** Two new action classes: `read_outside` (reading files outside the
  agent's own folders, or the admin's external accounts through skill tools) and `web` (WebFetch,
  WebSearch). Admin-side agents keep both allowed; member-owned agents are denied both by default
  (grants widen this). Secrets and other agents' private state (`.env`, `data/users.json`,
  `data/auth.db`, `data/memory.db`, `data/conversations`, `~/.claude`, `~/.codex`, `~/.ssh`,
  `~/.config/gog`, wallet keystores) are `admin` even to read: denied for everyone but the lead,
  who is asked.

### Fixed
- **A refused or unanswered approval no longer ends the agent's turn.** The Claude harness read a
  permission "deny" as "the user said stop" and killed long-running turns when a card was denied or
  timed out; refusals now block just that one tool call and the agent carries on with the reason.
- **Approval window is configurable** (`approvalTimeoutMinutes` in settings, default 60 minutes,
  was a fixed 10) so a card can wait for the owner without the job dying.
- **Tool policy false positives.** The shell classifier counted every slash token and every `>` in
  a command as a write, so awk/sed/grep regex literals ("/class=/"), comparisons ("NR>s"), quoted
  text and heredoc bodies parked read-only commands on approval cards. Only the arguments of write
  verbs and real (unquoted) redirection targets count now; heredoc bodies are data.
- **First gateway turn after a restart answered against a bogus placeholder.** The prompt was
  written to the conversation log before the gateway loop first loaded that log into memory, so the
  loader took the fresh prompt for a reply a restart had killed, appended "[Response was delivered
  but interrupted by a server restart. Do not re-answer this prompt.]" and the model saw the prompt
  twice with that instruction between (Gemini obeyed it and replied with nothing). The conversation
  is now primed in memory before the prompt is logged. Claude SDK and Codex agents were not affected.

### Added
- **Restart from the phone.** The mobile ⋮ menu has "Restart hub": a confirm sheet names any
  agents still mid-turn, then it posts the same `/api/restart` the desktop button uses, waits
  on `/api/health` and reloads when the hub is back.
- **Copy buttons.** Every message bubble on the desktop and mobile pages has a ⧉ button that
  copies the message's original text/markdown; the mobile ⋮ menu has "Copy whole chat".
- **Kill switch.** `POST /api/hub/halt` aborts every running turn and worker, cancels detached
  jobs, and sets a flag (`data/hub-halt.json`, survives restarts) that refuses new turns (503,
  unless the body says `override: true` so the owner can still reach maestro), pauses both
  schedulers and consultations, and announces `hub_halted` on `/api/events` and by push.
  `POST /api/hub/resume` clears it; `GET /api/hub/status` reports it. Desktop: "⛔ Halt all
  agents" in Settings and a red banner with Resume while halted.
- **Images in consultations.** `consult_agent` and `spawn_workers` take an optional `images`
  array (absolute file paths or data URLs, max 8 × 10 MB, type-checked) that reaches the
  consulted agent's model as real image input on the SDK, gateway and Codex paths, so a
  coordinator can hand a photo to a specialist.
- **Stop a running turn from any device.** The mobile chat header shows a red ■ Stop while
  the agent is busy, whether the turn was started on that phone, on the desktop, by the
  scheduler or by another agent; the desktop chat's Cancel button now appears from the
  live status as well. Both call `POST /api/chat/stop`.
- **Turns survive the browser going away.** Closing the laptop, switching apps on the phone,
  or losing the network no longer aborts the agent's turn: the hub marks it detached, keeps
  working, logs the reply, and announces `turn_end`. Stop is explicit now
  (`POST /api/chat/stop {agent}`); a tool confirmation on a detached turn is denied after
  10 minutes, an `ask_user` question times out as before. The desktop and mobile pages
  never resend a message on a dropped connection: they show "still working on the
  server", follow the live progress, and pull the finished reply from history when the
  network or the tab comes back.
- **Live agent status.** `/api/agents` reports `busy`, `busySince`, `activity`
  ("replying to you", "consulted by doc", "scheduled task: …") and `pendingQuestion`;
  `/api/agents/status` is a cheap poll; `/api/events` now publishes every turn (the
  owner's own included), plus `ask_user`/`ask_user_done` and a `status_snapshot` on
  connect. Both UIs show a pulsing amber dot with the activity and elapsed time on busy
  agents, a blue "?" on an agent waiting for a human answer, a "N agents working" chip
  that filters to them, and a warning before sending to a busy agent (a 409 keeps the text
  in the box instead of resending).
- **Push notifications** (`lib/push.js`, `web-push`). The installed mobile app (and the
  desktop, via a Settings toggle) can subscribe; the hub sends a notification when an
  agent replies, asks a question, or a scheduled task or job finishes. Payloads carry only
  a title, "Tap to open" and the chat URL, never message content. VAPID keys and
  subscriptions live in `data/push/` (0600); dead subscriptions are pruned; one push per
  agent per 20 s; no banner while the app is open and focused.
- **Phone-first mobile view (`/mobile`).** A separate, small, chat-first page for phones:
  agents grouped with busy dots and unread badges, one chat at a time with streaming
  replies, tool lines, agent questions as tappable buttons, photo and camera attachments,
  and an Activity tab (hub-initiated turns, scheduled tasks, jobs). Installable as a PWA
  (`manifest.json`, `sw.js`; the service worker never touches `/api/*`). It reuses the
  existing APIs; the only server change is the route. The desktop page shows a dismissable
  "try the mobile view" banner on screens under 700px. Also reachable at `/mobile.html`.
- **`ask_user` tool: live interviews.** An agent can ask the person one question and wait
  for the answer inside the current turn: the question appears instantly with choices and
  a text box (desktop modal, mobile inline), the answer goes back as the tool result, so a
  sequence of adaptive questions runs with seconds between them instead of a full turn
  each. "Skip" is offered by default; no answer within 10 minutes (or Stop) returns
  `NO_ANSWER`; unavailable to consulted agents and to turns with no live user. Questions
  and answers are written to the transcript (❓ / ↳).
- **Lead agents are a per-agent flag.** `lead: true` (checkbox in agent settings, 👑 badge
  in the sidebar and mobile list, lead-first sorting) grants the hub-wide powers: schedule
  tasks for other agents, see/edit/cancel their tasks, default comms route. One or several
  agents may carry it. Category is grouping only again: ⭐ Primary Agents are the ones the
  owner talks to. Fallback when nothing is flagged: the primaries, else `maestro`
  (a contributor's PR #3 made the lead "category primary"; the flag builds on it).
- **Agent blurbs.** Each agent has a one-line `blurb` (≤120 chars) shown as a hover
  tooltip on the desktop sidebar and as the subtitle on mobile, editable on the agent
  settings page and via `PATCH /api/agents/:name`.
- **Task scheduler.** `schedule_task`, `list_scheduled_tasks` and `cancel_scheduled_task`
  for every agent (one-off or recurring, times in US Eastern), a 📅 panel for the owner,
  and `/api/scheduled-tasks`. Agents schedule for themselves; lead agents and the owner
  for anyone. Scheduled turns stay visible in the agent's chat after a reload, labelled
  as a scheduled task and never as the owner speaking. Background jobs (`run_job`) moved
  into the same 📅 panel; the ⚙ button is gone.
- **Tailnet access (a contributor, PR #2).** `HUB_ALLOWED_HOSTS`, `HUB_TAILNET_USERS`
  (identity headers trusted only from a loopback peer), `HUB_AGENT_PERMISSION_MODE`,
  `HUB_WORKER_DEFAULT_SCOPE`, a `scripts/tailscale-setup.sh`, and a macOS fix for
  `jobs.js` (no `setsid` binary needed).
- **Codex CLI provider.** `codex-cli/<model>` runs OpenAI models on the owner's ChatGPT
  subscription through `codex exec`, with hub tools over a per-turn MCP bridge and live
  mid-turn interjections via the Codex app-server.
- **Telegram comms module (`lib/comms`).** Owner panel, allow-listed senders, per-agent
  routing, agent tools; the lead agent is the default route.
- **Consults: push delivery and stand-ins.** Queued consultation replies are pushed to the
  master as soon as the target is free; a busy `worker`-category agent is replaced by a
  temporary stand-in on the same model; `list_agents` reports busy state and queue depth.
- **Per-agent `contextBudget`.** SDK agents can run with a chosen working context (min
  125K, capped at the model's window); compaction at 80% of the effective window.
- **Hub event stream: windows follow turns the hub starts on its own.** A consultation, a
  job notice, a job report or a scheduled task runs with no browser behind it, so an open
  window for that agent stayed blank until it was reopened. `GET /api/events` now
  broadcasts every such turn (`turn_start`, throttled `turn_delta` text snapshots,
  `turn_end`, with the origin and job id) as Server-Sent Events with `Last-Event-ID`
  replay (`lib/hub-events.js`). The browser subscribes at load: a job or schedule turn
  for an agent with no window opens one automatically and streams the reply into it, a
  turn for an open window streams there and marks the tab unread, and a job report
  brings the master's window to the front because that window asked for the work.
  Consultations only show in windows that are already open. The stream is same-origin
  only.
- **One window per agent.** Opening an agent that already has a window switches to it
  instead of creating a duplicate, so two windows can never race on the same history.
  Worker sub-panels inside a coordinator's chat are unaffected.
- **Job pool: detached jobs that outlive an agent's turn (`run_job`).** The hub starts a
  fresh process for every reply and kills it, with every child, when the reply ends, so a
  command an agent started with `&`, `nohup` or the Bash tool's background flag died
  silently the moment the agent stopped talking (auditor's backtest, 2026-09-22), and
  even a correctly detached job could not wake its agent when it ended. Every agent now has
  `run_job`, `job_status`, `job_cancel` and `list_jobs`. The hub launches the command as a
  transient systemd user scope (falls back to `setsid`), keeps the log under
  `data/jobs/<id>/`, and when the job exits wakes the owner in a new, saved turn with the
  exit code and output tail. A job carries `report_to`, set automatically to the agent that
  consulted the owner: after the owner's wake-up turn ends, the hub forwards the owner's
  reply to that master as a new turn in the master's chat, so a worker's analysis reaches
  the agent that asked for it. Jobs survive hub restarts; jobs that ended while the hub was
  down are announced on start-up, jobs whose process vanished are reported as lost, and a
  wake-up turn cut by a restart still yields a notice to the master. Wake-ups wait while
  the target agent is busy and retry. Every agent's system prompt now says that its shell
  dies with the turn and how to use `run_job` instead. Owner view: the ⚙ button in the
  header shows the running count and opens a docked Job pool panel (owner, master, status,
  hand-off progress, log tail, cancel); `GET /api/jobs`, `POST /api/jobs/cancel`.
- **Tiger Team interject.** The war room's message box is now a real interjection: with
  the default "Team" target the coordinator receives it durably (before its next model
  call, surviving resume) and every participant working at that moment receives it live at
  its next tool boundary, so nobody keeps working on stale instructions while the
  coordinator waits on them. "Coordinator only" and a named participant are also
  accepted. Each pickup is acknowledged in the war room ("✓ alice picked it up 01:12")
  and journaled in the team record.
- **Hyperliquid owner routes accept the executor token.** `/api/wallet/hl/config` and
  `/api/wallet/hl/agent` now take the current executor token in `X-Executor-Token` as
  proof of ownership, exactly like the executor's own owner routes, so the trading agent
  can finish the Hyperliquid setup by API after the owner unlocks the keystore and hands
  it the token. Audit rows record which proof was used; failed agent-key setups are
  audited too.
- **Wallet recovery, import and backups.** The owner can now always get the keys back out:
  "Reveal key" on any wallet (passphrase required every time, audited, never a tool) shows
  its private key and, for generated wallets, its seed phrase; `scripts/wallet-recover.js`
  prints every wallet's secrets from the keystore file alone, with no hub running; and the
  encrypted keystore is copied to `~/agent-hub/backups/` (`HUB_WALLET_BACKUP_DIR`) after
  every change, with a "Back up now" button. New wallets are generated from a fresh 12-word
  seed phrase (account 0), stored encrypted next to the key, so they import into any wallet
  app. "Import a wallet" takes a private key, or a seed phrase from which one account is
  derived (index selectable); an imported phrase is used for the derivation and not stored,
  so the seed's other accounts stay out of reach of this machine.
- **Hyperliquid: HLP vault equity and spot balances in the read-only tools.** `hl_status` and
  `hl_balances` report vault equity (from `userVaultEquities`) with the HLP lock-up time;
  `hl_positions` includes spot balances.

### Fixed
- **Mobile: one running reply no longer locks every chat.** Streams and re-attach state are
  per agent: the send button shows Stop only in the chat of the agent this device is
  streaming, idle agents can be opened and messaged while others work, a stream whose chat
  is closed keeps running in the background and the reply is there when you return.
- **Gateway path sent webp/gif images as jpeg**; mime types are now mapped correctly.
- **Transcript after an `ask_user` question.** Progress saves carry the whole reply; after a
  question/answer pair the text is appended as a delta (entries tagged `base`) instead of
  repeating the part already logged.
- **SDK context window no longer ratchets down.** Each turn shrank the window by 0.8× to a
  100K floor (the hub passed its own auto-compact value back in as the limit), which left
  long-running agents thrashing in compaction.
- **New Session actually resets.** The button cleared the UI log but kept the stored SDK
  session and Codex thread, so the "new" session resumed the old one.
- **`TASKS.md` cron triggers written in ET fired four hours late.**
- **Wallet firewall:** deactivate-then-re-add supersedes an entry; a badly signed
  deactivation cannot be backdated to revive one; `locked` is reported only when the
  keystore is truly locked; the 👛 panel gained an address-book editor.
- **Hyperliquid deposit no longer leaves an allowance standing.** If the Relay bridge call
  fails after the USDC approval confirmed, the approval is revoked (`approve(depository, 0)`)
  on every failure path and the error says so; a failed revoke is reported with the exact
  fix. The bridge simulation is retried up to three times (3 s apart) when it fails right
  after the approval, which is the RPC lagging the approval by a block, so the manual
  retry the trading agent needed on its first real deposit is gone.
- **Hyperliquid caps could be raced.** The daily deposit/withdraw totals and the open-position
  count were read, then the network was awaited, then the ledger written, so two overlapping
  calls could both pass. Signing tools now run one at a time; the second call sees the first.
- The Relay currency id for Hyperliquid USDC (`0x00000000000000000000000000000000`) is now
  documented with its source (Relay's chain listing, "USDC (Perps)").

### Changed
- **Mobile app icon and name.** The installed app is "My Maestro AI" (was "Hub") with a
  hub-and-spokes icon; the manifest moved to `manifest.json`.
- **Mobile service worker: network first.** The page and script are fetched fresh whenever
  the hub is reachable (cache only as offline fallback), and the manifest and icons are
  never cached, so phones stop running stale code for an open or two after each update.
  Registered with `updateViaCache: 'none'`.
- **Cross-origin browser requests are refused.** The wildcard `Access-Control-Allow-Origin`
  is gone. `/api/*`, `/v1/*` and any non-GET request carrying a foreign `Origin` or
  `Sec-Fetch-Site: cross-site|same-site` gets 403; an `Origin` on an unknown `Host` is
  refused too (DNS rebinding). Loopback, `*.ts.net` and `HUB_ALLOWED_HOSTS` count as
  known (`lib/origin-guard.js`). Needed because `tailscale serve` publishes the hub with no
  login: any web page on a tailnet device could POST to `/api/chat`.
- **Memory context keeps the newest entries.** Long-term memory that exceeded the budget
  was truncated from the wrong end (agents saw only their oldest notes); the newest are
  kept now, shared memory is deduplicated per topic and author, and session notes load the
  two most recent days.
- **SDK runs the globally installed Claude client** instead of the embedded one;
  `@anthropic-ai/claude-agent-sdk` bumped for Opus 5.5.
- **Models list refreshes as soon as a provider key is saved.**
- **The 👛 wallet panel is a side panel now.** It docks to the right without dimming or
  blocking the chat, keeps its width and scroll position when it re-renders, has an
  always-visible Close button, Esc closes it and the left edge drags to resize. The
  Executor and Hyperliquid boxes show in full instead of scrolling inside 200px.
- **Unlock box first.** While the keystore is locked the Unlock box is the first thing in
  the wallet panel, Enter submits it, and the browser will not autofill it. The Executor
  and Hyperliquid boxes have passphrase fields of their own, and typing into one of those
  then clicking Unlock used to send an empty passphrase and report "Wrong passphrase."
  An empty passphrase now gets its own message, and failed unlocks are audited.

## [5.4.0] - 2026-09-22

A Hyperliquid account for the trading agent, a scoped executor for its bots, and an end to
false "Session ended" banners.

### Upgrade notes
- New dependency: `@msgpack/msgpack`. The Update button runs `npm install` for you.
- A restart is required. Both new features are inert until enabled in the 👛 panel.

### Added
- **Wallet executor** (`POST /api/wallet/execute`): a script can run a *registered* action
  within seconds, with no model in the loop, under caps the owner sets in the 👛 panel.
  Requested for liquidation protection: detection took ~1 s but the only signing path was a
  model turn (2–4 min). v1 registers one action, `deleverage`, which repays USDC debt on
  Aave v3 (Base) with aWETH collateral in one transaction through Aave's own
  ParaSwapRepayAdapter; it can only reduce debt, approves the exact amount and revokes it
  afterwards, validates the quoted router against Aave's Augustus registry, prices caps
  with Aave's on-chain oracle, and simulates the whole sequence before a dry run passes.
  Inert until the owner enables it: off by default, per-action dry-run on by default,
  caps $250 per execution / 4 per hour / 8 per day, honours the pause switch. Token auth
  (`X-Executor-Token`; only the hash is stored). Every call, accepted or refused, is in the
  wallet audit log as `executor:<action>`; a real execution is also reported to the trading
  agent at the start of its next turn, never by starting a model turn.

- **Hyperliquid account for the trading agent** (`hl_*` tools, `lib/wallet/hyperliquid.js`):
  perps (ETH, BTC, HYPE by default; owner allow-list), the HLP vault, spot HYPE, one-step
  deposits from Base through Relay (the contract paid is pinned and re-checked against
  Relay's own chain metadata), and withdrawals that can only go to the main wallet's own
  address on Arbitrum. Orders are signed by an agent key generated inside the keystore
  (`hl-agent-<env>`) that Hyperliquid itself prevents from withdrawing; the main key signs
  only agent approval, withdrawals and transfers. Isolated margin only; owner caps on
  deposit/order notional/leverage/open positions/withdrawals; per-tool enable and dry-run
  (default on); testnet by default. Signing is a port of the official SDK, tested against
  its byte-exact vectors. New dependency: `@msgpack/msgpack`. `arbitrum` added to the
  wallet networks (no swaps) so withdrawn funds are reachable.

### Fixed
- **False "Session ended — context window full" banners.** The hub treated every Claude
  Code process exit as a full context window, even at 0% or 30% usage, and told the owner
  the session had ended when the next message would have resumed it. Now only the API's
  own "prompt is too long" (or usage ≥ 85%) counts as a full window; any other exit shows
  a calm "process stopped, session intact" notice, and the SDK's error output is kept in
  the hub log so the real cause is visible.
- **Agents on plain model ids ran past the real context limit and died.** The SDK reports
  a 1M window for `claude-fable-5-1`, but the API enforces 200K for that id (only the
  `[1m]` alias gets 1M), so sessions grew to 250K+ and were refused. The hub now caps the
  window to what the id implies and passes it to the SDK as
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (80% of the window), so auto-compaction runs before
  the wall instead of the process crashing. Verified: an agent driven to 178K on a 100K
  test window compacted to 23K and carried on.

### Security notes
- Every agent shares the hub's OS user, so a local process that can read `data/` can read
  the executor token. The token keeps out accidents; the action registry, its invariants
  and the caps are the real bound. The worst a caller with the token can do is
  deleverage early.
- Changing executor settings or minting a token requires the keystore passphrase (or the
  current token) once a keystore exists, so a local process cannot enable the executor for
  itself. The caller-supplied `reason` reaches the trading agent only inside a delimited
  block marked as untrusted text. An approval that was broadcast is revoked on every exit
  path, and the quote is re-checked for staleness immediately before the swap is sent.

## [5.3.0] - 2026-09-21

On-chain trading wallets for one dedicated agent, on Base. Agents can now reach each other
when busy, and tool use is fixed for Gemini and the GPT-5.6 family.

### Upgrade notes
- New dependency: `viem`. The Update button runs `npm install` for you.
- The feature is inert until the owner opens the new 👛 **Wallet** panel, creates a
  keystore and a wallet, and funds it. **What a wallet holds is the most that can be
  lost**: there are no spend limits by design, so fund accordingly.
- The keystore locks on every restart. Unlock it in the Wallet panel; agents cannot.
- Create an agent named `trader` (its personality ships as a template), or list other
  agent names under `walletAgents` in `data/settings.json`.
- A restart is required.

### Added
- **Wallet tools**, given only to agents in `walletAgents` (default `["trader"]`):
  `wallet_status`, `wallet_balances`, `wallet_read_contract`, `wallet_quote_swap`,
  `wallet_swap`, `wallet_send_transaction` (any contract call or transfer).
  Networks: `base` and `base-sepolia` (testnet, no swaps).
- **Safety defaults, each overridable per call:** every transaction is simulated
  against live chain state and refused if it would revert; swaps default to 0.5%
  max slippage; `dryRun:true` does everything except sign and broadcast, which is the
  paper-trading mode.
- **Swaps** route through the KyberSwap aggregator. The router address is pinned, so
  a compromised API cannot redirect funds, and ERC-20 approvals are for the exact
  amount, never unlimited.
- **Encrypted keystore** (`data/wallet-keystore.json`, scrypt + AES-256-GCM, `0600`).
  Keys are generated fresh per wallet. There is deliberately no seed-phrase or key
  import: a seed phrase would expose every account derived from it and break the
  "loss is capped by the balance" guarantee. The key is never in `.env`, a log, a
  tool result or any agent's context.
- **Wallet panel** (👛 in the toolbar): create/unlock/lock the keystore, create
  wallets, pause all trading, download the audit log as CSV.
- **Audit log** of every request, approved or refused, with the requesting agent.
- **Leaked-key alert:** if ETH leaves a wallet and the hub sent nothing in the last
  ten minutes, an alert is raised in the panel, the log and `wallet_status`, with the
  instruction not to refill that wallet.
- `trader` workspace template with its trading rules.
- **`zora` network, for recovery only.** A wallet address is the same on every EVM
  chain, and the keystore has no key export by design, so ETH sent to a wallet on the
  wrong chain could not be moved. Transfers and contract calls work on Zora; swaps do not.
- **Consultations to a busy agent are queued instead of dropped.** The hub runs one turn
  per agent, so `consult_agent` to an agent that was mid-turn used to return "busy,
  nothing ran". A primary agent is mid-chat with its owner most of the time, so other
  agents could rarely reach it. Now the caller waits up to 20 seconds
  (`HUB_CONSULT_BUSY_WAIT_MS`); after that the request is saved to disk and the caller is
  told it was queued. The hub runs it when the target is free, and delivers the reply at
  the start of the caller's next turn, or at once if the caller asks the same thing again.
  Queued requests survive a restart. Failures, deleted agents and requests older than six
  hours are reported to the caller, never silently lost.

### Fixed
- **Gemini agents failed whenever they called several tools in one step.** Gemini streams
  parallel tool calls with no `index` field; the tool loop grouped calls by `index`, so
  they merged into one call with invalid arguments. The turn came back empty, or the next
  request failed with HTTP 400 "Request contains an invalid argument". Single tool calls
  worked, which made the failure look random. Affects Pro and Flash.
- **`gpt-5.6` models (`sol`, `luna`) could not use tools.** OpenAI rejects function tools
  for this family on `/v1/chat/completions`; they are now routed to `/v1/responses`.
  `gpt-5.5`, `gpt-5.4-mini` and `o3` were not affected.
- **Agents on a 1M-context model were told their window was 200K.** One asked its owner
  for a fresh chat at 13% usage. The same constant would have reported any error past
  170K tokens as "context window full". The hub now uses the window the SDK measures,
  then the `[1m]` suffix, then 200K, and tells agents not to announce a full session on a
  guess.

### Security notes
- Wallet tools are withheld from temporary workers, and from the trading agent itself
  on turns where another agent is consulting it, so no agent can trade by asking.
- A queued consultation always runs as its own consultation turn. It is never injected
  into the target's running turn: that channel carries the owner's authority, and an
  owner turn can hold wallet tools. Replies are labelled as coming from agents.
- All agents share the hub's OS user, so an agent with a shell could read the
  encrypted keystore file, though not decrypt it. The design accepts this because
  exposure is bounded by wallet balances. Keep balances small.

### Tests
- 300 offline tests across 34 suites. New suites: `wallet-keystore`, `wallet-service`,
  `tool-call-deltas`, `context-window`, `consult-queue`.

## [5.2.1] - 2026-09-21

Makes the Update button dependable for anyone with access to the repository.

### Upgrade notes
- **Install with `git clone`, not a tarball.** The Update button uses git; an install
  extracted from a bundle has no history and reports that it cannot update. To move
  an existing tarball install: stop the hub, rename the old folder, clone, copy
  `.env`, `data/` and `workspaces/` across, run `npm install --omit=dev`, start it.
- **Existing clones with an edited Maestro personality:** this release stops tracking
  `workspaces/maestro/*.md`. Before updating, copy `workspaces/` somewhere safe, run
  `git checkout -- workspaces`, update, then copy your folder back.

### Changed
- **Agent workspaces are no longer tracked in git.** They are user data. Editing
  Maestro's identity or `USER.md` used to make the install look modified, which
  blocked the Update button. Defaults now ship in `templates/workspaces/` and are
  copied into `workspaces/` on startup only where a file is missing; existing
  files are never overwritten.
- README Quick Start installs with `git clone`; new "Updating" section.

### Fixed
- The update code answered GitHub's credential request with the prompt text itself
  (`GIT_ASKPASS=echo`), so a login problem always surfaced as a misleading
  "Authentication failed". It now uses the credentials the clone was made with.
- "Not a git repository" and authentication failures now say what to do about it.

## [5.2.0] - 2026-09-21

A large release: durable Tiger Team recovery, the ability to talk to an agent
while it is working, vendor-neutral parallel workers, a safer network default,
and a hardened transport layer.

### Upgrade notes — read before updating

- **The hub now listens on `127.0.0.1` only.** Previous versions bound to every
  network interface. If you reach the hub from another machine, set
  `HUB_BIND_HOST=0.0.0.0` (or a specific address) **and** both
  `HUB_AUTH_USERNAME` and `HUB_AUTH_PASSWORD` in `.env`. Without both auth
  values the setting is ignored and the hub stays on localhost.
- **A restart is required.** The browser UI and the server changed together.
- **A Tiger Team now stops about 8 seconds after its browser tab disconnects.**
  Earlier versions kept running unattended. Stopped teams can be resumed from
  their checkpoint.
- **Agents are steered toward delegating inside the platform.** The new
  `SDK workers` selector defaults to `Fallback`. Set it to `Allow` to restore
  the old behaviour exactly.
- Installs created from a bundle tarball have no `.git` directory, so the
  Update button reports "Not a git repository". One-time fix, run inside the
  hub folder: `git init -b main && git remote add origin <repo-url> && git
  fetch origin && git reset origin/main`.

### Added

#### Temporal workers — parallel workers on any model (`spawn_workers`)
- Any agent can create temporary workers that run **in parallel**, and the
  **calling agent chooses the model for each one** from everything the install
  can reach: Claude, OpenAI, Gemini, Perplexity, Codex, and local models.
- A worker on a `claude-sdk/*` model runs with the full Claude Code harness;
  any other model runs through the hub's own tool loop. This covers everything
  the Claude SDK's built-in sub-agent tool does without tying delegation to
  one vendor.
- Workers are ephemeral: no `agents.json` entry, no conversation log, no saved
  session. They appear in the UI as worker tabs labelled with their model.
- Tool scope per worker: `read` (default), `full`, or `none`. Workers cannot
  spawn or consult further workers.
- Per-provider concurrency caps (hosted APIs run several at once, a local
  model server runs one at a time), a limit of 8 workers per call, and
  all-or-nothing validation: one invalid job rejects the whole batch.
- The tool's description carries a live shortlist — one model per tier per
  provider, preferring `-latest` aliases — and any exact model id is accepted.
  Omitting the model uses the caller's own.

#### Interjection — talk to an agent mid-turn
- Typing while an agent is working sends an **interjection** instead of being
  blocked. The agent takes it into account at its next step.
- Works for **Claude SDK agents** as well as gateway agents. For SDK agents the
  message is pushed into the live session: it is absorbed at the next tool
  boundary, or triggers an immediate follow-up turn if the agent was already
  writing its final answer.
- Nothing is dropped: an interjection that misses its turn is saved and
  delivered ahead of your next message, and the UI tells you so.

#### Tiger Team recovery
- Durable journals and checkpoints, full artifact capture, safe resume after a
  crash, disconnect or restart, and follow-up access to archived runs.
- New API: `GET /api/tiger-team/status`, `POST /api/tiger-team/resume`,
  `POST /api/tiger-team/reconcile`, `GET /api/tiger-team/archive/:id`.
- Completed work is not redone on resume; tool calls with an unknown outcome
  are never silently replayed.

#### Delegation policy (`SDK workers` setting)
- Toolbar selector and `GET`/`POST /api/sdk_workers`, stored as `sdkWorkers`:
  - `fallback` (default) — platform agents and temporal workers first; the SDK
    sub-agent tool only when those cannot do the job, with a stated reason.
  - `allow` — no steering (previous behaviour).
  - `off` — the SDK sub-agent tool is removed from agents entirely.
- Agents now see a live roster of platform workers with each one's model,
  strengths, and whether it is busy.

#### Also new
- **Hub recovery watcher**: if the hub goes down mid-message, the page waits
  and resends automatically when it returns.
- **Authenticated HTTP tools** for agents: `auth_http_status`,
  `auth_http_request`.
- **OpenAI Responses API** translation for models that require it.
- **Newest-installed SDK loader**: the hub resolves every installed copy of
  `@anthropic-ai/claude-agent-sdk` (hub-local, npm-global, or
  `CLAUDE_SDK_PATH`) and loads the newest, logging its choice at startup.

### Changed
- **Network binding** defaults to loopback; see upgrade notes. The startup
  banner states `localhost only` or `NETWORK-EXPOSED`.
- **Transport layer**: shared keep-alive connection pool, a stream stall
  watchdog (longer allowance for local model servers), closed-stream guards,
  and cancellation that frees pooled sockets promptly.
- `consult_agent` is described to agents as the primary way to delegate.
- Tiger Team stop is targeted at the session's own team; `tt_error` events are
  now `tt_interrupted`.
- Meeting alerts poll every 60 seconds over a 30–180 second window (was every
  30 seconds over 60–120), which removes a flood of calendar calls.
- Routine MCP stdio `INFO` chatter is no longer written to the server log.
- `@anthropic-ai/claude-agent-sdk` updated to 0.3.270.

### Fixed
- **Gemini 3.x agents could not use tools.** The thought signature Gemini
  attaches to each tool call was dropped, so the second request of any
  tool-using turn failed with HTTP 400.
- **Consulting a busy agent returned "(no response)".** The caller is now told
  the agent is busy, that nothing ran, and which workers are free.
- **Recoverable provider errors were never recognised.** The chat loop looked
  for the text "Gateway 5" while the client throws "Provider 5xx".
- A latent `ReferenceError` in the abort log line of the gateway tool loop.
- Runtime data files created by the new features are now gitignored, so a
  running hub no longer looks modified to the Update button.

### Security
- Loopback-only binding by default, with network exposure refused unless
  Basic auth is fully configured.
- Interjection fallback data is written with `0600` permissions.
- An upstream tool-proxy route that executed MCP tools behind only a
  loopback-peer check, with Basic auth bypassed, was deliberately **not**
  included.

### Deliberately not included from the upstream handoff
- Modules the upstream package did not ship: `data-check`,
  `panther-dashboard`, `pdf-parse`, `env-file`, `updater`, `task-scheduler`.
- The direct-key "cyber models" transport. `lib/cyber-models.js` is an inert
  stub that keeps the feature switched off.
- Single-gateway prompt wording and headers. This fork keeps direct
  multi-provider routing.

### Tests
- 250 offline tests across 18 suites. New suites: `sdk-loader`, `bind-host`,
  `sdk-interject`, `worker-policy`, `temporal-workers`, plus 12 suites from
  the upstream handoff covering Tiger Team recovery, the tool loop and
  authenticated HTTP.
- `test/integration.test.js` and `test/agent-workers.test.js` target an older
  layout and port and are not part of the offline run.

## [5.1.0] - 2026-08-09

Baseline for this changelog: MCP bridge for SDK agents, SQLite memory, shared
memory pool, max-length continuations, context footer with category breakdown,
dream system, Tiger Team enhancements, oMLX provider support, image
passthrough to local models, and git-sync "Discard Changes & Update".

[Unreleased]: https://github.com/mymaestroai/mymaestroai/compare/v5.12.0...dev
[5.12.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.12.0
[5.11.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.11.0
[5.10.3]: https://github.com/mymaestroai/mymaestroai/tree/v5.10.3
[5.10.2]: https://github.com/mymaestroai/mymaestroai/tree/v5.10.2
[5.10.1]: https://github.com/mymaestroai/mymaestroai/tree/v5.10.1
[5.10.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.10.0
[5.9.1]: https://github.com/mymaestroai/mymaestroai/tree/v5.9.1
[5.9.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.9.0
[5.8.1]: https://github.com/mymaestroai/mymaestroai/tree/v5.8.1
[5.8.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.8.0
[5.7.3]: https://github.com/mymaestroai/mymaestroai/tree/v5.7.3
[5.7.2]: https://github.com/mymaestroai/mymaestroai/tree/v5.7.2
[5.7.1]: https://github.com/mymaestroai/mymaestroai/tree/v5.7.1
[5.7.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.7.0
[5.6.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.6.0
[5.5.1]: https://github.com/mymaestroai/mymaestroai/tree/v5.5.1
[5.5.0]: https://github.com/mymaestroai/mymaestroai/tree/v5.5.0
