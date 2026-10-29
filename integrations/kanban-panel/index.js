/**
 * Host half of the Kanban Sidebar panel.
 *
 * The browser bundle cannot call the Kanban server itself: the server is a
 * different origin with no CORS policy and the session lives in the Host's
 * cookie jar. So this half owns exactly one read-only route —
 * `GET /kanban-panel/api/overview` — which logs in with the stored credential,
 * reads one snapshot, and answers the panel's read model. Writes stay with the
 * tool plugin; the panel is deliberately read-only.
 */

import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { PanelApi, PanelApiError, normalizeBaseUrl } from './lib/api.js';
import { buildOverview } from './lib/overview.js';

/** Stable Loader identity. */
export const name = 'kanban-panel';

/**
 * Route prefix this half owns. The client bundle hardcodes the same value,
 * because a served bundle cannot read Host configuration.
 */
export const ROUTE_PREFIX = '/kanban-panel';

/** Route path the panel fetches. */
export const OVERVIEW_PATH = `${ROUTE_PREFIX}/api/overview`;

/** Liveness path; costs one request and no Kanban call. */
export const HEALTH_PATH = `${ROUTE_PREFIX}/api/health`;

/** Default credential reference holding the Kanban account password. */
const DEFAULT_PASSWORD_REF = 'KANBAN_PASSWORD';

/** Default snapshot cache lifetime. */
const DEFAULT_CACHE_SECONDS = 20;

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
 * Resolve the Kanban password, preferring the Harness credential store.
 * @param {object} ctx - plugin context.
 * @param {object} config - plugin configuration.
 * @returns {Promise<string>} the password, or an empty string.
 */
async function resolvePassword(ctx, config) {
  if (typeof config.password === 'string' && config.password !== '') return config.password;
  const ref = String(config.passwordRef ?? '').trim() || DEFAULT_PASSWORD_REF;
  const credentials = resolveService(ctx, 'credentials');
  if (credentials === undefined) return '';
  try {
    const hit = await credentials.resolve(ref);
    return typeof hit?.value === 'string' ? hit.value : '';
  } catch {
    return '';
  }
}

/**
 * Answer one JSON body.
 * @param {object} res - server response.
 * @param {number} status - HTTP status.
 * @param {object} payload - JSON payload.
 * @param {boolean} [head] - whether the request was a HEAD.
 */
function sendJson(res, status, payload, head = false) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(head ? undefined : body);
}

/**
 * Build the route handler.
 *
 * Two cheap guards keep a loopback route from answering any page that happens to
 * know the path: a custom header the client always sends (a cross-origin caller
 * cannot add it without a preflight this route never approves) and an
 * `Origin`/`Host` match when the browser sends an Origin at all.
 *
 * @param {object} options - handler dependencies.
 * @param {() => Promise<object>} options.overview - reads the read model.
 * @param {(message: string) => void} [options.log] - diagnostic sink.
 * @returns {(req: object, res: object) => Promise<void>} the handler.
 */
export function createHandler({ overview, log }) {
  const note = typeof log === 'function' ? log : () => {};
  return async function handler(req, res) {
    try {
      const method = String(req.method ?? 'GET').toUpperCase();
      const head = method === 'HEAD';
      if (method !== 'GET' && !head) {
        sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET。' } });
        return;
      }
      if (String(req.headers['x-kanban-panel'] ?? '') !== '1') {
        sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '缺少面板请求头。' } }, head);
        return;
      }
      const origin = req.headers.origin;
      if (typeof origin === 'string' && origin !== '') {
        let originHost = '';
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = '';
        }
        if (originHost === '' || originHost !== String(req.headers.host ?? '')) {
          sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '跨站请求被拒绝。' } }, head);
          return;
        }
      }

      const pathname = new URL(String(req.url ?? '/'), 'http://panel.invalid').pathname.replace(/\/+$/, '');
      if (pathname === HEALTH_PATH) {
        sendJson(res, 200, { ok: true, route: OVERVIEW_PATH }, head);
        return;
      }
      if (pathname !== OVERVIEW_PATH) {
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的面板接口。' } }, head);
        return;
      }

      const payload = await overview();
      sendJson(res, 200, payload, head);
    } catch (error) {
      const code = error instanceof PanelApiError ? error.code : 'INTERNAL';
      const status = code === 'CONFIG' || code === 'AUTH_FAILED' ? 503 : 502;
      note(`[kanban-panel] ${OVERVIEW_PATH} 失败：${code} ${error?.message ?? error}`);
      sendJson(res, status, {
        ok: false,
        error: { code, message: typeof error?.message === 'string' ? error.message : '看板数据读取失败。' },
      }, String(req.method ?? 'GET').toUpperCase() === 'HEAD');
    }
  };
}

