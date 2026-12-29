'use strict';
// The look of the lead agent on a new install: its icon and its one-line description (blurb).
// The one-time fill for installs that already exist lives in lib/agents.js (fillLeadLook); it is re-exported here.

const LEAD_ICON = '🎻';   // no variation selector
const LEAD_BLURB = 'Your main assistant. Start here with anything.';

/** fillLeadLook({ agentsFile, markerFile }) -> see lib/agents.js. Required late: lib/agents requires this file. */
function fillLeadLook(opts) { return require('./agents').fillLeadLook(opts); }

module.exports = { LEAD_ICON, LEAD_BLURB, fillLeadLook };
