/**
 * End-to-end integration test.
 *
 * Boots the real Kanban server (Python standard library, temporary database),
 * mounts the plugin with a fake tool registry, and exercises every tool through
 * its model-facing entry point.
 *
 * Run: pnpm test
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const KANBAN_ROOT = process.env.KANBAN_ROOT ?? '/Users/cory/Documents/aitool/kanban/v0';
const { PORT, BASE_URL } = await pickPort();
const PASSWORD = 'Kanban-Test-Pass-123';
const PLUGIN_DIR = pathToFileURL(join(import.meta.dirname, '..', 'index.js')).href;

/**
 * Ask the OS for a free loopback port so parallel or leftover test servers cannot collide.
 * @returns {Promise<{PORT: number, BASE_URL: string}>} chosen port.
 */
async function pickPort() {
  if (process.env.KANBAN_TEST_PORT !== undefined) {
    const fixed = Number(process.env.KANBAN_TEST_PORT);
    return { PORT: fixed, BASE_URL: `http://127.0.0.1:${fixed}` };
  }
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return { PORT: port, BASE_URL: `http://127.0.0.1:${port}` };
}

const runDir = await mkdtemp(join(tmpdir(), 'kanban-plugin-test-'));
const workDir = join(runDir, 'work');
const dbPath = join(runDir, 'kanban.db');
await mkdir(workDir, { recursive: true });

