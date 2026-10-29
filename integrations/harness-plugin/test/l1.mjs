/**
 * L1 unit checks: development log formatting, project resolution, link storage
 * and workspace sync against a fake registry. No Harness runtime required.
 *
 *   node test/l1.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendLogEntry, logMarker, LOG_HEADING } from '../lib/devlog.js';
import { boardForCwd, readLinks, removeLink, renderBriefing, resolveProject, setLink } from '../lib/project-link.js';
import { boardPaths, formatSyncResult, provisionPath, readSyncState, slugFor, WorkspaceSync, writeSyncState } from '../lib/sync.js';

let failed = 0;
/**
 * Run one labelled check.
 * @param {string} name - check name.
 * @param {() => (void|Promise<void>)} body - assertions.
 */
async function check(name, body) {
  try {
    await body();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${error?.message ?? error}`);
  }
}

const root = await mkdtemp(join(tmpdir(), 'kanban-l1-'));

console.log('• development log');
await check('creates the section when missing', () => {
  const { content } = appendLogEntry('# 项目\n\n简介\n', '- 10-28 10:00 · 第一条');
  assert.match(content, /## 开发日志\n\n- 10-28 10:00 · 第一条\n$/);
  assert.match(content, /简介\n\n## 开发日志/);
});
await check('appends inside an existing section', () => {
  const base = `# 项目\n\n${LOG_HEADING}\n\n- 旧条目\n`;
  const { content } = appendLogEntry(base, '- 新条目');
  assert.equal(content, `# 项目\n\n${LOG_HEADING}\n\n- 旧条目\n- 新条目\n`);
});
await check('keeps following sections intact', () => {
  const base = `# 项目\n\n${LOG_HEADING}\n\n- 旧条目\n\n## 其他\n\n正文\n`;
  const { content } = appendLogEntry(base, '- 新条目');
  assert.match(content, /- 旧条目\n- 新条目\n\n## 其他\n\n正文\n$/);
});
await check('trims to the newest entries', () => {
  let content = `${LOG_HEADING}\n\n- a\n- b\n- c\n`;
  const result = appendLogEntry(content, '- d', { maxLines: 3 });
  assert.equal(result.dropped, 1);
  assert.equal(result.content, `${LOG_HEADING}\n\n- b\n- c\n- d\n`);
});
await check('markers are unique per turn', () => {
  assert.notEqual(logMarker('s1', 1), logMarker('s1', 2));
  assert.match(logMarker('s1', 3), /^<!-- dsh:s1:turn:3 -->$/);
});

console.log('• project resolution');
const boards = [
  { key: 'b-1', label: '智能云存', localPath: '/work/cloud', no: 0 },
  { key: 'b-2', label: 'aiseller', localPath: '/work/aiseller', no: 1 },
];
await check('exact cwd match wins', () => {
  assert.equal(boardForCwd(boards, '/work/cloud')?.key, 'b-1');
  assert.equal(boardForCwd(boards, '/work/cloud/sub'), null);
});
await check('link beats cwd', () => {
  const project = resolveProject({ sessionId: 's1', cwd: '/work/cloud', boards, links: { s1: { key: 'b-2', label: 'aiseller' } } });
  assert.deepEqual(project, { key: 'b-2', label: 'aiseller', via: 'link' });
});
await check('falls back to cwd, then null', () => {
  assert.equal(resolveProject({ sessionId: 's9', cwd: '/work/cloud', boards, links: {} })?.key, 'b-1');
  assert.equal(resolveProject({ sessionId: 's9', cwd: '/elsewhere', boards, links: {} }), null);
});
await check('briefing carries counts, doing titles and readme head', () => {
  const text = renderBriefing({
    project: { key: 'b-1', label: '智能云存' },
    tasks: [
      { title: '修登录', status: 'doing', due: '2026-11-01' },
      { title: '写文档', status: 'todo' },
      { title: '上线', status: 'done' },
    ],
    readme: '# 项目\n\n基础版完成\n',
  });
  assert.match(text, /智能云存（b-1）/);
  assert.match(text, /待办 1 \/ 进行中 1 \/ 已完成 1/);
  assert.match(text, /修登录（截止 2026-11-01）/);
  assert.match(text, /项目 README：基础版完成/);
});

console.log('• link storage');
await check('round-trips and removes links', async () => {
  const path = join(root, 'links.json');
  await setLink('s1', { key: 'b-1', label: '智能云存' }, path);
  const links = await readLinks(path);
  assert.equal(links.s1.label, '智能云存');
  assert.equal(await removeLink('s1', path), true);
  assert.equal(await removeLink('s1', path), false);
  assert.deepEqual(await readLinks(path), {});
});

console.log('• workspace sync');
await check('a board without a path gets a stable directory name', async () => {
  assert.equal(slugFor('aiseller', 'board-x'), 'aiseller');
  assert.equal(slugFor('New Project!', 'board-x'), 'new-project');
  assert.equal(slugFor('二手寄买', 'board-mvsq7gvm-hwt1gs'), 'project-hwt1gs');
  assert.equal(slugFor('', 'board-mvsq7gvm-hwt1gs'), 'project-hwt1gs');
  const base = join(root, 'projects');
  assert.equal(provisionPath({ key: 'k', label: '二手寄买' }, { root: base }), join(base, 'project-k'));
  const taken = new Set([join(base, 'aiseller'), join(base, 'aiseller-2')]);
  assert.equal(provisionPath({ key: 'k', label: 'aiseller' }, { root: base, taken }), join(base, 'aiseller-3'));
});

/**
 * Minimal registry double.
 * @param {object[]} seed - initial workspaces.
 * @returns {object} registry-shaped object.
 */
function fakeRegistry(seed = []) {
  const rows = seed.map((row) => ({ ...row }));
  const api = {
    rows,
    list: () => rows.slice(),
    async create(path, title) {
      if (rows.some((row) => row.path === path)) throw new Error(`duplicate ${path}`);
      rows.unshift({ id: `w-${rows.length + 1}`, path, title, setTitle: makeSetter(rows, path) });
    },
    async delete(id) {
      const index = rows.findIndex((row) => row.id === id);
      if (index >= 0) rows.splice(index, 1);
      return index >= 0;
    },
    async insertBefore(id, beforeId) {
      const from = rows.findIndex((row) => row.id === id);
      if (from < 0) return;
      const [row] = rows.splice(from, 1);
      const to = beforeId === undefined ? rows.length : rows.findIndex((item) => item.id === beforeId);
      rows.splice(to < 0 ? rows.length : to, 0, row);
    },
  };
  for (const row of rows) row.setTitle = makeSetter(rows, row.path);
  return api;
}
/**
 * Build a setTitle bound to one row.
 * @param {object[]} rows - registry rows.
 * @param {string} path - workspace path.
 * @returns {(title: string) => Promise<void>} setter.
 */
function makeSetter(rows, path) {
  return async (title) => {
    const row = rows.find((item) => item.path === path);
    if (row) row.title = title;
  };
}

const dirs = {};
for (const name of ['cloud', 'aiseller', 'manual']) dirs[name] = join(root, name);
await Promise.all(Object.values(dirs).map((path) => import('node:fs/promises').then((fs) => fs.mkdir(path, { recursive: true }))));

const liveBoards = [
  { key: 'b-1', label: '智能云存', localPath: dirs.cloud, no: 0 },
  { key: 'b-2', label: 'aiseller', localPath: dirs.aiseller, no: 1 },
  { key: 'b-3', label: '缺目录', localPath: join(root, 'gone'), no: 2 },
];
const fakeClient = { getState: async () => ({ version: 1, state: { boards: liveBoards, tasks: [] } }) };
const statePath = join(root, 'sync.json');

await check('creates missing board workspaces and skips missing directories', async () => {
  const registry = fakeRegistry([{ id: 'w-manual', path: dirs.manual, title: '手工建的' }]);
  const sync = new WorkspaceSync({ client: fakeClient, registry, config: {}, statePath });
  const result = await sync.syncOnce();
  assert.deepEqual(result.created, ['智能云存', 'aiseller']);
  assert.equal(result.skipped.length, 1);
  assert.ok(registry.rows.some((row) => row.path === dirs.manual), 'manual workspace must survive');
  const stored = await readSyncState(statePath);
  assert.deepEqual(Object.keys(stored.managed).sort(), [dirs.aiseller, dirs.cloud].sort());
});
await check('renames drifted titles', async () => {
  const registry = fakeRegistry([
    { id: 'w-1', path: dirs.cloud, title: '旧名字' },
    { id: 'w-2', path: dirs.aiseller, title: 'aiseller' },
  ]);
  const sync = new WorkspaceSync({ client: fakeClient, registry, config: {}, statePath });
  const result = await sync.syncOnce();
  assert.equal(result.renamed.length, 1);
  assert.equal(registry.rows.find((row) => row.path === dirs.cloud).title, '智能云存');
});
await check('deletes workspaces whose board disappeared', async () => {
  const registry = fakeRegistry([
    { id: 'w-1', path: dirs.cloud, title: '智能云存' },
    { id: 'w-2', path: dirs.aiseller, title: 'aiseller' },
    { id: 'w-3', path: dirs.manual, title: '手工建的' },
  ]);
  await writeSyncState({ managed: { [dirs.manual]: { key: 'b-old', label: '旧项目', no: 9 } } }, statePath);
  const sync = new WorkspaceSync({ client: fakeClient, registry, config: {}, statePath });
  const result = await sync.syncOnce();
  assert.deepEqual(result.deleted, ['旧项目']);
  assert.ok(!registry.rows.some((row) => row.path === dirs.manual), 'board-owned workspace removed');
});
await check('keeps board workspaces when deleteWithBoard is false', async () => {
  const registry = fakeRegistry([{ id: 'w-3', path: dirs.manual, title: '旧项目' }]);
  await writeSyncState({ managed: { [dirs.manual]: { key: 'b-old', label: '旧项目', no: 9 } } }, statePath);
  const sync = new WorkspaceSync({ client: fakeClient, registry, config: { deleteWithBoard: false }, statePath });
  const result = await sync.syncOnce();
  assert.deepEqual(result.deleted, []);
  assert.ok(registry.rows.some((row) => row.path === dirs.manual));
});
await check('self-heals a board workspace deleted in Harness', async () => {
  const registry = fakeRegistry([{ id: 'w-1', path: dirs.cloud, title: '智能云存' }]);
  await writeSyncState({ managed: { [dirs.cloud]: { key: 'b-1', label: '智能云存', no: 0 }, [dirs.aiseller]: { key: 'b-2', label: 'aiseller', no: 1 } } }, statePath);
  const sync = new WorkspaceSync({ client: fakeClient, registry, config: {}, statePath });
  const result = await sync.syncOnce();
  assert.deepEqual(result.healed, ['aiseller']);
  assert.ok(registry.rows.some((row) => row.path === dirs.aiseller));
});
await check('orders board workspaces first, in board order', async () => {
  const registry = fakeRegistry([
    { id: 'w-3', path: dirs.manual, title: '手工建的' },
    { id: 'w-1', path: dirs.aiseller, title: 'aiseller' },
    { id: 'w-2', path: dirs.cloud, title: '智能云存' },
  ]);
  const sync = new WorkspaceSync({ client: fakeClient, registry, config: {}, statePath });
  await sync.syncOnce();
  assert.deepEqual(registry.rows.map((row) => row.path), [dirs.cloud, dirs.aiseller, dirs.manual]);
});
await check('reports a compact summary', () => {
  assert.match(formatSyncResult({ created: ['A'], healed: [], renamed: [], deleted: [], skipped: [], total: 1 }), /新建 A/);
  assert.match(formatSyncResult({ created: [], healed: ['B'], renamed: [], deleted: [], skipped: [], total: 1 }), /重建/);
  assert.match(formatSyncResult({ created: [], healed: [], renamed: [], deleted: [], skipped: [], total: 3 }), /无变化/);
});
await check('boardPaths sorts by number and drops empty paths', () => {
  const rows = boardPaths([
    { key: 'b', label: 'B', localPath: '/b', no: 1 },
    { key: 'a', label: 'A', localPath: '  ', no: 0 },
    { key: 'c', label: 'C', localPath: '/c', no: 2 },
  ]);
  assert.deepEqual(rows.map((row) => row.key), ['b', 'c']);
});

await rm(root, { recursive: true, force: true });

if (failed > 0) {
  console.log(`\n${failed} check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log('\nAll L1 checks passed.');
}
