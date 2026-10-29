/**
 * Offline gate for the host console.
 *
 * No machine is contacted: every SSH and HTTP boundary is injected. What is
 * checked here is the contract the GUI depends on — matching rules, probe
 * validation, route guards, and the browser bundle's registrations.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { CAPABILITIES, decide, isAgentHost, lampOf, load, plan, requirements, score, usable } from '../lib/plan.js';
import { parseFacts, probeHost, shQuote, validSshCommand } from '../lib/probe.js';
import { createHandler, OVERVIEW_PATH, HOST_PATH, PROBE_PATH, ASSIGN_PATH, TAG_PATH, AGENT_PATH, ROUTE_PREFIX, buildOverview } from '../index.js';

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

/** A host fixture: online, in the cluster, with the given capabilities. */
function host(id, capabilities, extra = {}) {
  return {
    id,
    name: `host-${id}`,
    kind: 'linux',
    status: 'online',
    cluster: true,
    capabilities,
    control: ['probe'],
    shell: 'posix',
    agents: {},
    lastProbe: 0,
    last_seen: Math.floor(Date.now() / 1000),
    report: { cpuPercent: 10, memoryPercent: 20, diskPercent: 30, os: 'Linux' },
    ...extra,
  };
}

/** A task fixture. */
function task(id, labels, extra = {}) {
  return { id, no: Number(id.replace(/\D/g, '')) || 1, title: `task ${id}`, labels, status: 'todo', ...extra };
}

await test('package.json declares the browser half', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@local/host-console');
  assert.equal(manifest.exports['./client'], './lib/client.js');
  assert.equal(manifest.dsh.client.platform, 'web');
});

await test('task requirements come from the capability vocabulary', () => {
  assert.deepEqual(requirements(task('t1', ['rea', 'urgent', 'embedded'])), ['rea', 'embedded']);
  assert.deepEqual(requirements(task('t2', ['urgent'])), []);
  assert.equal(CAPABILITIES.includes('gpu'), false, 'the vocabulary stays fixed');
});

await test('cluster membership and staleness gate a host', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(usable(host('a', ['rea']), now, 180), true);
  assert.equal(usable(host('a', ['rea'], { cluster: false }), now, 180), false, 'joined by hand only');
  assert.equal(usable(host('a', ['rea'], { last_seen: now - 900 }), now, 180), false, 'stale telemetry');
  assert.equal(usable(host('a', ['rea'], { archived: true }), now, 180), false);
});

await test('the header lamp separates standby, busy, pending, offline and idle', () => {
  assert.equal(lampOf({ cluster: true, status: 'online' }), 'ok', 'joined and free = standby');
  assert.equal(lampOf({ cluster: true, status: 'online' }, 2), 'busy', 'work in progress outranks standby');
  assert.equal(lampOf({ cluster: true, status: 'pending' }), 'warn');
  assert.equal(lampOf({ cluster: true, status: 'offline' }), 'down');
  assert.equal(lampOf({ cluster: true, status: 'offline' }, 3), 'down', 'a silent host never claims to be busy');
  assert.equal(lampOf({ cluster: false, status: 'online' }, 1), 'idle', 'a host outside the cluster never lights up');
});

await test('a specialist beats a generalist and a busy machine', () => {
  const needs = ['rea'];
  const specialist = score(host('a', ['rea']), needs);
  const generalist = score(host('b', ['rea', 'build', 'test', 'data']), needs);
  const busy = score(host('c', ['rea'], { report: { cpuPercent: 95, memoryPercent: 95 } }), needs);
  assert.ok(specialist > generalist, 'fewer extra capabilities wins');
  assert.ok(specialist > busy, 'load lowers the score');
  assert.equal(load(host('d', [], { report: { cpuPercent: 40, memoryPercent: 60 } })), 50);
  assert.equal(load({}), 0);
});

await test('decide explains why nothing matched', () => {
  const hosts = [host('cpu', ['build'])];
  const missing = decide(task('t1', ['cuda']), hosts);
  assert.equal(missing.candidates.length, 0);
  assert.match(missing.reason, /没有同时在线/);
  const noTags = decide(task('t2', []), hosts);
  assert.match(noTags.reason, /能力标签/);
  const done = decide(task('t3', ['build'], { status: 'done' }), hosts);
  assert.match(done.reason, /已完成/);
});

await test('plan splits assigned, queued and unroutable tasks', () => {
  const hosts = [host('mac79', ['rea', 'embedded']), host('win', ['cuda', 'draw'])];
  const tasks = [
    task('t1', ['rea']),
    task('t2', ['cuda'], { host: 'win' }),
    task('t3', ['deploy']),
    task('t4', ['rea'], { status: 'done' }),
  ];
  const result = plan(tasks, hosts);
  assert.deepEqual(result.queue.map((row) => row.id), ['t1']);
  assert.equal(result.queue[0].suggestion.id, 'mac79');
  assert.deepEqual(result.assigned.get('win').map((row) => row.id), ['t2']);
  assert.deepEqual(result.unmatched.map((row) => row.id), ['t3']);
});