const serverOutput = [];
const server = spawn(
  'python3',
  ['scripts/kanban_server.py', '--port', String(PORT), '--db', dbPath, '--no-browser'],
  {
    cwd: KANBAN_ROOT,
    env: { ...process.env, KANBAN_INITIAL_PASSWORD: PASSWORD },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
server.stdout.on('data', (chunk) => serverOutput.push(String(chunk)));
server.stderr.on('data', (chunk) => serverOutput.push(String(chunk)));
server.on('exit', (code) => {
  if (code !== 0 && code !== null) serverOutput.push(`server exited with code ${code}`);
});

let failures = 0;
const results = [];

function step(name) {
  process.stdout.write(`\n• ${name}\n`);
}

function ok(message) {
  process.stdout.write(`  ✓ ${message}\n`);
}

function record(name, result) {
  results.push({ name, result });
}

async function waitForServer() {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      await fetch(`${BASE_URL}/api/health`, { signal: AbortSignal.timeout(500) });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Kanban test server did not start:\n${serverOutput.join('')}`);
}

async function expectFailure(label, run, pattern) {
  try {
    await run();
  } catch (error) {
    if (pattern !== undefined) assert.match(String(error.message), pattern, `${label}: unexpected message`);
    ok(`${label} rejected as expected`);
    return error;
  }
  throw new Error(`${label} should have failed but succeeded`);
}

try {
  await waitForServer();
  ok(`test server listening on ${BASE_URL}`);

  const { apply } = await import(PLUGIN_DIR);
  const registry = new Map();
  const ctx = {
    tools: {
      register(definition) {
        registry.set(definition.name, definition);
      },
    },
    get() {
      return undefined;
    },
  };
  apply(ctx, {
    baseUrl: BASE_URL,
    username: 'admin',
    passwordRef: 'KANBAN_PASSWORD',
    password: PASSWORD,
    timeoutMs: 20_000,
    maxRetries: 3,
  });

  const expectedTools = [
    'kanban_status', 'kanban_projects', 'kanban_tasks', 'kanban_labels',
    'kanban_chains', 'kanban_nodes', 'kanban_subtasks', 'kanban_readme',
    'kanban_inbox', 'kanban_knowledge', 'kanban_export', 'kanban_accounts',
  ];
  for (const tool of expectedTools) assert.ok(registry.has(tool), `registered ${tool}`);
  ok(`${expectedTools.length} tools registered`);

  const exec = {
    signal: new AbortController().signal,
    agent: { session: { header: { cwd: workDir } } },
  };
  async function call(name, args = {}) {
    const tool = registry.get(name);
    assert.ok(tool, `unknown tool ${name}`);
    const result = await tool.execute(args, exec);
    record(name, result);
    assert.equal(typeof result.text, 'string');
    assert.ok(result.text.length > 0, `${name} returned empty text`);
    return result;
  }

  step('connection status');
  {
    const result = await call('kanban_status');
    assert.match(result.text, /看板已连接/);
    assert.equal(result.data.projects, 0);
    assert.equal(result.data.username, 'admin');
    ok('status reports an empty board');
  }

  step('projects');
  const projectA = (await call('kanban_projects', { action: 'create', name: '项目A' })).data.key;
  const projectB = (await call('kanban_projects', { action: 'create', name: '项目B' })).data.key;
  assert.notEqual(projectA, projectB);
  assert.match(projectA, /^p-/);
  ok(`created ${projectA} and ${projectB}`);
  {
    const listed = await call('kanban_projects', { action: 'list' });
    assert.equal(listed.data.total, 2);
    const renamed = await call('kanban_projects', { action: 'rename', project: projectA, name: '项目A改' });
    assert.equal(renamed.data.label, '项目A改');
    ok('list and rename work');
  }
  await expectFailure('create without name', () => call('kanban_projects', { action: 'create' }), /项目名称不能为空/);

  step('tasks');
  const task = (await call('kanban_tasks', {
    action: 'create',
    board: projectA,
    title: '任务一',
    desc: '描述',
    labels: ['研发', '重要'],
    priority: '高',
    due: '2026-11-01',
    assignee: '张三',
  })).data;
  assert.match(task.id, /^t-/);
  ok(`created task ${task.id}`);
  {
    const fetched = await call('kanban_tasks', { action: 'get', id: task.id });
    assert.equal(fetched.data.task.title, '任务一');
    assert.deepEqual(fetched.data.task.labels, ['研发', '重要']);
    assert.equal(fetched.data.task.type, '研发');
    assert.equal(fetched.data.task.no, 0);
    ok('get returns labels, type, and server-assigned number');
  }
  {
    const listed = await call('kanban_tasks', { action: 'list', board: projectA });
    assert.equal(listed.data.total, 1);
    const byKeyword = await call('kanban_tasks', { action: 'list', keyword: '任务' });
    assert.equal(byKeyword.data.total, 1);
    const byLabel = await call('kanban_tasks', { action: 'list', label: '重要' });
    assert.equal(byLabel.data.total, 1);
    const byStatus = await call('kanban_tasks', { action: 'list', status: 'done' });
    assert.equal(byStatus.data.total, 0);
    ok('filters by project, keyword, label, and status');
  }
  {
    const updated = await call('kanban_tasks', { action: 'update', id: task.id, status: 'doing' });
    assert.equal(updated.data.changes.status, 'doing');
    const labels = await call('kanban_tasks', { action: 'update', id: task.id, addLabels: ['紧急'] });
    assert.deepEqual(labels.data.changes.labels, ['研发', '重要', '紧急']);
    ok('update moves status and appends labels');
  }
  await expectFailure('invalid due date', () => call('kanban_tasks', { action: 'create', board: projectA, title: 'x', due: '2026-02-30' }), /不是有效日期/);
  await expectFailure('unknown project', () => call('kanban_tasks', { action: 'create', board: 'p-missing', title: 'x' }), /项目不存在/);
  await expectFailure('missing title', () => call('kanban_tasks', { action: 'create', board: projectA }), /任务标题不能为空/);

  step('labels');
  {
    const listed = await call('kanban_labels', { action: 'list', project: projectA });
    assert.deepEqual(listed.data.projects[0].labels.map((item) => item.name), ['研发', '重要', '紧急']);
    const renamed = await call('kanban_labels', { action: 'rename', project: projectA, name: '研发', newName: '开发' });
    assert.equal(renamed.data.tasks, 1);
    const fetched = await call('kanban_tasks', { action: 'get', id: task.id });
    assert.deepEqual(fetched.data.task.labels, ['开发', '重要', '紧急']);
    assert.equal(fetched.data.task.type, '开发');
    await expectFailure('delete without confirm', () => call('kanban_labels', { action: 'delete', project: projectA, name: '紧急' }), /confirm=true/);
    const deleted = await call('kanban_labels', { action: 'delete', project: projectA, name: '紧急', confirm: true });
    assert.equal(deleted.data.tasks, 1);
    const after = await call('kanban_tasks', { action: 'get', id: task.id });
    assert.deepEqual(after.data.task.labels, ['开发', '重要']);
    ok('rename and delete keep task labels and type in sync');
  }

  step('breakdown');
  const branchId = (await call('kanban_chains', { action: 'create', taskId: task.id, title: '验证方向' })).data.branchId;
  const nodeId = (await call('kanban_nodes', { action: 'create', taskId: task.id, branchId, title: '第一节点' })).data.nodeId;
  const subtaskId = (await call('kanban_subtasks', {
    action: 'create', taskId: task.id, branchId, nodeId,
    title: '子任务', due: '2026-12-01', content: '详细内容', owner: '李四', expected: '预期结果',
  })).data.subtaskId;
  {
    const updated = await call('kanban_subtasks', { action: 'update', taskId: task.id, branchId, nodeId, subtaskId, status: 'done' });
    assert.equal(updated.data.subtaskId, subtaskId);
    const tree = await call('kanban_chains', { action: 'get', taskId: task.id });
    assert.match(tree.text, /验证方向/);
    assert.match(tree.text, /子任务/);
    assert.equal(tree.data.chain.branches[0].nodes[0].tasks[0].status, 'done');
    ok('branch → node → subtask tree is created and readable');
  }

  step('project README');
  {
    await call('kanban_readme', { action: 'set', project: projectA, content: '# 项目说明\n正文' });
    const fetched = await call('kanban_readme', { action: 'get', project: projectA });
    assert.equal(fetched.data.content, '# 项目说明\n正文');
    assert.equal(fetched.data.version, 1);
    ok('README round-trips and keeps its own version');
  }

  step('project knowledge base');
  {
    await call('kanban_knowledge', { action: 'add_note', project: projectA, title: '备注', content: '知识正文' });
    await call('kanban_knowledge', { action: 'add_link', project: projectA, title: '链接', url: 'https://example.com/doc' });
    await writeFile(join(workDir, 'knowledge.txt'), 'knowledge attachment');
    await call('kanban_knowledge', { action: 'upload', project: projectA, filePath: 'knowledge.txt' });
    const listed = await call('kanban_knowledge', { action: 'list', project: projectA });
    assert.equal(listed.data.items.length, 3);
    assert.ok(listed.data.items.some((item) => item.kind === 'note'));
    assert.ok(listed.data.items.some((item) => item.kind === 'link'));
    assert.ok(listed.data.items.some((item) => item.kind === 'file' && item.filename === 'knowledge.txt'));

    const noteId = listed.data.items.find((item) => item.kind === 'note').id;
    await call('kanban_knowledge', { action: 'archive', id: noteId });
    const archived = await call('kanban_knowledge', { action: 'list', project: projectA, archived: true });
    assert.ok(archived.data.items.some((item) => item.id === noteId));
    await call('kanban_knowledge', { action: 'restore', id: noteId });

    const exported = await call('kanban_knowledge', { action: 'export', project: projectA });
    const zip = await readFile(exported.data.path);
    assert.equal(zip.subarray(0, 2).toString(), 'PK');
    ok('note/link/upload/list/archive/restore/export all work');
  }

  step('personal Inbox');
  const delivered = (await call('kanban_inbox', { action: 'add', text: '投递内容 199', title: '投递标题' })).data;
  assert.ok(delivered.id);
  {
    const duplicate = await call('kanban_inbox', { action: 'add', text: '投递内容 199', title: '投递标题', requestId: delivered.requestId });
    assert.equal(duplicate.data.duplicate, true);
    const listed = await call('kanban_inbox', { action: 'list' });
    assert.ok(listed.data.items.some((item) => item.id === delivered.id));
    const found = await call('kanban_inbox', { action: 'search', q: '199' });
    assert.ok(found.data.total >= 1);
    ok('delivery is idempotent per requestId and searchable');
  }
  {
    await writeFile(join(workDir, 'inbox-file.txt'), 'inbox attachment body');
    const uploaded = await call('kanban_inbox', { action: 'upload', filePath: 'inbox-file.txt', requestId: 'test-upload-001' });
    assert.ok(uploaded.data.id);
    const downloaded = await call('kanban_inbox', { action: 'download', id: uploaded.data.id, destPath: 'downloaded.txt' });
    assert.equal(await readFile(downloaded.data.path, 'utf8'), 'inbox attachment body');
    await call('kanban_inbox', { action: 'archive', id: delivered.id, project: projectB });
    const archived = await call('kanban_inbox', { action: 'list', archived: true });
    assert.ok(archived.data.items.some((item) => item.id === delivered.id));
    await call('kanban_inbox', { action: 'unarchive', id: delivered.id });
    const status = await call('kanban_inbox', { action: 'status' });
    assert.ok(status.data.revision);
    await expectFailure('delete without confirm', () => call('kanban_inbox', { action: 'delete', id: delivered.id }), /confirm=true/);
    await call('kanban_inbox', { action: 'delete', id: delivered.id, confirm: true });
    ok('upload, download, archive, unarchive, status, and delete work');
  }

  step('export');
  {
    const exported = await call('kanban_export');
    const document = JSON.parse(await readFile(exported.data.path, 'utf8'));
    assert.equal(document.boards.length, 2);
    assert.equal(document.tasks.length, 1);
    ok('JSON export is written to the workspace');
  }

  step('accounts');
  {
    const listed = await call('kanban_accounts', { action: 'list' });
    assert.equal(listed.data.users.length, 1);
    assert.equal(listed.data.users[0].username, 'admin');
    await expectFailure('account create is not exposed', () => call('kanban_accounts', { action: 'create', username: 'x' }));
    ok('admin listing works and password actions stay out of the tool surface');
  }

  step('version conflict');
  {
    const { KanbanClient } = await import('../lib/http.js');
    const raw = new KanbanClient({ baseUrl: BASE_URL, username: 'admin', password: async () => PASSWORD, timeoutMs: 20_000 });
    const first = await raw.getState();
    const stale = await raw.getState();
    await raw.putState(first.version, { ...first.state });
    const conflict = await expectFailure(
      'stale snapshot write',
      () => raw.putState(stale.version, { ...stale.state }),
      /版本冲突/,
    );
    assert.equal(conflict.code, 'CONFLICT');
    ok('409 is surfaced as CONFLICT instead of overwriting');
  }

  step('deletions release safely');
  {
    const secondTask = (await call('kanban_tasks', { action: 'create', board: projectA, title: '任务二' })).data;
    await expectFailure('task delete without confirm', () => call('kanban_tasks', { action: 'delete', id: task.id }), /confirm=true/);
    await call('kanban_tasks', { action: 'delete', id: task.id, confirm: true });
    const chains = await call('kanban_chains', { action: 'list', taskId: task.id });
    assert.equal(chains.data.chains.length, 0);
    ok('task delete also removes its breakdown');

    await call('kanban_projects', { action: 'delete', project: projectA, confirm: true });
    const fetched = await call('kanban_tasks', { action: 'get', id: secondTask.id });
    assert.equal(fetched.data.task.board, '');
    assert.deepEqual(fetched.data.task.labels, []);
    ok('project delete keeps tasks and moves them to unclassified');
  }

  step('credential resolution');
  {
    let requested = null;
    const registry2 = new Map();
    const ctx2 = {
      tools: { register(definition) { registry2.set(definition.name, definition); } },
      get(name) {
        if (name !== 'credentials') return undefined;
        return {
          async resolve(ref) {
            requested = ref;
            return { value: PASSWORD };
          },
        };
      },
    };
    apply(ctx2, {
      baseUrl: BASE_URL,
      username: 'admin',
      passwordRef: 'KANBAN_PASSWORD',
      password: '',
      timeoutMs: 20_000,
      maxRetries: 3,
    });
    const result = await registry2.get('kanban_status').execute({}, exec);
    assert.equal(requested, 'KANBAN_PASSWORD');
    assert.match(result.text, /看板已连接/);
    ok('password resolves from the credential store through passwordRef');

    const registry3 = new Map();
    const ctx3 = {
      tools: { register(definition) { registry3.set(definition.name, definition); } },
      get(name) {
        if (name !== 'credentials') return undefined;
        return { async resolve() { return undefined; } };
      },
    };
    apply(ctx3, {
      baseUrl: BASE_URL,
      username: 'admin',
      passwordRef: 'KANBAN_PASSWORD',
      password: '',
      timeoutMs: 20_000,
      maxRetries: 3,
    });
    await expectFailure(
      'missing credential',
      () => registry3.get('kanban_status').execute({}, exec),
      /没有找到看板密码/,
    );
    ok('a missing credential produces an actionable error');
  }

  step('secrets never leak');
  {
    const everything = JSON.stringify(results);
    assert.ok(!everything.includes(PASSWORD), 'password must not appear in tool results');
    assert.ok(!everything.toLowerCase().includes('kanban_session'), 'session cookie must not appear in tool results');
    const status = registry.get('kanban_status');
    assert.ok(!JSON.stringify(status.parameters).includes('password'), 'tool schema has no password parameter');
    ok('no password or cookie in results or schemas');
  }

  process.stdout.write(`\nAll checks passed against ${BASE_URL}.\n`);
} catch (error) {
  failures = 1;
  process.stderr.write(`\nFAILED: ${error?.message ?? error}\n`);
  if (error?.stack) process.stderr.write(`${error.stack}\n`);
  if (serverOutput.length > 0) process.stderr.write(`\nServer output:\n${serverOutput.join('')}\n`);
} finally {
  server.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (failures === 0) {
    const { rm } = await import('node:fs/promises');
    await rm(runDir, { recursive: true, force: true });
  } else {
    process.stderr.write(`\nTest data kept at ${runDir}\n`);
  }
}

process.exit(failures);
