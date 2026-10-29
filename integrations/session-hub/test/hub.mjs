/**
 * Offline gate for the session hub.
 *
 * The plugin is browser-only, so the test drives its bundle against fake client
 * controllers: sorting, pinning, workspace attribution, and the registrations the
 * sidebar depends on.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

let checks = 0;
/**
 * Run one named assertion group.
 * @param {string} label - case name.
 * @param {() => Promise<void>|void} body - assertions.
 */
async function test(label, body) {
  await body();
  checks += 1;
  process.stdout.write(`ok ${checks} ${label}\n`);
}

/**
 * A snapshot store with manual notify, mirroring the client controllers.
 * @param {object} initial - snapshot value.
 * @returns {object} the store.
 */
function store(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
    listeners,
  };
}

/** A React stub that renders function components and records hooks. */
function createReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
}

/** Flatten a stub-rendered tree into visible text. */
function text(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join(' ');
  if (typeof node.type === 'function') return text(node.type(node.props));
  return text(node.children);
}

/** Collect every element with a predicate. */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (typeof node.type === 'function') {
    findAll(node.type(node.props), predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  findAll(node.children, predicate, out);
  return out;
}

/**
 * Load the bundle and apply it against a fake client context.
 * @param {object} options - fake service and clock.
 * @returns {Promise<object>} the applied context plus captured registrations.
 */
async function boot({ sessions, workspaces, service = {} }) {
  const source = await readFile(join(root, 'lib', 'client.js'), 'utf8');
  const registrations = [];
  const elements = [];
  const document = {
    getElementById: (id) => elements.find((element) => element.id === id) ?? null,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    head: { appendChild: (element) => elements.push(element) },
  };
  const sandbox = {
    window: { __ModuleLoader__: { load: (registration) => registrations.push(registration) } },
    document,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].id, '@local/session-hub');

  const React = createReact();
  const mod = registrations[0].factory(() => React);
  const seats = [];
  const bodies = [];
  const dictionaries = [];
  const uiWorkspace = {
    sessions: { list: store(sessions) },
    workspaces: { list: store(workspaces) },
    pinSession: async (id) => { service.pinned?.push(id); },
    unpinSession: async (id) => { service.unpinned?.push(id); },
    openSession: (id) => { service.opened?.push(id); },
  };
  const ctx = {
    effect: (fn) => fn(),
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
    uiWorkspace,
  };
  mod.apply(ctx);
  const page = bodies.find((entry) => entry.definition.name === 'main');
  const row = bodies.find((entry) => entry.definition.name === 'sidebar.panellist');
  const t = (key) => dictionaries[0].copies.zh[key] ?? key;
  return { mod, seats, bodies, page, row, t, elements, uiWorkspace };
}

await test('package.json declares a browser-only plugin', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@local/session-hub');
  assert.equal(manifest.exports['./client'], './lib/client.js');
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.equal(manifest.dependencies, undefined, 'no runtime dependency to install');
});

await test('the sidebar row comes before the other panels', async () => {
  const booted = await boot({
    sessions: { ids: [], byId: {} },
    workspaces: { items: [], pinnedSessionIds: [], archivedSessionIds: [] },
  });
  assert.deepEqual(booted.seats, ['main', 'sidebar.panellist']);
  assert.equal(booted.row.definition.id, booted.page.definition.key);
  assert.equal(booted.row.definition.id, 'recent');
  assert.equal(booted.row.definition.order, 5, 'ahead of 看板 (20) and 主机 (30)');
  assert.equal(booted.row.definition.label(), '近期');
  assert.equal(booted.elements.length, 1);
});

await test('the list sorts by activity, pins first, and hides blanks and archives', async () => {
  const now = Date.now();
  const sessions = {
    ids: ['a', 'b', 'c', 'd', 'e'],
    byId: {
      a: { id: 'a', title: '旧会话', updatedAt: now - 86_400_000, blank: false },
      b: { id: 'b', title: '最新会话', updatedAt: now - 60_000, blank: false },
      c: { id: 'c', title: '置顶会话', updatedAt: now - 7_200_000, blank: false },
      d: { id: 'd', title: '', updatedAt: now - 30_000, blank: true },
      e: { id: 'e', title: '已归档', updatedAt: now - 10_000, blank: false },
    },
  };
  const workspaces = {
    items: [
      { workspaceId: 'ws1', title: '智能云存', sessionIds: ['a', 'b'] },
      { workspaceId: 'ws2', title: 'AISeller', sessionIds: ['c', 'e'] },
    ],
    pinnedSessionIds: ['c'],
    archivedSessionIds: ['e'],
  };
  const booted = await boot({ sessions, workspaces });
  const tree = booted.page.component({ t: booted.t, service: booted.uiWorkspace });
  const rendered = text(tree);

  assert.match(rendered, /近期会话/);
  assert.match(rendered, /3 个会话/, 'blank and archived rows are not counted');
  assert.match(rendered, /2 个工作区/);
  const order = findAll(tree, (node) => node.props && node.props['data-recent-session'] !== undefined)
    .map((node) => node.props['data-recent-session']);
  assert.deepEqual(order, ['c', 'b', 'a'], 'pinned first, then newest activity');
  assert.ok(order.indexOf('e') === -1, 'archived sessions stay hidden');
  assert.match(rendered, /智能云存/);
  assert.match(rendered, /AISeller/);
});

await test('pin and unpin call the client controller without opening the session', async () => {
  const now = Date.now();
  const calls = { pinned: [], unpinned: [], opened: [] };
  const booted = await boot({
    sessions: { ids: ['x', 'y'], byId: { x: { id: 'x', title: '甲', updatedAt: now }, y: { id: 'y', title: '乙', updatedAt: now - 1000 } } },
    workspaces: { items: [], pinnedSessionIds: ['x'], archivedSessionIds: [] },
    service: calls,
  });
  const tree = booted.page.component({ t: booted.t, service: booted.uiWorkspace });

  const unpin = findAll(tree, (node) => node.type === 'button' && text(node) === '取消置顶')[0];
  assert.ok(unpin !== undefined);
  const event = { stopPropagation: () => { event.stopped = true; } };
  unpin.props.onClick(event);
  assert.equal(event.stopped, true, 'the row click must not fire when pinning');
  assert.deepEqual(calls.unpinned, ['x']);
  assert.deepEqual(calls.opened, []);

  const pin = findAll(tree, (node) => node.type === 'button' && text(node) === '置顶')[0];
  assert.ok(pin !== undefined);
  pin.props.onClick({ stopPropagation: () => {} });
  assert.deepEqual(calls.pinned, ['y']);

  const row = findAll(tree, (node) => node.props && node.props['data-recent-session'] === 'y')[0];
  row.props.onClick();
  assert.deepEqual(calls.opened, ['y']);
});

await test('an empty board says so instead of rendering a blank page', async () => {
  const booted = await boot({
    sessions: { ids: [], byId: {} },
    workspaces: { items: [], pinnedSessionIds: [], archivedSessionIds: [] },
  });
  const rendered = text(booted.page.component({ t: booted.t, service: booted.uiWorkspace }));
  assert.match(rendered, /还没有会话/);
  assert.match(rendered, /点击任意一行直接打开会话/);
});

process.stdout.write(`\n${checks} checks passed\n`);
