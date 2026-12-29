# Modules: how to add one

A module is an optional capability (an exchange, a mail account, a search service...) that an admin adds from the
**Modules** page with a guided setup. One folder per module; the hub core never names a module.

```
modules/<id>/
  module.json   what it is, its risk, what it needs, secrets, settings, tool server, tool classes
  setup.json    the guided setup, step by step
  index.js      optional: checks for "check" steps, guard() for per-call limits
  guide.md      optional: a longer setup guide (detected from the file; nothing to declare)
```

The core (`lib/modules/`) runs the setup, stores state in `data/modules.json`, installs the tool server into
`data/modules/<id>/pkg`, and registers the module as a data connector whose command is the guard
(`lib/modules/mcp-guard.js`). Secrets live in the connector vault (encrypted). Agent access and the tool policy work
as for any connector. A module's connector can only be changed by the module (the Connectors page refuses).

## module.json

| Field | Meaning |
|---|---|
| `id` | Folder name; lowercase letters, digits, dashes. Also the connector id; tools reach agents as `<id>__<tool>`. |
| `name`, `icon`, `category`, `summary` | Shown on the Modules page (cards are grouped by category). |
| `purpose` (optional) | A few words on what the module is for (one line, 3 to 80 characters). The lead agent's per-turn hub facts list modules that are not set up yet by name and purpose, so it offers them instead of building a substitute. |
| `platforms` (optional) | The systems My Maestro must run on for the module to work: any of `linux`, `darwin`, `win32`. No field means every system. Declare it when the module's health check refuses a system: the lead is then told the module is not available on this system yet instead of offering it, and `test/addons-known.test.js` fails when the field and the health check disagree. |
| `risk` | `read`, `write`, `send` or `money`. Any `money` tool requires `risk: "money"`. |
| `requires` | e.g. `{ "node": ">=22" }`; checked before installing. |
| `server` | `{ "type": "mcp-stdio", "npm": { "package", "version", "bin" }, "args", "env", "dataEnv" }` or `{ "type": "mcp-stdio", "script": "server.js" }` (a file inside the folder). `version` must be exact: updates are deliberate. `dataEnv` names an environment variable that receives the module's private data folder (also its `HOME`). |
| `server.callerIdentity` (optional) | Boolean, inside `server`. `true`: every call an agent makes carries `__agent`, the calling agent's name, put there by the hub (a value the caller sends is dropped). Hub calls carry none. |
| `server.callerFiles` (optional) | Boolean, inside `server`; only allowed together with `server.callerIdentity: true` (otherwise the manifest is refused). `true`: an agent's call also carries `__files`, the full path of that agent's own Files folder, put there by the hub (a value the caller sends is dropped; hub calls carry none). `__files` is `''` (empty) for a member's agent, a team agent, a temporary agent or any agent the hub has no record of, so a module must treat `''` as "no folder". The hub does not create the folder; the module must check that it exists and that what it touches stays inside it. |
| `server.hubHome` (optional) | Boolean, inside `server`. `true`: the module's server gets the environment variable `MODULE_HUB_HOME`, the full path of the hub's home folder (where every agent's Files folder lives), so it can check that a `__files` path is inside it. Without it the variable is not set, even if the hub's own environment has one. |
| `secrets` | `[{ "name": "UPPER_CASE", "label", "help", "multiline", "optional", "generate" }]`; passed to the server as environment variables. `"generate": true` makes the hub fill the secret itself when the module is installed (where its connector is first created): 32 random bytes as hex, kept in the connector vault like any secret, never shown on the page and never logged. Only a secret that has no value is filled, so a value is never replaced. A generated secret cannot be a field of a `secrets` setup step (or of its `keyFile`) and cannot be `multiline`. |
| `settings` | `[{ "key", "type": "boolean" \| "number" \| "string" \| "list" \| "choice", "label", "help", "default", "min", "max", "pattern", "options", "multiple" }]`. Every setting needs a default, and the default must be the safe choice: an invalid stored value falls back to it. |
| `tools` | Tool name → `read` \| `write` \| `send` \| `money` \| `off` \| `hub`. **Unlisted tools are hidden**, so a new package version cannot add a tool nobody classified. |
| `docs` | `{ "homepage", "revoke" }`; `revoke` says how to cut access at the provider. |
| `catalog` | Optional, for the catalog on the page: `{ "verified": "YYYY-MM-DD", "api": "up to 40 characters", "official": true \| false }`. `verified` must be a real date, not in the future. Invalid values make the module "broken". |
| `health` | Optional: `{ "check": "<name of a check exported by index.js>" }`. Switched-on modules with a health check are checked every night (see Health check below). |
| `backup` | Optional boolean. `true` makes the module a place the hub can keep backups (see Backup modules). |
| `oauth` | Needed by a `signin` step. `flow: "device"`: `{ "flow": "device", "deviceUrl", "tokenUrl", "scopes": [...], "clientIdSecret", "clientSecretSecret", "refreshTokenSecret" }`. `flow: "code"` (the service sends the browser back to the hub): `{ "flow": "code", "authorizeUrl", "tokenUrl", "scopes", the three secret names, "pkce"?: true, "rotatesRefreshToken"?: false }`. Every URL must be `https`; the three secret names must be declared in `secrets`; `scopes` is a non-empty list. |
| `ui` | Optional: `{ "page": "ui/index.html", "actions": ["name", ...] }`. `page` is a path inside the module folder ending in `.html`; `actions` are 1 to 32 different names matching `^[a-z][a-z0-9_]{0,40}$`. The hub serves the folder of `page` at `/modules/<id>/ui/` (see Admin page and actions). |
| `agentTurns` | Optional: `{ "tools": ["tool", ...], "maxConcurrent": 2, "perMinute": 30 }`. The module may ask the hub for one restricted agent turn (`hub/agent_turn`). `tools`: 0 to 16 of the module's own tools (keys of `tools`), each with class `hub` (a tool no agent can reach in any other way: a turn's tools are never tools an ordinary agent could call); `maxConcurrent` a whole number 1 to 4 and `perMinute` 1 to 60 (both optional; a bigger number makes the module broken). `"models": true` (optional) lets the module name the model of its turn (`model`: a model id or `"auto:hands"`, the fastest picture-capable model the agent may use); the hub refuses a model the agent may not use (an agent kept on this computer gets only a local one). A turn may also set `maxCostUsd` (0.01 to 5; the turn ends with `spend_cap` when it is reached) and `timeoutSec` up to 280; the reply then carries `usage`. Pictures a turn tool returns (jpeg or png, at most 1.5 MB) reach the model, and the agent's Stop ends the turn (`cancelled`). |
| `voice` | Optional boolean. `true` lets the module use the hub's local speech engine (`hub/voice`: transcribe and speak). |

