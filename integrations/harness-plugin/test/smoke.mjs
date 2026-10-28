/**
 * Load the plugin the way the Harness loader does, with a minimal context, to
 * catch registration mistakes that unit checks cannot see.
 *
 *   node test/smoke.mjs
 */

import assert from 'node:assert/strict';
import { apply, inject, name } from '../index.js';

const tools = new Map();
const listeners = new Map();
const ctx = {
  logger: { warn: () => {} },
  tools: {
    register(tool) {
      assert.equal(typeof tool.name, 'string');
      tools.set(tool.name, tool);
    },
  },
  get: (service) => (service === 'credentials' ? { resolve: async () => ({ value: 'x' }) } : undefined),
  on: (event, handler) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  },
};

apply(ctx, { baseUrl: 'https://example.invalid/kanban', username: 'admin', passwordRef: 'KANBAN_PASSWORD' });

assert.equal(name, 'kanban');
assert.deepEqual(inject, ['tools']);

const expected = [
  'kanban_status',
  'kanban_sync_workspaces',
  'kanban_assign_project',
  'kanban_project_brief',
  'kanban_tasks',
  'kanban_readme',
  'kanban_inbox',
];
for (const toolName of expected) {
  assert.ok(tools.has(toolName), `missing tool ${toolName}`);
}

const sync = tools.get('kanban_sync_workspaces');
assert.equal(sync.name, 'kanban_sync_workspaces');
assert.equal(typeof sync.execute, 'function');

const assign = tools.get('kanban_assign_project');
const schema = assign.inputSchema ?? assign.parameters;
assert.equal(typeof schema, 'object');

assert.ok(listeners.has('session/event'), 'session/event listener must be registered');
assert.equal(typeof listeners.get('session/event'), 'function');

for (const [event, handler] of listeners) {
  if (event === 'dispose') handler();
}

console.log(`smoke ok: ${tools.size} tools registered, events: ${[...listeners.keys()].join(', ')}`);
process.exit(0);
