/**
 * Shared tool factory: every Kanban tool returns `{text, data?, warning?}` and
 * renders only `text` into the transcript, keeping results compact.
 */

import { defineTool } from '../tool-def.js';
import { assertArgument } from '../scope.js';

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', required: true },
    data: { type: 'json' },
    warning: { type: 'string' },
  },
};

/**
 * Build one registry-ready tool definition.
 * @param {object} options - tool options.
 * @param {string} options.name - model-facing name.
 * @param {string} options.description - model-facing description.
 * @param {object} options.parameters - parameter schema DSL.
 * @param {(args: object, exec: object) => Promise<object>} options.run - implementation.
 * @returns {object} tool definition.
 */
export function defineKanbanTool({ name, description, parameters, run }) {
  return defineTool({
    name,
    description,
    parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      // Scope guard: a machine that only receives work must not address another
      // project just because it knows its key. Visibility filtering happens in
      // the list/status tools; this stops the write path at the door.
      assertArgument(args?.project);
      assertArgument(args?.board);
      assertArgument(args?.boardKey);
      return run(args, exec);
    },
  });
}

/**
 * Count tasks by status.
 * @param {object[]} tasks - tasks to count.
 * @returns {{todo: number, doing: number, done: number}} counts.
 */
export function countByStatus(tasks) {
  const counts = { todo: 0, doing: 0, done: 0 };
  for (const task of tasks) {
    if (Object.hasOwn(counts, task.status)) counts[task.status] += 1;
  }
  return counts;
}