Invalid `ui`, `agentTurns` or `voice` values make the module "broken", with a plain problem text on the Modules page.

The API and the lists show `catalog` (or null), `health` (true when a check is declared), `hasGuide` (true when the
folder has `guide.md`) and `lastCheck`.

Tool classes map to the hub's tool policy: `read` → reading outside, `write` → writing outside, `send` → sending,
`money` → money (allowed only for agents named in `settings.walletAgents`; the module's `guard()` sets the limits).

The `hub` class is for tools the hub itself calls (through `connectors.callTool`, so still through the guard, which
runs `guard()` and writes the call to the activity log as a non-read call). Agents never see a `hub` tool: it is left
out of `tools/list` and of every agent's tools.

**Hub-call capability.** The hub makes one random secret per process. It reaches the guard only through its
environment (never in arguments, never logged; the module's own server does not get it) and comes back only when the
hub calls `connectors.callTool(id, tool, args, { hub: true })`, which adds an `__hub` argument. The guard refuses a
`hub` tool unless `__hub` matches, and removes `__hub` from every call before it reaches the module's server or the
audit. Agents' calls never carry it, so an agent cannot reach a `hub` tool even by name.

**Module turns and `__turn`.** The only tools a module turn (`hub/agent_turn`) may offer are `hub`-class tools named in
`agentTurns.tools`. For a call made inside a module turn the hub adds `__turn` = the module's own turn id (the `turn`
param of `hub/agent_turn`) next to `__hub`, from its own record, never from the model: any `__turn`, `__hub` or
`__agent` the model wrote is removed first, and the guard forwards `__turn` to the module's server only on a call that
carries the valid `__hub`. A call outside a module turn never carries `__turn`. The module's tool uses it to know
which of its own turns is calling.

**`minTools`.** The MCP client waits for a server to list more than one tool (a bridge may start with a placeholder).
For a module connector the hub passes `minTools` = the number of agent-visible tools in the manifest (classes other
than `off` and `hub`), so a module that shows agents nothing, such as a backup-only one, answers at once instead of
waiting about 7.5 s per call.

## Add-on folders

Besides the built-in `modules/`, the hub reads `<HUB_HOME>/addons/<id>/` (a missing folder is fine). An add-on has the
same files and the same manifest rules as a built-in module; the API lists and details show `source: "builtin" | "addon"`.
Install, setup steps, guard, connector and grants work as for a built-in module; the installer copies from the add-on's own
folder. An add-on is **broken** (and its code never runs) when its id equals a built-in module's id ("an add-on cannot
replace a built-in module"), or when its folder is a symbolic link or holds one anywhere inside ("add-on folders may not
contain symbolic links").

## Admin page and actions

A module with `ui` gets a page at `GET /modules/<id>/ui/` (and `/modules/<id>/ui/<file>`) for a signed-in admin's browser
session only (never the hub service, an API token or a member). Files come from the folder of `ui.page` only (a page in the
module's root folder serves that one file), extensions `.html .js .css .svg .png .json` only, no links, no hidden names. The
module must be installed and switched on, else 404. Headers: `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'`,
`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and the `Content-Type` of the extension. The Modules page shows
an "Open" link for such a module.

`POST /api/modules/<id>/action/<name>` (same admin browser session only; JSON body of at most 64 KiB, `{ "args": {...} }`;
`<name>` must be in `ui.actions`; 409 when the module is not installed and switched on) sends the module the JSON-RPC request
`hub/action` with `{ name, args, user: { id, name }, secure }` (15 s limit) and answers `{ ok: true, result }`, or `{ error }`
with status 400 (the module refused), 409 or 502. Core never logs `args`. `secure` is true only when the request came over TLS
at the hub's own listener; or from the hub's own computer (loopback peer, `Host` of `127.0.0.1:<port>`, `localhost:<port>` or
`[::1]:<port>`, `Origin` exactly `http://<that host>`, `Sec-Fetch-Site` absent or `same-origin`, none of `forwarded`,
`x-forwarded-for`, `x-forwarded-proto`, `x-forwarded-host`, `x-real-ip`, `via`); or from an address listed in the setting
`modules.trustedProxies` (a list in data/settings.json, default empty) with `x-forwarded-proto: https`. The module decides what needs `secure`.

### ui.socket (a websocket for the admin page)

`"ui": { "page": "ui/index.html", "actions": [...], "socket": true }` (boolean; only valid together with `ui.page`) lets the
module's page open a websocket at `/modules/<id>/ui/ws/<rest>` (`<rest>`: 1 to 200 characters of `A-Z a-z 0-9 . _ ~ - /`, no `..`
segment; a query string is allowed, at most 400 characters). Core accepts the upgrade only for a signed-in admin's browser session
(never an API token, a member or the hub service), with an `Origin` equal to the hub's own origin, while the module is installed
and switched on; anything else gets 400/401/403/404 and the connection is closed. At most 4 sockets per module at once; a socket
idle for 30 minutes is closed; every 30 seconds core checks again that the session is still an admin's and closes it when not.

