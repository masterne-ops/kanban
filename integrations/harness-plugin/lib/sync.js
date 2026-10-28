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
 * @returns {{key: string, label: string, path: string, no: number}[]} usable rows.
 */
export function boardPaths(boards) {
  return (Array.isArray(boards) ? boards : [])
    .filter((board) => typeof board?.localPath === 'string' && board.localPath.trim() !== '')
    .map((board) => ({
      key: String(board.key ?? ''),
      label: String(board.label ?? board.key ?? ''),
      path: board.localPath.trim(),
      no: Number.isInteger(board.no) ? board.no : 0,
    }))
    .sort((left, right) => left.no - right.no);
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
    const boards = boardPaths(snapshot?.state?.boards);
    const previous = await readSyncState(this.statePath);
    const entities = this.registry.list();
    const byPath = new Map(entities.map((entity) => [entity.path, entity]));

    const created = [];
    const healed = [];
    const renamed = [];
    const skipped = [];
    const deleted = [];
    const managed = {};

    for (const board of boards) {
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

    const result = { created, healed, renamed, deleted, skipped, total: boards.length };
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
  if (result.created.length > 0) parts.push(`新建 ${result.created.join('、')}`);
  if (result.healed.length > 0) parts.push(`重建（看板管理，删除会被恢复）${result.healed.join('、')}`);
  if (result.renamed.length > 0) parts.push(`改名 ${result.renamed.join('、')}`);
  if (result.deleted.length > 0) parts.push(`删除 ${result.deleted.join('、')}`);
  if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.join('、')}`);
  if (parts.length === 0) return `工作区已与看板一致（${result.total} 个项目），无变化。`;
  return `工作区同步完成：${parts.join('；')}。`;
}
