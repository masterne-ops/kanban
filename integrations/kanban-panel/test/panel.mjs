/**
 * Offline gate for the Kanban Sidebar panel.
 *
 * Three things are checked without a browser and without the Host:
 * 1. the package manifest the client-modules scan reads,
 * 2. the read model shaping (`lib/overview.js`),
 * 3. the hand-authored browser bundle, executed against a fake module loader and
 *    a fake Cordis context, so registration drift fails here instead of in the GUI.
 * Plus the Host route handler: guards, JSON shapes, and the failure mapping.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { buildOverview, isoDay } from '../lib/overview.js';
import { PanelApiError, normalizeBaseUrl } from '../lib/api.js';
import { createHandler, HEALTH_PATH, OVERVIEW_PATH, ROUTE_PREFIX } from '../index.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

let checks = 0;
/**
 * Run one named assertion group.
 * @param {string} label - case name.
 * @param {() => Promise<void>|void} body - the assertions.
 */
async function test(label, body) {
  await body();
  checks += 1;
  process.stdout.write(`ok ${checks} ${label}\n`);
}

/** A fake response object the handler can write to. */
function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: undefined,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
    },
    end(body) {
      this.body = body === undefined ? '' : JSON.parse(String(body));
    },
  };
}

/**
 * One request through the handler.
 * @param {object} handler - route handler.
 * @param {object} options - request shape.
 * @returns {Promise<{status: number, headers: object, body: object}>} the response.
 */
async function call(handler, { method = 'GET', url = OVERVIEW_PATH, headers = {}, host = '127.0.0.1:54499' } = {}) {
  const res = fakeResponse();
  await handler({ method, url, headers: { host, 'x-kanban-panel': '1', ...headers } }, res);
  return res;
}

await test('package.json declares the browser half', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@local/kanban-panel');
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.exports['./client'], './lib/client.js');
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.dsh.client.external, undefined, 'only seed modules are required');
});

await test('patch row names the package and the credential reference', async () => {
  const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /name: '@local\/kanban-panel'/);
  assert.match(patch, /id: kanban-panel/);
  assert.match(patch, /passwordRef: KANBAN_PASSWORD/);
});

await test('isoDay formats a local calendar day', () => {
  assert.equal(isoDay(new Date(2026, 9, 28, 23, 5)), '2026-10-28');
});

await test('overview groups tasks, counts statuses, and flags overdue work', () => {
  const state = {
    boards: [
      { key: 'board-a', label: '项目甲', localPath: '/tmp/a' },
      { key: 'board-b', label: '', localPath: '' },
    ],
    tasks: [
      { id: 't-1', no: 1, board: 'board-a', title: '做 A', status: 'todo', due: '2026-10-01' },
      { id: 't-2', no: 2, board: 'board-a', title: '做 B', status: 'doing', due: '2026-11-30', assignee: 'cory' },
      { id: 't-3', no: 3, board: 'board-a', title: '做 C', status: 'done', due: '2026-09-01' },
      { id: 't-4', no: 4, board: 'board-b', title: '做 D', status: 'todo' },
      { id: 't-5', no: 5, board: '', title: '无项目', status: 'todo' },
      { id: 't-6', no: 6, board: 'board-gone', title: '孤儿', status: 'todo' },
    ],
  };
  const overview = buildOverview(state, {
    generatedAt: '2026-10-28T12:00:00.000Z',
    now: new Date(2026, 9, 28, 9, 0),
  });
  assert.equal(overview.ok, true);
  assert.equal(overview.generatedAt, '2026-10-28T12:00:00.000Z');
  assert.equal(overview.totals.projects, 2);
  assert.equal(overview.totals.tasks, 6);
  assert.equal(overview.totals.todo, 4, 'totals cover every task, including the two orphans');
  assert.equal(overview.totals.doing, 1);
  assert.equal(overview.totals.done, 1);
  assert.equal(overview.totals.overdue, 1, 'only the unfinished past-due task counts');
  assert.equal(overview.orphanTasks, 2, 'tasks of unknown or empty projects are reported, not silently grouped');

  const first = overview.projects[0];
  assert.equal(first.key, 'board-a');
  assert.equal(first.label, '项目甲');
  assert.equal(first.path, '/tmp/a');
  assert.deepEqual(first.counts, { todo: 1, doing: 1, done: 1 });
  assert.deepEqual(first.tasks.map((task) => task.id), ['t-2', 't-1', 't-3'], 'doing first, then by due date');
  assert.equal(first.tasks[1].overdue, true);
  assert.equal(first.tasks[2].overdue, false, 'a done task is never overdue');

  const second = overview.projects[1];
  assert.equal(first.workspaceId, '', 'the read model carries a stable workspace slot the Host fills');
  assert.equal(second.label, 'board-b', 'a board without a label falls back to its key');
  assert.equal(second.counts.todo, 1);
});

