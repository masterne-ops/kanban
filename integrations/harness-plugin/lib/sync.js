/**
 * Kanban → Harness workspace synchronisation.
 *
 * Ownership rule: a workspace belongs to the Kanban side when its path equals a
 * board's `localPath`. Only those are created, renamed, reordered or deleted by
 * this module; workspaces created by hand in Harness are never touched.
 *
 * Harness has no read-only flag on workspace records, so "cannot be deleted" is
 * enforced by self-healing: a missing board workspace is recreated on the next
 * sync and reported as `healed`.
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

import { mutateState } from './state.js';

/** Durable sync bookkeeping: which paths the board owns right now. */
export const DEFAULT_STATE_PATH = join(homedir(), '.dsh', 'kanban-workspace-sync.json');

/**
 * Read the sync bookkeeping file.
 * @param {string} path - bookkeeping path.
 * @returns {Promise<{managed: Record<string, object>}>} stored state.
 */
export async function readSyncState(path = DEFAULT_STATE_PATH) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.managed && typeof parsed.managed === 'object') return parsed;
    return { managed: {} };
  } catch {
    return { managed: {} };
  }
}

/**
 * Write the sync bookkeeping file atomically.
 * @param {object} state - state to persist.
 * @param {string} path - bookkeeping path.
 */
export async function writeSyncState(state, path = DEFAULT_STATE_PATH) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

/**
 * Board paths in display order.
 * @param {object[]} boards - Kanban boards from the state snapshot.
 * @param {object} [options] - row options.
 * @param {boolean} [options.includeMissing] - keep boards whose `localPath` is empty.
 * @returns {{key: string, label: string, path: string, no: number}[]} usable rows.
 */
export function boardPaths(boards, { includeMissing = false } = {}) {
  return (Array.isArray(boards) ? boards : [])
    .filter((board) => includeMissing || (typeof board?.localPath === 'string' && board.localPath.trim() !== ''))
    .map((board) => ({
      key: String(board.key ?? ''),
      label: String(board.label ?? board.key ?? ''),
      path: typeof board.localPath === 'string' ? board.localPath.trim() : '',
      no: Number.isInteger(board.no) ? board.no : 0,
    }))
    .sort((left, right) => left.no - right.no);
}

/**
 * Directory name for a board that has no path yet.
 *
 * Labels are Chinese most of the time, and a transliteration library is not worth
 * the dependency, so a label that yields no ASCII slug falls back to the board key
 * tail — short, stable, and the workspace title stays the label anyway.
 *
 * @param {string} label - board label.
 * @param {string} key - board key.
 * @returns {string} one path segment.
 */
