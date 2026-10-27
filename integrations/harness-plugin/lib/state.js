/**
 * Version-safe state transformation.
 *
 * The Kanban server has no per-entity routes: every write replaces the complete
 * state document under a compare-and-write version check. A mutation therefore
 * re-reads the snapshot, applies a pure transformation, and writes it back;
 * on a 409 it re-reads and re-applies instead of resending a stale snapshot.
 */

import { KanbanError } from './http.js';
import { invalid, normalizeState, typeOf } from './format.js';

/** Pause before retrying after a version conflict. */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Read the current state with a usable version.
 * @param {import('./http.js').KanbanClient} client - API client.
 * @param {object} [options] - call options.
 * @returns {Promise<{version: number, state: object}>} snapshot.
 */
export async function readSnapshot(client, options = {}) {
  const payload = await client.getState(options);
  const version = Number.isInteger(payload?.version) ? payload.version : 0;
  return { version, state: normalizeState(payload?.state) };
}

/**
 * Apply a transformation to a fresh snapshot and write it back.
 *
 * `apply(state)` mutates the snapshot in place and may return
 * `{ value, verify }`:
 * - `value` is returned to the caller.
 * - `verify(state)` is used after an indeterminate write (timeout) to decide
 *   whether the intended change actually landed.
 *
 * @param {import('./http.js').KanbanClient} client - API client.
 * @param {object} options - `{ maxRetries, signal }`.
 * @param {(state: object, version: number) => ({value?: unknown, verify?: (state: object) => boolean}|void)} apply - transformation.
 * @returns {Promise<{version: number, value?: unknown, verified?: boolean}>} write outcome.
 */
export async function mutateState(client, options, apply) {
  const fallback = Number.isInteger(client.maxRetries) ? client.maxRetries : 3;
  const maxRetries = Number.isInteger(options?.maxRetries) ? options.maxRetries : fallback;
  for (let attempt = 0; ; attempt += 1) {
    const snapshot = await readSnapshot(client, options);
    const outcome = apply(snapshot.state, snapshot.version) ?? {};

    try {
      const response = await client.putState(snapshot.version, snapshot.state, options);
      return { version: response?.version, value: outcome.value, numbering: response?.numbering };
    } catch (error) {
      if (error instanceof KanbanError && error.code === 'CONFLICT') {
        if (attempt >= maxRetries) {
          throw new KanbanError(
            '看板被其他窗口连续修改，本次改动没有保存。请重试，或在网页确认最新内容后重新提交。',
            { code: 'CONFLICT' },
          );
        }
        await sleep(120 * (attempt + 1));
        continue;
      }
      if (error instanceof KanbanError && error.code === 'WRITE_UNKNOWN' && typeof outcome.verify === 'function') {
        const after = await readSnapshot(client, options);
        if (outcome.verify(after.state)) {
          return { version: after.version, value: outcome.value, verified: true };
        }
      }
      throw error;
    }
  }
}

/**
 * Ensure project-scoped label collections exist.
 * @param {object} state - board state.
 * @param {string} key - project key.
 */
export function ensureProjectMeta(state, key) {
  if (!Array.isArray(state.types[key])) state.types[key] = [];
  if (!Array.isArray(state.deletedTypes[key])) state.deletedTypes[key] = [];
}

/**
 * Register labels as live project labels, removing them from the deleted list.
 * @param {object} state - board state.
 * @param {string} boardKey - project key (empty for unclassified tasks).
 * @param {string[]} labels - labels to register.
 */
export function registerLabels(state, boardKey, labels) {
  if (boardKey === '') return;
  ensureProjectMeta(state, boardKey);
  const live = state.types[boardKey];
  for (const label of labels) {
    if (!live.includes(label)) live.push(label);
  }
  state.deletedTypes[boardKey] = state.deletedTypes[boardKey].filter((name) => !labels.includes(name));
}

/**
 * Replace a task's labels and keep the denormalized `type` in sync.
 * @param {object} task - task being edited.
 * @param {string[]} labels - normalized labels.
 */
export function setTaskLabels(task, labels) {
  task.labels = [...labels];
  task.type = typeOf(labels);
}

/**
 * Remove a project and release its tasks to the unclassified bucket.
 * @param {object} state - board state.
 * @param {string} key - project key.
 */
export function removeProject(state, key) {
  state.boards = state.boards.filter((board) => board.key !== key);
  delete state.types[key];
  delete state.deletedTypes[key];
  for (const task of state.tasks) {
    if (task.board === key) {
      task.board = '';
      task.labels = [];
      task.type = '';
    }
  }
  if (state.ui?.board === key) state.ui.board = 'all';
}