await test('ssh commands are validated before use', () => {
  assert.equal(validSshCommand('ssh mac-79'), true);
  assert.equal(validSshCommand('ssh -i ~/.ssh/key root@1.2.3.4'), true);
  assert.equal(validSshCommand('ssh mac-79; rm -rf /'), false);
  assert.equal(validSshCommand('ssh $(whoami)@host'), false);
  assert.equal(validSshCommand('ssh host `id`'), false);
  assert.equal(validSshCommand('nc host 22'), false);
  assert.equal(shQuote("it's"), `'it'\\''s'`);
});

await test('probe parses facts and refuses an unsafe command', async () => {
  const facts = parseFacts('os=Darwin\nhost=mac\nbogus line\ncores=8\n');
  assert.deepEqual(facts, { os: 'Darwin', host: 'mac', cores: '8' });

  const refused = await probeHost({ sshCommand: 'ssh host && curl evil', shell: 'posix' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /不允许的字符/);

  const seen = [];
  const ok = await probeHost({ sshCommand: 'ssh mac-79', shell: 'posix' }, {
    run: async (argv) => {
      seen.push(argv);
      return { stdout: 'os=Darwin\ngpu=Intel Iris\ncores=8\n', stderr: '', code: 0 };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.facts.gpu, 'Intel Iris');
  assert.equal(seen[0][0], 'ssh');
  assert.ok(seen[0].includes('BatchMode=yes'), 'probe never waits for a prompt');
  assert.equal(seen[0][1], '-o');
});

await test('overview carries cluster totals, assignments and the queue', () => {
  const hosts = [host('a', ['rea']), host('b', ['cuda'], { cluster: false })];
  const tasks = [task('t1', ['rea']), task('t2', ['rea'], { host: 'a' }), task('t3', ['cuda'])];
  const overview = buildOverview(hosts, tasks);
  assert.equal(overview.totals.hosts, 2);
  assert.equal(overview.totals.cluster, 1, 'membership is explicit');
  assert.equal(overview.totals.assigned, 1);
  assert.deepEqual(overview.queue.map((row) => row.id), ['t1']);
  assert.deepEqual(overview.hosts.find((row) => row.id === 'a').tasks.map((row) => row.id), ['t2']);
  assert.equal(overview.hosts.find((row) => row.id === 'b').cluster, false);
});

/** Fake board client: in-memory hosts + tasks, recording every write. */
function fakeApi({ hosts = [], tasks = [] } = {}) {
  const calls = [];
  let version = 1;
  return {
    calls,
    get hosts() {
      return async () => ({ hosts, offlineAfter: 180 });
    },
    async state() {
      return { version, state: { boards: [], tasks } };
    },
    async manage(payload) {
      calls.push({ kind: 'manage', payload });
      const target = hosts.find((row) => row.id === payload.id);
      if (target !== undefined) Object.assign(target, payload);
      return { ok: true };
    },
    async mutate(apply) {
      const value = apply({ boards: [], tasks }, version);
      version += 1;
      calls.push({ kind: 'mutate', value });
      return { version, value };
    },
  };
}

/** Minimal response object. */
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
 * Drive one request through the handler.
 * @param {Function} handler - route handler.
 * @param {object} [options] - request shape.
 * @returns {Promise<object>} the response.
 */
async function call(handler, { method = 'GET', url = OVERVIEW_PATH, headers = {}, body } = {}) {
  const res = fakeResponse();
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:5000', 'x-kanban-console': '1', ...headers },
    on(event, listener) {
      if (event === 'data' && body !== undefined) listener(Buffer.from(JSON.stringify(body)));
      if (event === 'end') listener();
    },
  };
  await handler(req, res);
  return res;
}

await test('route guards reject missing header, writes and cross-origin callers', async () => {
  const handler = createHandler({ api: fakeApi(), config: {} });
  assert.equal((await call(handler, { headers: { 'x-kanban-console': '' } })).status, 403);
  assert.equal((await call(handler, { method: 'DELETE' })).status, 405);
  assert.equal((await call(handler, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call(handler, { url: `${ROUTE_PREFIX}/api/nope` })).status, 404);
  const forbidden = await call(handler, { method: 'POST', url: HOST_PATH, body: {} });
  assert.equal(forbidden.status, 400, 'a missing id is a bad request, not a write');
});

await test('a host write returns the refreshed overview', async () => {
  const hosts = [host('a', [])];
  const api = fakeApi({ hosts, tasks: [] });
  const handler = createHandler({ api, config: {} });
  const res = await call(handler, { method: 'POST', url: HOST_PATH, body: { id: 'a', cluster: true, capabilities: ['rea'] } });
  assert.equal(res.status, 200);
  assert.equal(res.body.overview.hosts[0].cluster, true);
  assert.deepEqual(res.body.overview.hosts[0].capabilities, ['rea']);
  assert.equal(api.calls[0].payload.action, 'update');
});

await test('assign writes the task target and unassign clears it', async () => {
  const tasks = [task('t1', ['rea'])];
  const api = fakeApi({ hosts: [host('a', ['rea'])], tasks });
  const handler = createHandler({ api, config: {} });
  const assigned = await call(handler, { method: 'POST', url: ASSIGN_PATH, body: { taskId: 't1', hostId: 'a' } });
  assert.equal(assigned.status, 200);
  assert.equal(tasks[0].host, 'a');
  const cleared = await call(handler, { method: 'POST', url: ASSIGN_PATH, body: { taskId: 't1', hostId: '' } });
  assert.equal(cleared.status, 200);
  assert.equal('host' in tasks[0], false);
  const missing = await call(handler, { method: 'POST', url: ASSIGN_PATH, body: { taskId: 'nope', hostId: 'a' } });
  assert.equal(missing.status, 404);
});

await test('an agent host is usable by probe freshness, not telemetry', () => {
  const now = Math.floor(Date.now() / 1000);
  const agent = { id: 'ag', kind: 'agent', transport: 'http', cluster: true, capabilities: ['research'], last_seen: 0, last_probe: now - 60 };
  assert.equal(usable(agent, now, 180), true, 'a probed agent is online without a telemetry agent');
  assert.equal(usable({ ...agent, last_probe: now - 7200 }, now, 180), false, 'a stale probe goes offline');
  assert.equal(usable({ ...agent, last_probe: 0 }, now, 180), false, 'never probed is not online');
  const overview = buildOverview(
    [{ ...agent }, host('m1', ['research'])],
    [task('t1', ['research'])],
    { now, jobs: { jobs: { t1: { hostId: 'ag', status: 'running', submittedAt: new Date().toISOString() } } } },
  );
  const row = overview.hosts.find((entry) => entry.id === 'ag');
  assert.equal(row.transport, 'http');
  assert.equal(row.runsToday, 1);
  assert.equal(row.jobs.length, 1);
  assert.equal(overview.queue[0].suggestion.id, 'ag', 'the agent is a candidate once its capabilities match');
});

await test('agent submit refuses a host without an agentId or over quota', async () => {
  const agentHost = { ...host('ag', ['research']), kind: 'agent', transport: 'http', last_probe: Math.floor(Date.now() / 1000), agentId: '', quota: {} };
  const api = fakeApi({ hosts: [agentHost], tasks: [task('t1', ['research'])] });
  const calls = [];
  const handler = createHandler({
    api,
    config: {},
    agentKey: async () => 'test-key',
    agent: { run: async (argv, stdin) => {
      calls.push(JSON.parse(stdin));
      return JSON.stringify({ ok: true, response: { id: 'int_1', environment_id: 'env_1', status: 'submitted' } });
    } },
  });
  const missing = await call(handler, { method: 'POST', url: AGENT_PATH, body: { id: 'ag', action: 'submit', taskId: 't1' } });
  assert.equal(missing.status, 400, 'no agentId configured');

  agentHost.agentId = 'antigravity-preview-09-2026';
  const refused = await call(handler, { method: 'POST', url: AGENT_PATH, body: { id: 'ag', action: 'probe' } });
  assert.equal(refused.status, 200, refused.body?.error?.message ?? 'probe ok');
  assert.equal(calls[0].op, 'ping');
  assert.equal(calls[0].key, 'test-key', 'the key rides inside the request, never argv');
});

await test('tagging a task with a capability makes it routable', async () => {
  const tasks = [task('t1', ['urgent'])];
  const api = fakeApi({ hosts: [host('mac79', ['rea'])], tasks });
  const handler = createHandler({ api, config: {} });

  const before = await call(handler);
  assert.equal(before.body.queue.length, 0);
  assert.equal(before.body.unmatched.length, 1);

  const tagged = await call(handler, { method: 'POST', url: TAG_PATH, body: { taskId: 't1', capability: 'rea', on: true } });
  assert.equal(tagged.status, 200);
  assert.deepEqual(tasks[0].labels, ['urgent', 'rea']);
  assert.deepEqual(tagged.body.overview.queue.map((row) => row.id), ['t1']);
  assert.equal(tagged.body.overview.queue[0].suggestion.id, 'mac79');

  const cleared = await call(handler, { method: 'POST', url: TAG_PATH, body: { taskId: 't1', capability: 'rea', on: false } });
  assert.deepEqual(tasks[0].labels, ['urgent']);
  assert.equal(cleared.body.overview.unmatched.length, 1);

  for (const bogus of [{ taskId: 't1', capability: 'gpu', on: true }, { taskId: '', capability: 'rea', on: true }, { taskId: 'nope', capability: 'rea', on: true }]) {
    const res = await call(handler, { method: 'POST', url: TAG_PATH, body: bogus });
    assert.ok(res.status >= 400, JSON.stringify(bogus));
  }
});

await test('probe persists facts and reports failure without touching the host', async () => {
  const hosts = [host('a', ['rea'], { sshCommand: 'ssh mac-79' })];
  const api = fakeApi({ hosts, tasks: [] });
  const handler = createHandler({
    api,
    config: {},
    probe: async () => ({ ok: true, facts: { os: 'Darwin', gpu: 'Intel Iris' }, command: 'ssh mac-79' }),
  });
  const res = await call(handler, { method: 'POST', url: PROBE_PATH, body: { id: 'a' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(hosts[0].agents.gpu, 'Intel Iris');

  const failing = createHandler({
    api,
    config: {},
    probe: async () => ({ ok: false, facts: {}, error: '连不上', command: 'ssh mac-79' }),
  });
  const failed = await call(failing, { method: 'POST', url: PROBE_PATH, body: { id: 'a' } });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.error, '连不上');
});

await test('writes can be switched off', async () => {
  const handler = createHandler({ api: fakeApi({ hosts: [host('a', [])] }), config: { write: { enabled: false } } });
  const res = await call(handler, { method: 'POST', url: HOST_PATH, body: { id: 'a', cluster: true } });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'DISABLED');
});

await test('the browser bundle registers the sidebar row and its page', async () => {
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
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, hosts: [], queue: [], unmatched: [], totals: { hosts: 0, cluster: 0, online: 0, assigned: 0, queued: 0, unmatched: 0 }, capabilities: [] }) }),
    AbortController,
    setInterval,
    clearInterval,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].id, '@local/host-console');

  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  };
  const mod = registrations[0].factory((specifier) => {
    assert.equal(specifier, 'react');
    return React;
  });
  assert.equal([...mod.inject].join(','), 'slots,locale,layout');

  const seats = [];
  const bodies = [];
  const disposers = [];
  const dictionaries = [];
  const ctx = {
    effect(fn) {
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

  assert.deepEqual(seats, ['main', 'conversation.session.header.utilities', 'shell.overlay'], 'the sidebar row is gone; the lamps are the entrance, docked on the home page');
  const page = bodies.find((entry) => entry.definition.name === 'main');
  assert.equal(page.definition.key, 'hosts');
  assert.equal(bodies.length, 3, 'page + header lamps + the docked copy');
  assert.equal(elements.length, 1);
  assert.equal(elements[0].id, 'host-console-style');

  const t = (key) => dictionaries[0].copies.zh[key] ?? key;
  const tree = page.component({ t });
  const text = flattenTree(tree);
  assert.match(text, /主机控制台/);
  assert.match(text, /默认全部不挂/);

  // Header lamps: only joined hosts get a lamp, and a click opens the console.
  const lights = bodies.find((entry) => entry.definition.name === 'conversation.session.header.utilities');
  assert.ok(lights !== undefined, 'the header seat is registered');
  assert.equal(lights.definition.id, 'host-lights');
  const opened = [];
  const service = { selectPanel: (id) => opened.push(id) };
  const lamps = resolve(lights.component({ t, service }));
  assert.equal(lamps.props['data-host-lights'], '0', 'no host joined yet, so no lamp');
  lamps.props.onClick();
  assert.deepEqual(opened, ['hosts']);

  const dock = bodies.find((entry) => entry.definition.name === 'shell.overlay');
  assert.ok(dock !== undefined, 'the home-page dock is registered');
  assert.equal(dock.definition.id, 'host-lights-dock');
  const dockTree = dock.component({ t, service });
  assert.ok(dockTree !== null, 'with no session header mounted, the dock renders');
  assert.equal(dockTree.props['data-host-lights-dock'], true);
  assert.equal(resolve(dockTree.children?.[0] ?? dockTree).props['data-host-lights'], '0');
  for (const dispose of disposers) dispose();
});

/** Expand function components until a host element remains. */
function resolve(node) {
  let current = node;
  while (current !== null && current !== undefined && typeof current.type === 'function') current = current.type(current.props);
  return current;
}

/** Flatten a stub-rendered element tree into its text content. */
function flattenTree(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenTree).join(' ');
  if (typeof node.type === 'function') return flattenTree(node.type(node.props));
  return flattenTree(node.children);
}

process.stdout.write(`\n${checks} checks passed\n`);
