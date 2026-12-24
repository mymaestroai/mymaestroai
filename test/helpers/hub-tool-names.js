'use strict';
// The names of the hub tools an agent can be given (lib/sdk-chat's tool lists), collected the same way for the feature-guide
// coverage test and for scripts/build-feature-guide.js --baseline: the names written out in lib/sdk-chat.js (both tool paths), plus
// the names the tool modules it uses declare. `libDir` must be a lib/ folder from a throwaway install (makeIsolatedInstall):
// the modules are loaded from it, so nothing under the real data/ is touched.
const fs = require('node:fs');
const path = require('node:path');

function hubToolNames(libDir) {
  const names = new Set();
  const src = fs.readFileSync(path.join(libDir, 'sdk-chat.js'), 'utf8');
  for (const m of src.matchAll(/sdk\.tool\('([a-z][a-z0-9_]*)'/g)) names.add(m[1]);
  for (const m of src.matchAll(/^ {6}name: '([a-z][a-z0-9_]*)',$/gm)) names.add(m[1]);
  const mod = (f) => require(path.join(libDir, f));
  const add = (v) => { for (const n of [].concat(v)) if (typeof n === 'string' && n) names.add(n); };
  const specs = (list) => (list || []).map((s) => s.name);
  add(specs(mod('wallet/tools').toolSpecs()));
  add(specs(mod('comms/tools').toolSpecs()));
  add(specs(mod('agent-mail/tools').toolSpecs()));   // mail_search, mail_read, mail_draft (only for an agent with a mailbox)
  add([mod('team-plan').PLAN_TOOL.name, mod('team-plan').SET_TOOL.name]);
  for (const [f, k] of [['model-offer-switch', 'TOOL'], ['behaviour-switch', 'TOOL'], ['connector-access', 'TOOL'], ['research', 'TOOL'], ['settings-tool', 'TOOL'],
    ['local-model-tool', 'TOOL'], ['net/share-tool', 'TOOL'], ['feature-guide-tool', 'TOOL'], ['project-tool', 'SPEC'], ['disk-space-tool', 'TOOL'], ['addon-setup-tool', 'TOOL'], ['approval-advice', 'TOOL']]) add(mod(f)[k].name);
  add(specs(mod('browser-tools').TOOLS));   // the sealed web browser's seven tools (only for an agent with the browser grant)
  add(specs(mod('hand-off-tools').TOOL_SPECS));
  add(specs(mod('jobs').TOOL_SPECS));
  add(specs(mod('scheduled-tasks').TOOL_SPECS));
  add(specs(mod('net/link-tools').TOOLS));
  add(mod('team-usage').TOOL_NAME);
  add(specs(mod('board-tools').TOOLS));   // team boards: board_list, board_read, board_post, board_create, board_members (only while the behaviour change is on)
  return [...names].sort();
}

module.exports = { hubToolNames };
