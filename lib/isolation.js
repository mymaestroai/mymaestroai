'use strict';
/**
 * isolation.js — "Keep this agent to itself" (agent.isolated === true), the one place that says what it means.
 *
 * An agent kept to itself may use the internet (web search, web pages, and the network its box has, like every agent's box)
 * and its own files (its workspace and its Files folder), and nothing that reaches another agent: it cannot consult, hand off
 * to, list or create agents, read or write the shared memory or the shared table of checked figures, or use data connectors and skill tools, and no other agent can
 * consult it. It always runs in a box.
 */

/** Tools never offered to an agent kept to itself, on any path (the gateway tool loop, the Claude and Codex clients, workers). */
const ISOLATED_DENIED_TOOLS = Object.freeze([
  'consult_agent', 'spawn_workers', 'hand_off', 'hand_off_list', 'hand_off_note', 'hand_off_cancel',
  'list_agents', 'request_agent', 'create_agent',
  'read_shared_memory', 'write_shared_memory', 'search_shared_memory',
  'figure_lookup', 'figure_record',   // the table of checked figures is shared between agents.
  'start_tiger_team', 'read_tiger_team_archive', 'create_task',
  'RestartHub',   // restarting the hub reaches every agent's running work
  'comms_channels', 'comms_send',   // messaging channels reach people and other agents' conversations
  'board_list', 'board_read', 'board_post', 'board_create', 'board_members',   // team boards are shared notes between agents
]);

/** The one plain sentence a refused call gets. */
const ISOLATED_REFUSAL = 'This agent is kept to itself: it cannot reach other agents or the shared memory. It can use the internet and its own files.';

/** isIsolated(agent) -> true when the agent is kept to itself. */
function isIsolated(agent) { return !!(agent && typeof agent === 'object' && agent.isolated === true); }

/** isDeniedTool(name) -> true for a tool an agent kept to itself never gets (an MCP-prefixed name counts by its last part). */
function isDeniedTool(name) {
  const base = String(name || '').replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  return ISOLATED_DENIED_TOOLS.includes(base);
}

module.exports = { ISOLATED_DENIED_TOOLS, ISOLATED_REFUSAL, isIsolated, isDeniedTool };
