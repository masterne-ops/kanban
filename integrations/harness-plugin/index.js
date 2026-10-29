/**
 * Kanban integration for DeepSeek Harness.
 *
 * The plugin talks to an existing Kanban server over HTTPS. Nothing here installs,
 * starts, or shells out to a local Kanban CLI, and no credential is ever placed in
 * a tool argument, a tool result, or a log line.
 *
 * L1 additions: Kanban-owned workspace sync, session→project links with a title
 * prefix, development log entries in project READMEs, and an on-demand briefing.
 */

import { setScope } from './lib/scope.js';
import { KanbanClient, normalizeBaseUrl } from './lib/http.js';
import { accountsTool } from './lib/tools/admin.js';
import { chainsTool, nodesTool, subtasksTool } from './lib/tools/breakdown.js';
import { exportTool, inboxTool, knowledgeTool, readmeTool } from './lib/tools/content.js';
import { labelsTool, projectsTool, statusTool, tasksTool } from './lib/tools/core.js';
import { workspaceTools } from './lib/tools/workspace.js';
import { DevLog, logMarker } from './lib/devlog.js';
import { readLinks, renderBriefing, resolveProject } from './lib/project-link.js';
import { WorkspaceSync, formatSyncResult } from './lib/sync.js';

/** Stable Loader identity. */
export const name = 'kanban';

/** Services required before the tools can be registered. */
export const inject = ['tools'];

/** Default credential reference holding the account password. */
const DEFAULT_PASSWORD_REF = 'KANBAN_PASSWORD';

/** Snapshot cache lifetime for hook-driven lookups. */
const SNAPSHOT_TTL_MS = 60_000;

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
 * Resolve one service from the Host context, tolerating both accessor styles.
 * @param {object} ctx - plugin context.
 * @param {string} name - service name.
 * @returns {object|undefined} the service when reachable.
 */
function resolveService(ctx, name) {
  const attempts = [];
  if (typeof ctx.get === 'function') {
    attempts.push(() => ctx.get(name, false), () => ctx.get(name));
  }
  if (ctx.reflect !== undefined && typeof ctx.reflect.get === 'function') {
    attempts.push(() => ctx.reflect.get(name, false), () => ctx.reflect.get(name));
  }
  for (const attempt of attempts) {
    try {
      const hit = attempt();
      if (hit !== undefined) return hit;
    } catch {
      /* try the next accessor */
    }
  }
  return undefined;
}

/**
 * Whether one service is visible from this plugin fiber.
 * @param {object} ctx - plugin context.
 * @param {string} name - service name.
 * @returns {boolean} visibility flag.
 */
function serviceVisible(ctx, name) {
  return resolveService(ctx, name) !== undefined;
}

/**
 * Two-digit local timestamp used by development log entries.
 * @param {Date} date - current time.
 * @returns {string} `MM-DD HH:mm`.
 */
function stamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Register every Kanban tool and the L1 hooks.
 * @param {object} ctx - plugin context.
 * @param {object} config - validated plugin configuration.
 */
