'use strict';
/**
 * Tiger Team is no longer offered (owner decision 2026-11-28).
 *
 * The engine stays in the code (sdk-chat, tiger-team-*.js, the page), but the feature is switched off: its routes and page
 * answer 404, no agent has the start_tiger_team or request_additional_rounds tool, and no prompt tells an agent it exists.
 * Tests that exercise the engine switch it on with _setOfferedForTests(true).
 * No setting, no environment variable and no route can switch it on.
 */
let on = false;
module.exports = { offered: () => on, _setOfferedForTests(v) { on = v === true; } };
