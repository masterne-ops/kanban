/**
 * Project scope: restrict this Harness instance to a subset of boards.
 *
 * The Kanban server keeps one shared state document for every Harness instance
 * that logs in with the same account. A machine that only receives work should
 * therefore not see — or touch — projects it has no business with.
 *
 * `projectScope` in the plugin config lists the board keys this instance may
 * see. An empty or missing list means "no restriction", so the main workstation
 * keeps its full view.
 *
 * Scope is enforced in two layers:
 * - visibility: list/status tools filter boards and tasks before rendering;
 * - writes: a `project`/`board` argument naming a key outside the scope is
 *   rejected before any request leaves the process.
 */

import { invalid } from './format.js';

/** @type {Set<string>|null} allowed board keys, or null when unrestricted */
let allowed = null;

/**
 * Install the configured scope for this process.
 * @param {unknown} list - configured board keys.
 * @returns {Set<string>|null} the installed scope.
 */
export function setScope(list) {
  const keys = Array.isArray(list)
    ? list.map((value) => String(value ?? '').trim()).filter((value) => value !== '')
    : [];
  allowed = keys.length === 0 ? null : new Set(keys);
  return allowed;
}

/**
 * The installed scope.
 * @returns {Set<string>|null} allowed keys, or null when unrestricted.
 */
export function currentScope() {
  return allowed;
}

/**
 * Whether this process is restricted at all.
 * @returns {boolean} true when a scope is installed.
 */
export function scoped() {
  return allowed !== null;
}

/**
 * Render the scope for error messages.
 * @returns {string} comma-free key list.
 */
function describe() {
  return allowed === null ? '' : [...allowed].join('、');
}

/**
 * Whether one board key is inside the scope.
 * @param {unknown} key - board key.
 * @returns {boolean} true when allowed.
 */
export function allowsKey(key) {
  if (allowed === null) return true;
  return allowed.has(String(key ?? ''));
}

/**
 * Reject an explicit board argument that names a project outside the scope.
 *
 * Only board keys (`board-…` / `p-…`) are checked: a display label resolves to a
 * key later, inside the tool, where the write path re-reads the state anyway.
 * @param {unknown} value - `args.project` / `args.board`.
 */
export function assertArgument(value) {
  if (allowed === null) return;
  if (typeof value !== 'string' || value === '') return;
  const key = value.trim();
  if (!/^(board-|p-)/u.test(key)) return;
  if (allowsKey(key)) return;
  throw invalid(`这台机器只接了 ${describe()} 的工作，不能操作项目 ${key}。`);
}

/**
 * Filter boards to the scope.
 * @param {object[]} boards - board rows.
 * @returns {object[]} visible rows.
 */
export function filterBoards(boards) {
  const list = Array.isArray(boards) ? boards : [];
  return allowed === null ? list : list.filter((board) => allowsKey(board?.key));
}

/**
 * Filter tasks to the scope.
 * @param {object[]} tasks - task rows.
 * @returns {object[]} visible rows.
 */
export function filterTasks(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  return allowed === null ? list : list.filter((task) => allowsKey(task?.board));
}