await test('overview tolerates a state document without boards or tasks', () => {
  const overview = buildOverview(undefined, { now: new Date(2026, 9, 28) });
  assert.deepEqual(overview.projects, []);
  assert.equal(overview.totals.tasks, 0);
});

await test('normalizeBaseUrl validates the address', () => {
  assert.equal(normalizeBaseUrl('https://example.com/kanban/'), 'https://example.com/kanban');
  assert.throws(() => normalizeBaseUrl('ftp://example.com'), PanelApiError);
  assert.throws(() => normalizeBaseUrl('https://example.com/kanban?x=1'), PanelApiError);
});

/**
 * Flatten a stub-rendered element tree into its text content, calling function
 * components the way React would.
 * @param {unknown} node - element, text, or array.
 * @returns {string} the visible text.
 */
function flattenTree(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenTree).join(' ');
  if (typeof node.type === 'function') return flattenTree(node.type(node.props));
  return flattenTree(node.children);
}

await test('browser bundle registers the tab type and its body through the loader facade', async () => {
  const source = await readFile(join(root, 'lib', 'client.js'), 'utf8');
  const registrations = [];
  const elements = [];
  const document = {
    getElementById(id) {
      return elements.find((element) => element.id === id) ?? null;
    },
    createElement(tag) {
      return { tag, id: '', textContent: '' };
    },
    head: {
      appendChild(element) {
        elements.push(element);
      },
    },
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(registration) {
          registrations.push(registration);
        },
      },
    },
    document,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        totals: { projects: 1, tasks: 1, todo: 0, doing: 1, done: 0, overdue: 0 },
        projects: [
          { key: 'board-a', label: '项目甲', path: '/tmp/a', workspaceId: 'ws-1', counts: { todo: 0, doing: 1, done: 0 }, overdue: 0, tasks: [] },
        ],
      }),
    }),
    AbortController,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });

  assert.equal(registrations.length, 1, 'one bundle, one registration');
  const registration = registrations[0];
  assert.equal(registration.id, '@local/kanban-panel', 'the id is the package name the Host serves');

  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  };
  const mod = registration.factory((specifier) => {
    assert.equal(specifier, 'react', 'the bundle must import nothing beyond the platform seed');
    return React;
  });
  assert.equal(typeof mod.apply, 'function');
  assert.equal([...mod.inject].join(','), 'slots,locale,sidebarRightTabs');

  const tabTypes = [];
  const bodies = [];
  const effects = [];
  const disposers = [];
  const seats = [];
  const dictionaries = [];
  const ctx = {
    effect(fn, label) {
      effects.push(label);
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    locale: {
      register(namespace, copies) {
        dictionaries.push({ namespace, copies });
        return () => {};
      },
      bind(namespace) {
        const copies = dictionaries.find((entry) => entry.namespace === namespace)?.copies.zh ?? {};
        return (key) => copies[key] ?? key;
      },
    },
    sidebarRightTabs: {
      register(definition) {
        tabTypes.push(definition);
        return () => {};
      },
    },
    slots: {
      inject(seat, register) {
        seats.push(seat);
        return register();
      },
      register(definition, component) {
        bodies.push({ definition, component });
        return () => {};
      },
    },
  };
  mod.apply(ctx);

  assert.equal(tabTypes.length, 1);
  const type = tabTypes[0];
  assert.equal(type.kind, 'kanban');
  assert.equal(type.id, '@local/kanban-panel');
  assert.equal(type.title(), '看板');
  assert.equal(type.guide.length, 1, 'the guide card is the only way into the page');
  assert.equal(type.guide[0].id, 'board');
  assert.equal(type.guide[0].title(), '看板');

  // Left sidebar: the row that makes the panel discoverable, and the page it selects.
  assert.ok(seats.includes('sidebar.panellist'), 'the panel row registers into the sidebar list');
  assert.ok(seats.includes('main'), 'the page registers into the main keyed slot');
  const row = bodies.find((entry) => entry.definition.name === 'sidebar.panellist');
  const page = bodies.find((entry) => entry.definition.name === 'main');
  assert.ok(row !== undefined && page !== undefined);
  assert.equal(row.definition.id, page.definition.key, 'the row id addresses the main slot key');
  assert.equal(row.definition.id, 'kanban');
  assert.equal(typeof row.definition.order, 'number');
  assert.equal(row.definition.label(), '看板');
  assert.equal(typeof row.component, 'function', 'the row needs a glyph component');

  const body = bodies.find((entry) => entry.definition.name === 'sidebar.right.pane.tab');
  assert.equal(body.definition.key, type.id, 'the tab body key is the registration id');
  assert.equal(typeof body.component, 'function');
  assert.equal(dictionaries.length, 1, 'one dictionary namespace, zh and en');

  // Render once with the stub hooks: the tree must be element-shaped, and the
  // first paint must be the loading state rather than a crash on absent data.
  assert.equal(bodies.length, 3, 'row glyph, main page, and tab body');
  const t = (key) => dictionaries[0].copies.zh[key] ?? key;
  const pageTree = page.component({ t });
  assert.match(flattenTree(pageTree), /看板/);
  assert.match(flattenTree(pageTree), /读取中/);
  const tree = body.component({ t });
  const text = flattenTree(tree);
  assert.match(text, /看板/);
  assert.match(text, /读取中/);

  // The marks are written after the first Host read resolves.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.length, 2, 'the panel stylesheet and the workspace-marks stylesheet');
  assert.equal(elements[0].id, 'kanban-panel-style');
  assert.match(elements[0].textContent, /\.kbp\{/);
  const marks = elements.find((element) => element.id === 'kanban-panel-workspace-marks');
  assert.ok(marks !== undefined, 'workspace marks stylesheet exists');
  assert.match(marks.textContent, /\[data-row-key="workspace:ws-1"\]/);
  assert.match(marks.textContent, /看板/);

  // Fiber disposal: every effect's disposer must release its timer and listeners.
  for (const dispose of disposers) dispose();
});