/**
 * Append one line to the boot log when `debug` is on.
 *
 * Activation is otherwise invisible from outside the Host: a route that never
 * registered and a route the connection gate answers look alike over HTTP. This
 * marker makes the difference observable without a browser.
 *
 * @param {object} config - plugin configuration.
 * @returns {(message: string) => void} the sink.
 */
function debugMarker(config) {
  if (config.debug !== true) return () => {};
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  const file = join(home, 'kanban-panel-boot.log');
  return (message) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8');
    } catch {
      /* a diagnostic must never fail activation */
    }
  };
}

/**
 * Register the panel: one route, one lazily built read model.
 * @param {object} ctx - plugin context.
 * @param {object} config - plugin configuration.
 */
export function apply(ctx, config = {}) {
  const mark = debugMarker(config);
  mark(`apply pid=${String(process.pid)}`);
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const username = String(config.username ?? '').trim() || 'admin';
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 15_000;
  const cacheMs = Math.max(0, (Number.isFinite(config.cacheSeconds) ? config.cacheSeconds : DEFAULT_CACHE_SECONDS) * 1000);

  const api = new PanelApi({
    baseUrl,
    username,
    timeoutMs,
    password: () => resolvePassword(ctx, config),
  });

  const log = (message) => {
    try {
      ctx.logger?.warn?.(message);
    } catch {
      /* a diagnostic must never fail a request */
    }
  };

  /** @type {{at: number, data: object}|undefined} */
  let cache;
  let inflight;

  /**
   * Path → workspace id, so the browser can point at the workspace a board owns.
   * A missing registry (headless compositions) simply yields no ids.
   * @returns {Map<string, string>} canonical path to workspace id.
   */
  const workspaceIds = () => {
    const registry = resolveService(ctx, 'workspaceRegistry');
    if (registry === undefined || typeof registry.list !== 'function') return new Map();
    try {
      return new Map(registry.list().map((entity) => [entity.path, entity.id]));
    } catch {
      return new Map();
    }
  };

  // Project scope: a machine that only receives work shows just its own board.
  // Same config key as the tool plugin so one patch entry covers both halves.
  const scopeKeys = Array.isArray(config.projectScope)
    ? config.projectScope.map((value) => String(value ?? '').trim()).filter((value) => value !== '')
    : [];
  const scope = scopeKeys.length === 0 ? null : new Set(scopeKeys);
  const scopedState = (state) => {
    if (scope === null || state === null || typeof state !== 'object') return state;
    const boards = Array.isArray(state.boards) ? state.boards.filter((board) => scope.has(String(board?.key))) : state.boards;
    const tasks = Array.isArray(state.tasks) ? state.tasks.filter((task) => scope.has(String(task?.board))) : state.tasks;
    return { ...state, boards, tasks };
  };

  const overview = async () => {
    if (cache !== undefined && Date.now() - cache.at < cacheMs) return { ...cache.data, cached: true };
    if (inflight !== undefined) return inflight;
    inflight = (async () => {
      const payload = await api.state();
      const data = buildOverview(scopedState(payload?.state), { generatedAt: new Date().toISOString() });
      const ids = workspaceIds();
      for (const project of data.projects) {
        project.workspaceId = ids.get(project.path) ?? '';
      }
      cache = { at: Date.now(), data };
      return { ...data, cached: false };
    })().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };

  const handler = createHandler({ overview, log });

  ctx.inject(['webServer'], (inner) => {
    mark('webServer injected');
    const server = inner.webServer ?? resolveService(inner, 'webServer');
    if (server === undefined || typeof server.register !== 'function') {
      mark('webServer unavailable');
      log('[kanban-panel] webServer 不可用，面板路由未注册。');
      return;
    }
    const dispose = server.register({ kind: 'prefix', path: ROUTE_PREFIX, handler });
    inner.effect(() => dispose, 'kanban-panel: route');
    mark(`route registered ${ROUTE_PREFIX}`);
    try {
      log(`[kanban-panel] 已挂载 ${OVERVIEW_PATH}`);
    } catch {
      /* logging only */
    }
  });
}