export function apply(ctx, config) {
  // Install the project scope before any tool can run: a machine that only
  // receives work sees just the projects listed here, and nothing else.
  setScope(config.projectScope);
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const username = String(config.username ?? '').trim() || 'admin';
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 45_000;
  const maxRetries = Number.isInteger(config.maxRetries) && config.maxRetries >= 0 ? config.maxRetries : 3;
  const syncConfig = {
    enabled: true,
    pollMinutes: 5,
    deleteWithBoard: true,
    followOrder: true,
    ...(config.workspaceSync ?? {}),
  };
  const devLogConfig = { enabled: true, maxLines: 200, onlyLinked: false, ...(config.devLog ?? {}) };

  const client = new KanbanClient({
    baseUrl,
    username,
    timeoutMs,
    password: () => resolvePassword(ctx, config),
  });

  client.maxRetries = maxRetries;

  const log = (message) => {
    try {
      ctx.logger?.warn?.(`[kanban] ${message}`);
    } catch {
      /* logging must never break a turn */
    }
  };

  /**
   * Resolve the workspace registry lazily: at apply time it may still be
   * activating, and a cached `undefined` would disable sync for the whole run.
   * @returns {object|undefined} the registry service when visible.
   */
  const registryNow = () => resolveService(ctx, 'workspaceRegistry');

  /** Run one sync against the registry, if it is reachable at all. */
  const runSync = async (options = {}) => {
    const registry = registryNow();
    if (registry === undefined) return undefined;
    return new WorkspaceSync({ client, registry, config: syncConfig, log }).syncOnce(options);
  };

  /** Services visible from this plugin fiber, for diagnostics. */
  const visibleServices = () => {
    const probe = {};
    for (const name of ['sessions', 'credentials', 'workspaceRegistry', 'storage']) {
      probe[name] = serviceVisible(ctx, name);
    }
    return probe;
  };

  const devlog = devLogConfig.enabled ? new DevLog({ client, maxLines: devLogConfig.maxLines, log }) : undefined;

  /** Cached board snapshot for hook paths. */
  let cache = { at: 0, state: null };
  const boards = async (signal) => {
    if (cache.state !== null && Date.now() - cache.at < SNAPSHOT_TTL_MS) return cache.state;
    const snapshot = await client.getState({ signal });
    cache.state = snapshot?.state ?? null;
    cache.at = Date.now();
    return cache.state;
  };

  if (syncConfig.enabled) {
    const run = () => {
      runSync()
        .then((result) => {
          if (result === undefined) {
            log(`工作区同步跳过：registry 不可见（${JSON.stringify(visibleServices())}）`);
            return;
          }
          const text = formatSyncResult(result);
          if (!text.includes('无变化')) log(text);
        })
        .catch((error) => log(`工作区同步失败：${error?.message ?? error}`));
    };
    const boot = setTimeout(run, 3_000);
    boot.unref?.();
    const interval = syncConfig.pollMinutes > 0 ? setInterval(run, syncConfig.pollMinutes * 60_000) : undefined;
    interval?.unref?.();
    try {
      typeof ctx.on === 'function' && ctx.on('dispose', () => {
        clearTimeout(boot);
        if (interval !== undefined) clearInterval(interval);
      });
    } catch {
      /* older hosts have no dispose event; the timers die with the process */
    }
  }

  /** Per-session tool counters feeding one development log entry per turn. */
  const counters = new Map();
  const writeTurn = async (session, sessionId, turn, tools) => {
    try {
      if (devlog === undefined) return;
      const state = await boards();
      const project = resolveProject({
        sessionId,
        cwd: session?.meta?.cwd,
        boards: state?.boards ?? [],
        links: await readLinks(),
      });
      if (project === null) return;
      if (devLogConfig.onlyLinked && project.via !== 'link') return;
      await devlog.append({
        project: project.key,
        entry: `${stamp(new Date())} · 第 ${turn} 轮 · 工具 ${tools} 次`,
        marker: logMarker(sessionId, turn),
      });
    } catch (error) {
      log(`开发日志写入失败：${error?.message ?? error}`);
    }
  };

  const onEvent = typeof ctx.on === 'function' ? ctx.on.bind(ctx) : undefined;
  onEvent?.('session/event', (session, event) => {
    try {
      const sessionId = session?.id;
      if (typeof sessionId !== 'string') return;
      const state = counters.get(sessionId) ?? { tools: 0, turn: 0 };
      if (event.type === 'tool/call') {
        state.tools += 1;
        counters.set(sessionId, state);
        return;
      }
      if (event.type === 'turn/start') {
        state.turn = Number(event.data?.turn ?? state.turn);
        counters.set(sessionId, state);
        return;
      }
      if (event.type !== 'turn/end') return;
      const turn = Number(event.data?.turn ?? state.turn);
      const tools = state.tools;
      counters.set(sessionId, { tools: 0, turn });
      void writeTurn(session, sessionId, turn, tools);
    } catch (error) {
      log(`会话事件处理失败：${error?.message ?? error}`);
    }
  });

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

  /** On-demand briefing for the session's project. */
  const brief = async (exec) => {
    const session = exec.agent?.session;
    const state = await boards(exec.signal);
    const project = resolveProject({
      sessionId: String(session?.id ?? ''),
      cwd: session?.meta?.cwd,
      boards: state?.boards ?? [],
      links: await readLinks(),
    });
    if (project === null) {
      return {
        text: '当前会话没有关联项目：cwd 不在任何看板项目目录下，也没有用 kanban_assign_project 关联。',
        data: { project: null },
      };
    }
    const readme = await client
      .getReadme(project.key, { signal: exec.signal })
      .then((document) => document?.content ?? '')
      .catch(() => '');
    const logLines = readme
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- '))
      .slice(-3)
      .map((line) => line.replace(/^-\s*/u, ''));
    return {
      text: renderBriefing({
        project,
        tasks: (state?.tasks ?? []).filter((task) => task.board === project.key),
        readme,
        logLines,
      }),
      data: { project },
    };
  };

  for (const tool of workspaceTools({
    client,
    runSync,
    services: visibleServices,
    config: { ...config, titlePrefix: config.titlePrefix !== false },
    ctx,
    brief,
  })) {
    ctx.tools.register(tool);
  }
}