await test('route handler rejects a request without the panel header', async () => {
  const handler = createHandler({ overview: async () => ({ ok: true }) });
  const res = await call(handler, { headers: { 'x-kanban-panel': '' } });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'FORBIDDEN');
});

await test('route handler rejects writes and cross-origin callers', async () => {
  const handler = createHandler({ overview: async () => ({ ok: true }) });
  assert.equal((await call(handler, { method: 'POST' })).status, 405);
  const crossOrigin = await call(handler, { headers: { origin: 'https://evil.example' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.body.error.code, 'FORBIDDEN');
  const sameOrigin = await call(handler, { headers: { origin: 'http://127.0.0.1:54499' } });
  assert.equal(sameOrigin.status, 200);
});

await test('route handler answers health and the overview with no-store', async () => {
  const payload = { ok: true, totals: { projects: 1 }, projects: [] };
  const handler = createHandler({ overview: async () => payload });
  const health = await call(handler, { url: HEALTH_PATH });
  assert.equal(health.status, 200);
  assert.equal(health.body.route, OVERVIEW_PATH);
  const overview = await call(handler, { url: `${ROUTE_PREFIX}/api/overview` });
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.body, payload);
  assert.equal(overview.headers['cache-control'], 'no-store');
  const missing = await call(handler, { url: `${ROUTE_PREFIX}/api/nope` });
  assert.equal(missing.status, 404);
});

await test('route handler maps a configuration failure to 503 and never leaks a secret', async () => {
  const seen = [];
  const handler = createHandler({
    overview: async () => {
      throw new PanelApiError('没有找到看板密码：请在 Harness 凭据中设置 KANBAN_PASSWORD。', { code: 'CONFIG' });
    },
    log: (message) => seen.push(message),
  });
  const res = await call(handler);
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'CONFIG');
  assert.match(res.body.error.message, /KANBAN_PASSWORD/);
  assert.equal(seen.length, 1);
  const network = createHandler({
    overview: async () => {
      throw new PanelApiError('连不上看板服务器：ECONNREFUSED', { code: 'NETWORK' });
    },
  });
  assert.equal((await call(network)).status, 502);
});

await test('host half registers one prefix route and disposes it with the fiber', async () => {
  const { apply } = await import('../index.js');
  const registered = [];
  const disposed = [];
  const effects = [];
  const ctx = {
    logger: { warn: () => {} },
    get: () => undefined,
    inject(deps, callback) {
      assert.deepEqual(deps, ['webServer']);
      callback({
        webServer: {
          register(route) {
            registered.push(route);
            return () => disposed.push(route.path);
          },
        },
        effect(fn) {
          effects.push(fn());
        },
      });
    },
  };
  apply(ctx, { baseUrl: 'https://example.com/kanban', username: 'admin', password: 'secret' });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].kind, 'prefix');
  assert.equal(registered[0].path, ROUTE_PREFIX);
  assert.equal(typeof registered[0].handler, 'function');
  for (const dispose of effects) dispose();
  assert.deepEqual(disposed, [ROUTE_PREFIX], 'the disposer is owned by an effect');
});

process.stdout.write(`\n${checks} checks passed\n`);