/**
 * Remove a task together with its breakdown chain.
 * @param {object} state - board state.
 * @param {string} id - task id.
 * @returns {boolean} whether a task was removed.
 */
export function removeTask(state, id) {
  const before = state.tasks.length;
  state.tasks = state.tasks.filter((task) => task.id !== id);
  const removed = state.tasks.length !== before;
  if (removed) state.chains = state.chains.filter((chain) => chain.taskId !== id);
  return removed;
}

/**
 * Rename a label inside one project and every task that uses it.
 * @param {object} state - board state.
 * @param {string} boardKey - project key.
 * @param {string} from - current label.
 * @param {string} to - new label.
 * @returns {number} number of tasks updated.
 */
export function renameLabel(state, boardKey, from, to) {
  ensureProjectMeta(state, boardKey);
  const live = state.types[boardKey];
  const index = live.indexOf(from);
  if (index === -1) throw invalid(`项目里没有标签：${from}`, 'NOT_FOUND');
  if (to !== from && live.includes(to)) throw invalid(`标签已存在：${to}`, 'CONFLICT');
  live.splice(index, 1, to);
  state.deletedTypes[boardKey] = state.deletedTypes[boardKey].filter((name) => name !== to);

  let changed = 0;
  for (const task of state.tasks) {
    if (task.board !== boardKey || !Array.isArray(task.labels)) continue;
    if (!task.labels.includes(from)) continue;
    const labels = task.labels.map((label) => (label === from ? to : label));
    setTaskLabels(task, [...new Set(labels)]);
    changed += 1;
  }
  return changed;
}

/**
 * Delete a label from one project and strip it from every task.
 * @param {object} state - board state.
 * @param {string} boardKey - project key.
 * @param {string} name - label to delete.
 * @returns {number} number of tasks updated.
 */
export function deleteLabel(state, boardKey, name) {
  ensureProjectMeta(state, boardKey);
  if (!state.types[boardKey].includes(name)) throw invalid(`项目里没有标签：${name}`, 'NOT_FOUND');
  state.types[boardKey] = state.types[boardKey].filter((label) => label !== name);
  if (!state.deletedTypes[boardKey].includes(name)) state.deletedTypes[boardKey].push(name);

  let changed = 0;
  for (const task of state.tasks) {
    if (task.board !== boardKey || !Array.isArray(task.labels)) continue;
    if (!task.labels.includes(name)) continue;
    setTaskLabels(task, task.labels.filter((label) => label !== name));
    changed += 1;
  }
  return changed;
}

/**
 * Find a branch and its parent chain.
 * @param {object} state - board state.
 * @param {string} taskId - task id.
 * @param {string} branchId - branch id.
 * @param {{create?: boolean}} [options] - create the chain entry when missing.
 * @returns {{chain: object, branch: object}} located objects.
 */
export function findBranch(state, taskId, branchId, options = {}) {
  let chain = state.chains.find((item) => item.taskId === taskId);
  if (chain === undefined && options.create === true) {
    chain = { taskId, branches: [] };
    state.chains.push(chain);
  }
  if (chain === undefined) throw invalid(`任务没有支线拆解：${taskId}`, 'NOT_FOUND');
  const branch = chain.branches.find((item) => item.id === branchId);
  if (branch === undefined) throw invalid(`支线不存在：${branchId}`, 'NOT_FOUND');
  return { chain, branch };
}

/**
 * Find a node inside a branch.
 * @param {object} state - board state.
 * @param {string} taskId - task id.
 * @param {string} branchId - branch id.
 * @param {string} nodeId - node id.
 * @returns {{branch: object, node: object}} located objects.
 */
export function findNode(state, taskId, branchId, nodeId) {
  const { branch } = findBranch(state, taskId, branchId);
  const node = branch.nodes.find((item) => item.id === nodeId);
  if (node === undefined) throw invalid(`节点不存在：${nodeId}`, 'NOT_FOUND');
  return { branch, node };
}

/**
 * Find a subtask inside a node.
 * @param {object} state - board state.
 * @param {string} taskId - task id.
 * @param {string} branchId - branch id.
 * @param {string} nodeId - node id.
 * @param {string} subtaskId - subtask id.
 * @returns {{node: object, subtask: object}} located objects.
 */
export function findSubtask(state, taskId, branchId, nodeId, subtaskId) {
  const { node } = findNode(state, taskId, branchId, nodeId);
  const subtask = node.tasks.find((item) => item.id === subtaskId);
  if (subtask === undefined) throw invalid(`子任务不存在：${subtaskId}`, 'NOT_FOUND');
  return { node, subtask };
}