export function slugFor(label, key) {
  const base = String(label ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (base.length >= 2) return base;
  const tail = String(key ?? '').replace(/^board-/u, '').slice(-6).replace(/[^a-z0-9]/giu, '');
  return `project-${tail === '' ? 'new' : tail}`;
}

/**
 * Directory a board should live in when it has no `localPath`.
 * @param {object} board - `{key,label,no}`.
 * @param {object} options - `{root, taken}`.
 * @returns {string} absolute directory path.
 */
export function provisionPath(board, { root, taken = new Set() } = {}) {
  const base = join(root, slugFor(board.label, board.key));
  if (!taken.has(base)) return base;
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/**
 * Workspace sync driver bound to one Harness registry and one Kanban client.
 */
export class WorkspaceSync {
  #running = null;

  /**
   * @param {object} options - driver options.
   * @param {object} options.client - Kanban client.
   * @param {object} options.registry - `ctx.workspaceRegistry` service.
   * @param {object} [options.config] - `workspaceSync` config block.
   * @param {string} [options.statePath] - bookkeeping path override (tests).
   * @param {(message: string) => void} [options.log] - diagnostics sink.
   */
  constructor({ client, registry, config = {}, statePath = DEFAULT_STATE_PATH, log = () => {} }) {
    this.client = client;
    this.registry = registry;
    this.config = config;
    this.statePath = statePath;
    this.log = log;
    this.lastResult = null;
    this.provisionRoot = String(config.provisionRoot ?? '').replace(/^~(?=\/|$)/u, homedir()) || join(homedir(), 'Documents', 'dsh');
  }

  /**
   * Run one sync, coalescing concurrent callers.
   * @param {object} [options] - call options.
   * @returns {Promise<object>} summary of the changes applied.
   */
  syncOnce(options = {}) {
    if (this.#running !== null) return this.#running;
    this.#running = this.#sync(options).finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #sync(options) {
    const snapshot = await this.client.getState(options);
    // Boards without a path are kept in the row list so they can be provisioned
    // instead of silently disappearing from the sidebar.
    const boards = boardPaths(snapshot?.state?.boards, { includeMissing: true });
    const previous = await readSyncState(this.statePath);
    const entities = this.registry.list();
    const byPath = new Map(entities.map((entity) => [entity.path, entity]));

    const created = [];
    const healed = [];
    const renamed = [];
    const skipped = [];
    const deleted = [];
    const provisioned = [];
    const managed = {};
    const taken = new Set(entities.map((entity) => entity.path));
    const autoProvision = this.config.autoProvision !== false;
    /** @type {Record<string, {path: string, label: string}>} boards that got a path */
    const writeBack = {};

    for (const board of boards) {
      if (board.path === '') {
        if (!autoProvision) {
          skipped.push(`${board.label}（未设置项目目录，自动建目录已关闭）`);
          continue;
        }
        // A board created in the web UI has no path yet; give it a directory and
        // write the path back so the board shows where its work lives.
        const target = provisionPath(board, { root: this.provisionRoot, taken });
        try {
          await mkdir(target, { recursive: true });
        } catch (error) {
          skipped.push(`${board.label}（无法创建目录 ${target}：${error?.message ?? error}）`);
          continue;
        }
        taken.add(target);
        board.path = target;
        writeBack[board.key] = { path: target, label: board.label };
        provisioned.push(`${board.label} → ${target}`);
      }
      let isDirectory = true;
      try {
        isDirectory = (await stat(board.path)).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) {
        skipped.push(`${board.label}（目录不存在：${board.path}）`);
        continue;
      }
      managed[board.path] = { key: board.key, label: board.label, no: board.no };
      const existing = byPath.get(board.path);
      if (existing === undefined) {
        await this.registry.create(board.path, board.label);
        (previous.managed?.[board.path] === undefined ? created : healed).push(board.label);
        continue;
      }
      if (existing.title !== board.label) {
        await existing.setTitle(board.label);
        renamed.push(`${existing.title} → ${board.label}`);
      }
    }

    if (this.config.deleteWithBoard !== false) {
      for (const [path, entry] of Object.entries(previous.managed ?? {})) {
        if (managed[path] !== undefined) continue;
        const entity = byPath.get(path);
        if (entity === undefined) continue;
        await this.registry.delete(entity.id);
        deleted.push(entry?.label ?? path);
      }
    }

    if (this.config.followOrder !== false) await this.#reorder(Object.keys(managed));

    await writeSyncState({ managed, syncedAt: new Date().toISOString() }, this.statePath);

    // The board is the source of truth, so a provisioned directory is only real
    // once the board itself carries the path (the web UI shows it from there).
    if (Object.keys(writeBack).length > 0) {
      if (typeof this.client.putState === 'function') {
        try {
          await mutateState(this.client, options, (state) => {
            for (const entry of state.boards ?? []) {
              const next = writeBack[entry.key];
              if (next !== undefined) entry.localPath = next.path;
            }
          });
        } catch (error) {
          this.log(`写入项目目录失败：${error?.message ?? error}`);
        }
      } else {
        this.log('客户端不支持写状态，项目目录未回写');
      }
    }

    const result = { created, healed, renamed, deleted, provisioned, skipped, total: boards.length };
    this.lastResult = result;
    return result;
  }

  /**
   * Put board workspaces first, in board order, keeping the rest behind them.
   * @param {string[]} paths - board paths in display order.
   */
  async #reorder(paths) {
    const entities = this.registry.list();
    const idByPath = new Map(entities.map((entity) => [entity.path, entity.id]));
    const wanted = paths.map((path) => idByPath.get(path)).filter((id) => id !== undefined);
    if (wanted.length === 0) return;

    const boardSet = new Set(wanted);
    const extras = entities.filter((entity) => !boardSet.has(entity.id)).map((entity) => entity.id);
    const target = [...wanted, ...extras];
    const current = entities.map((entity) => entity.id);
    if (target.every((id, index) => id === current[index])) return;

    for (let index = target.length - 1; index >= 0; index -= 1) {
      const anchor = target[index + 1];
      await this.registry.insertBefore(target[index], anchor);
    }
  }
}

/**
 * Render a sync summary for a tool result.
 * @param {object} result - summary from {@link WorkspaceSync#syncOnce}.
 * @returns {string} compact human-readable text.
 */
export function formatSyncResult(result) {
  const parts = [];
  if ((result.provisioned ?? []).length > 0) parts.push(`建目录 ${result.provisioned.join('、')}`);
  if (result.created.length > 0) parts.push(`新建 ${result.created.join('、')}`);
  if (result.healed.length > 0) parts.push(`重建（看板管理，删除会被恢复）${result.healed.join('、')}`);
  if (result.renamed.length > 0) parts.push(`改名 ${result.renamed.join('、')}`);
  if (result.deleted.length > 0) parts.push(`删除 ${result.deleted.join('、')}`);
  if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.join('、')}`);
  if (parts.length === 0) return `工作区已与看板一致（${result.total} 个项目），无变化。`;
  return `工作区同步完成：${parts.join('；')}。`;
}
