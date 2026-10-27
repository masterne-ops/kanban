/**
 * Kanban integration for DeepSeek Harness.
 *
 * The plugin talks to an existing Kanban server over HTTPS. Nothing here installs,
 * starts, or shells out to a local Kanban CLI, and no credential is ever placed in a
 * tool argument, a tool result, or a log line.
 */

import { KanbanClient, normalizeBaseUrl } from './lib/http.js';
import { accountsTool } from './lib/tools/admin.js';
import { chainsTool, nodesTool, subtasksTool } from './lib/tools/breakdown.js';
import { exportTool, inboxTool, knowledgeTool, readmeTool } from './lib/tools/content.js';
import { labelsTool, projectsTool, statusTool, tasksTool } from './lib/tools/core.js';

/** Stable Loader identity. */
export const name = 'kanban';

/** Services required before the tools can be registered. */
export const inject = ['tools'];

/** Default credential reference holding the account password. */
const DEFAULT_PASSWORD_REF = 'KANBAN_PASSWORD';

/**
 * Resolve the account password, preferring Harness credentials.
 *
 * `password` exists for local test servers only; the profile patch should keep the
 * password out of configuration and point `passwordRef` at a stored credential.
 *
 * @param {object} ctx - plugin context.
 * @param {object} config - plugin configuration.
 * @returns {Promise<string>} password or an empty string.
 */
async function resolvePassword(ctx, config) {
  if (typeof config.password === 'string' && config.password !== '') return config.password;
  const ref = String(config.passwordRef ?? '').trim() || DEFAULT_PASSWORD_REF;
  const credentials = ctx.get('credentials');
  if (credentials === undefined) return '';
  try {
    const hit = await credentials.resolve(ref);
    return typeof hit?.value === 'string' ? hit.value : '';
  } catch {
    return '';
  }
}

/**
 * Register every Kanban tool.
 * @param {object} ctx - plugin context.
 * @param {object} config - validated plugin configuration.
 */
export function apply(ctx, config) {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const username = String(config.username ?? '').trim() || 'admin';
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 45_000;
  const maxRetries = Number.isInteger(config.maxRetries) && config.maxRetries >= 0 ? config.maxRetries : 3;

  const client = new KanbanClient({
    baseUrl,
    username,
    timeoutMs,
    password: () => resolvePassword(ctx, config),
  });

  client.maxRetries = maxRetries;

  const deps = {
    client,
    config: { baseUrl, username, timeoutMs, maxRetries },
    ctx,
  };

  for (const factory of [
    statusTool,
    projectsTool,
    tasksTool,
    labelsTool,
    chainsTool,
    nodesTool,
    subtasksTool,
    readmeTool,
    inboxTool,
    knowledgeTool,
    exportTool,
    accountsTool,
  ]) {
    ctx.tools.register(factory(deps));
  }

}