Socket contract:
- The module creates a unix socket at `<hub data folder>/modules/<id>/ui.sock` (the module's own data folder), mode `0600`, owned
  by the user the hub runs as. Core refuses to connect unless it is a real socket (not a link) owned by that user with no group or
  other write bit. The module learns the exact path from the environment variable `MODULE_UI_SOCKET` (set only for modules with
  `ui.socket`). Keep the path short: unix socket paths are limited to about 107 characters.
- Core forwards the raw upgrade request: `GET /modules/<id>/ui/ws/<rest>[?query] HTTP/1.1` and only these headers: `Host`,
  `Upgrade`, `Connection`, `Sec-WebSocket-Key`, `Sec-WebSocket-Version`, `Sec-WebSocket-Protocol`, `Sec-WebSocket-Extensions`, plus
  `X-MM-User: <user id>` (for the module's own log). Never cookies, `Origin` or `Authorization`.
- The module answers `101 Switching Protocols`; core passes on only `Upgrade`, `Connection`, `Sec-WebSocket-Accept`,
  `Sec-WebSocket-Extensions`, `Sec-WebSocket-Protocol`, then pipes both directions untouched. Any other status ends in 502.

### ui.chat (actions the lead agent may run from the chat)

`"ui": { "page": ..., "actions": [...], "chat": ["add_room", ...], "chatHelp": { "add_room": "Add a room." } }` lets the lead
agent run some of the page's actions for an admin who asks in the chat (the hub tool `addon_setup`, action `run`). `chat` is 1 to
32 different action names, each also in `ui.actions`; `chatHelp` (optional) is one sentence (200 characters at most) for some of
them, shown to the agent in the add-on list. It is honoured only for a module this install ships (never an add-on folder); the
module must be set up and switched on, not a money module, and not marked sensitive. Secrets, sign-in, settings, agent levels
and anything that deletes files are never run from the chat: leave those names out of `chat`.

Before anything is shown, the hub sends the JSON-RPC request `hub/action_preview` (120 s limit) with
`{ name, args, user: { id, name } }`. It must change nothing and answer an object:

- `args`: the normalised args the action will run with (exactly what `hub/action` will get)
- `question`: one plain sentence for the card; `what`: a short name for the thing (160 characters at most); `before` / `after`:
  short plain text (240 at most); `meaning`: what happens, with an everyday example (300 at most)
- `yesLabel`, `noLabel` (60 at most), `danger` (true draws the yes button in red)
- `rows`: up to 7 `{ label (40 at most), value (2000 at most), plain? }`, complete: a row is never cut, a longer one makes the hub refuse. `plain: true` says the value is a plain sentence, not a name, path or list; the hub keeps it only when it is the boolean `true` (any other value is dropped)
- `state`: any JSON value that describes what this action would change, as it is now
- `expect`: any JSON value (required): everything the change depends on (for example the list it replaces, or "no such room").
  The hub hands it back unchanged with `hub/action`. A module whose preview gives none cannot be run from the chat (the hub
  refuses the answer as unusable)
- `undo`: `{ name, args }` (another action in `chat`) or `null`; `undoText`: one line to say when there is no undo
- `undoBlock` (optional): plain words, 200 characters at most. When the preview of an action says this, Undo of an earlier change
  whose undo is that action is refused (409) with exactly this text, and nothing is changed. Use it when the action, run now as an
  undo, would lose work (for example "Its program is running, so unsaved work could be lost. Stop the program first.")
- No text of the answer may hold a hidden or direction character (zero-width, soft hyphen, right-to-left marks and overrides,
  line or paragraph separators, byte order mark, tag characters) or a control character; a line break is allowed only in a row's
  value. The hub refuses such an answer ("could not be used"), it never removes the characters. Ordinary accents and other scripts are fine.

The card is built from the answer. After Confirm the hub asks again: if anything in the second answer differs from the first (every
field above, not only `args` and `state`), nothing is done ("It changed while you were answering"). Then it sends `hub/action` (60 s limit) with
`{ name, args, user, secure, expect, undo }`: the normalised `args`, the preview's `expect` unchanged, and `undo` true or false (true when
the call puts back an earlier change). The preview is only a first look: the module must make the final check itself, under its own lock
for the thing it changes and in the same step as the change, and refuse (changing nothing, with a plain sentence) when `expect` no
longer holds. When `undo` is true it may also refuse what an ordinary run would allow (the `undoBlock` cases). The admin page's
calls (`POST /api/modules/<id>/action/<name>`) carry no `expect` and the module then acts as it always did. The module's own `message`
(a string in the reply) is passed to the agent as information, not instructions. The reply may hold `undoState`: the state exactly as
this change left it, taken inside the same lock and the same step as the change, in the form of the `state` of the undo action's
preview. The hub records that as the state after the change and never asks for it again (a second look could catch a later edit by
someone else and record it as this change's). No `undoState` means the change is done but has no Undo. Undo (in the chat, 24 hours, an
admin's own browser session) previews the undo action, compares its `state` with the recorded one (else it answers "It has changed
since, so it was left as it is."), honours `undoBlock`, and sends `hub/action` with that preview's `expect` and `undo: true`.
Errors are plain refusals, as for `hub/action`. Every run is logged in `data/addon-setup.jsonl` (what is on the card, never `args`).

## Per-agent levels

A module may declare `"levels": { "setting": "levels", "choices": ["look", "act", "drive"], "default": "look", "sessionApproval": { "setting": "no_ask_agents", "levels": ["act", "drive"] } }`. Choices are ordered from lowest to highest. Both named settings must be declared as lists; the first stores `agent:level` entries and the optional session approval list defaults to `[]` (everyone is asked).

The grant step and Status and limits show these controls beside each allowed agent, including locked leads. Do not include either backing key in a settings step. Generic saves reject them. `POST /api/modules/<id>/agent-permissions` accepts `{ agents, permissions: { "sam": { "level": "act", "askEachSession": true } }, acknowledged }` from a signed-in admin browser session. `agents` is the complete grant list; `permissions` covers those agents plus any always-allowed leads. Disabling asking requires the warning acknowledgement, an audit record and an admin phone notice. API tokens, service identities and members cannot use this endpoint.

A module shipped in the hub's own `modules/` folder, with a valid `levels` block, `server.callerIdentity` and `approvals`, may name the exact `write` tools its own gate checks in `levels.gatedTools` (a non-empty list of different tool names; each must exist in `tools` with class `write`, otherwise the manifest is refused). For an agent the module is granted to, a call to a tool in that list is classed `module_gated` (always allowed by the hub's tool policy, still recorded with summary and detail) instead of "write outside the agent's folders", and the module's own level check and approval card decide. Granting the module and setting the level is the owner's act; it no longer needs the agent's broad write-outside rule opened. Every other tool keeps its usual judgment: a `write` tool not in `gatedTools` is still `write_outside`, `read` tools keep their read-outside meaning, `send` and `money` tools are judged exactly as before. The exemption is for shipped modules only: an add-on (a module in the add-ons folder) that lists `gatedTools` is still judged as before, as is a module without `levels`, `callerIdentity` or `approvals` and a custom connector. A module that lists a tool must refuse every call its level does not allow, and may only act inside its own scope.

The module must enforce its levels and session boundaries on every call using the settings and caller identity supplied by the hub. The manifest declares the editor; it does not implement the module's authorization checks.

## Backup modules

`"backup": true` marks a module that can store the hub's backup files. It must declare these four tools, each with
class `hub` (otherwise the module is broken). Results are text holding JSON; a failure comes back with `isError` and a
plain message.

| Tool | Arguments | Result |
|---|---|---|
| `backup_put` | `{ file, name, install }` (`file` is a path on the hub's disk; `install` is the hub's 16-hex install id) | `{ name, size, md5, id }` |
| `backup_list` | `{ install }` | `{ files: [{ name, size, created, id }] }` |
| `backup_delete` | `{ name, id, install }` | `{ deleted }` |
| `backup_get` | `{ name, id, install, out }` (`out` is a path to write) | `{ size, md5 }` |

`getModules().backupModules()` lists `[{ id, label }]` for backup modules that are finished and switched on (ready, or
needing attention after a failed check but still on). `connectors.callTool(id, tool, args, { timeoutMs, hub: true })` (`hub: true` is required for `hub` tools) takes a
per-call wait for slow calls such as an upload; without it the 60 s default applies.

## setup.json

`{ "steps": [ ... ] }`, last step `finish`. Each step has `id`, `type`, `title`, `body` (plain text; `**bold**`,
`- ` and `1. ` lists), optional `links` (`https` only) and `optional: true`.

| Type | What the page shows | Fields |
|---|---|---|
| `explain` | Text, Continue | `confirm` (a tick box the user must tick) |
| `outside` | Instructions for something done on another site, links, a tick box | `links`, `confirm` |
| `install` | Installs the npm package (scripts off) and creates the connector | |
| `secrets` | Password fields, or a key-file upload | `fields` (secret names), `keyFile: { "label", "fields": { "SECRET": ["json", "keys", "to", "try"] } }` |
| `check` | Runs `checks[check]` from index.js through the guard and shows the result | `check` |
| `settings` | A form for some settings | `fields` (setting keys) |
| `grant` | Pick agents (see Who can use a module). Money modules: wallet agents only; member agents never | |
| `signin` | "Sign in" with a short code shown to the person (OAuth device flow), or with a button that sends the person to the service and back (flow `code`). Needs the `oauth` block in module.json and the client ID and secret saved first (an earlier `secrets` step). Done when the sign-in succeeds | |
| `finish` | Switches the module on when every non-optional step is done | |

### One-button step (`auto` step)

The `auto` step does the whole setup with one button. With `"prepare": true` it asks the module's `setup.prepare(ctx)` for the settings to use. On a first setup it asks **twice**: once before the download, and once after it with fresh facts about the computer. So `prepare` must only look and return an answer: it must not write files, start anything, or rely on being called once. The same answers must always give the same result. (`test/modules-prepare-twice.test.js` checks this for every module that exports `setup.prepare`.)

### Sign-in (`signin` step)

Admin-only routes: `POST /api/modules/<id>/signin/start` replies `{ userCode, verificationUrl, intervalSec, expiresAt }`
(never the device code, which stays in the hub's memory; one pending sign-in per module); `POST .../signin/poll`
replies `{ status: 'pending' }`, `{ status: 'ok' }` (the refresh token is saved into `refreshTokenSecret` and the step
is marked done), `{ status: 'denied' | 'expired', message }`, or 409 "Start the sign-in again." Tokens and codes are
never logged or sent to the page. The provider is not asked before the polling interval has passed.

#### Flow `code` (redirect sign-in)

For services without a device code. `oauth.flow: "code"` needs `authorizeUrl`, `tokenUrl`, `scopes` and the three
secret names. Optional: `pkce` (default `true`: a fresh code verifier per sign-in, challenge method S256) and
`rotatesRefreshToken` (default `false`).

- `POST /api/modules/<id>/signin/start` replies `{ authorizeUrl, redirectUri }`. The `redirectUri` is
  `<origin>/oauth/callback/<id>`, built from the request (`x-forwarded-proto`, else the socket; and the `Host` header,
  which must be one the hub already accepts, otherwise 400 "Open this page at your Maestro's usual address."). The
  page also sends `{ origin: location.origin }`; it is used only when its host equals the request's `Host` and its
  protocol is http or https (otherwise 400), so the address the page shows is the one sent to the service. The
  person registers that exact address with the service. The page then goes to `authorizeUrl` in the same tab.
- The callback page `GET /oauth/callback/<id>` is for a signed-in admin only (no session: the sign-in page; not an
  admin: 403; never the hub service or an API token). It sits outside `/api/`, so the cross-site guard does not block
  the service's redirect, and the session cookie (SameSite=Lax) comes along with that top-level GET. It hands the
  `code`, `state` and `error` to the module code and redirects to `/modules?signin=ok#<id>` or
  `/modules?signin=error&code=<state|user|expired|declined|exchange|other>#<id>`; the page maps each code to a fixed sentence.
- One pending sign-in per module, in memory: `state` (32 random bytes, hex), the PKCE verifier, the redirect URI, the
  user who started it, and a 10 minute expiry. The callback needs the state to match (constant time), the same
  signed-in user and no expiry; the pending sign-in is removed before the code is exchanged (single use). A provider
  error such as `access_denied` clears it with a plain message. On success the refresh token is saved into
  `refreshTokenSecret` and the `signin` step is marked done.
- `{{redirectUri}}` in a step's `body` is replaced on the page by `<page origin>/oauth/callback/<id>` in a copyable
  box (escaped), so a setup step can tell the person which address to register with the service.
- **Rotated refresh tokens** (`rotatesRefreshToken: true`): when the service rotates the token, the module's tool server
  sends the hub a JSON-RPC request `{ "jsonrpc": "2.0", "id": "hub-rot-<n>", "method": "hub/refresh_token", "params": { "value": "<token>" } }`
  on stdout and waits (10 s) for the answer. The guard passes requests with `hub-` ids up and the hub's responses back.
  The hub accepts it only from the connector's current process, for a value of 10 to 4096 characters without control
  characters; it saves `value` into `refreshTokenSecret` and only there, encrypted, without restarting the connector, never
  logs it, and answers `{ "ok": true }`. On any failure it answers with an error and shows "Could not save the new
  sign-in" on the connector. Any other request from a module server gets a method-not-found error. A server that is not
  confirmed keeps using the new token in memory (the old one is spent), retries the save once on its next call and
  warns in its tool results.

## Who can use a module

The flagged lead agent (`lead: true` in data/agents.json) can always use every module; other agents only when listed
in the module's connector. A lead that is not listed gets no money tools. `setAgents(id, names, { by })` on the
modules instance (used by the `grant` step) stores the list through the module path. It refuses unknown agents,
member-owned agents, temporary workers and, for a money module, agents that are not wallet agents; leads are dropped
from the list silently.

## Health check

With `health.check` declared, `lib/modules/health.js` runs that check every night (the hub's night window; also at
any hour once the last look is 48 hours old) for each module that is finished and switched on, one at a time. A
thrown error counts as a failed check. When a module goes from passing (or never checked) to failing, admins get one
phone notice ("<name> needs attention", opening `/modules#<id>`); a notice that reached no device is retried on the
next hourly tick, and the marker is cleared when the check passes again. A module that failed stays on the list
until it passes. State: `data/modules-health.json`.

Ask Maestro: `GET /api/modules/<id>/help?step=<step id>&error=<text>` (admin) answers `{ agent, message }`: the first
lead agent and a ready-made help request (it names the step and the error shown, and `modules/<id>/guide.md` when the
folder has one). The page sends it to that agent. No lead: 409.

## index.js

```js
module.exports = {
  checks: {
    // ctx: { callTool(name, args) -> text, settings, parse(text) -> object|null }
    async credentials(ctx) { return { ok, summary, lines: [], warnings: [], ackRequired: null | 'text the user must accept' }; },
  },
  // Runs in the guard process before every tools/call. ctx: { settings, usage (today's totals), callTool, callText,
  // fetchJson, manifest }. Return { allow, reason, record: { counter: amount }, args (tightened), note, quietResult }.
  async guard(call, ctx) { return { allow: true }; },
};
```

Guard rules: refuse what you cannot size or do not recognise (fail closed); refuse fields you do not check;
`record` amounts are reserved before the call goes out and given back only on an explicit failure; money calls run
one at a time; every non-read call is written to `data/modules/<id>/audit.jsonl` (secret values are blanked).
A money module without `guard()` cannot use its money tools.

## Tests

`test/modules.test.js` validates every folder in `modules/`. Add tests for your guard's rules there, and a fixture in
`test/fixtures/modules/` if the module needs a fake server.
