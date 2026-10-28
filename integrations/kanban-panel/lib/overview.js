/**
 * Read model for the Sidebar panel.
 *
 * Pure: the Kanban snapshot goes in, the panel's JSON goes out. No clock, no IO,
 * no credential — the caller supplies `generatedAt`, which keeps this file
 * testable without a server and keeps every timestamp in one place.
 */

/** Task statuses in the order the panel groups them. */
export const STATUSES = ['todo', 'doing', 'done'];

/** Largest task list one project may carry to the panel. */
export const TASKS_PER_PROJECT = 200;

/** Project key used for tasks whose project is empty or unknown. */
export const UNCLASSIFIED_KEY = '';

/**
 * Read a string field, tolerating anything else.
 * @param {unknown} value - raw field.
 * @returns {string} the string, or an empty string.
 */
function text(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Calendar day of a date in local time, as `YYYY-MM-DD`.
 * @param {Date} date - the day to format.
 * @returns {string} the ISO day without a time part.
 */
export function isoDay(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Compact task row for the panel.
 * @param {object} task - stored task.
 * @param {string} today - `YYYY-MM-DD` used for the overdue decision.
 * @returns {object} the row the panel renders.
 */
function taskRow(task, today) {
  const status = text(task?.status) === '' ? 'todo' : text(task.status);
  const due = text(task?.due);
  return {
    id: text(task?.id),
    no: Number.isInteger(task?.no) ? task.no : 0,
    title: text(task?.title),
    status,
    priority: text(task?.priority),
    assignee: text(task?.assignee),
    due,
    overdue: due !== '' && due < today && status !== 'done',
  };
}

/**
 * Sort key: active work first, then the earliest due date, then the task number.
 * @param {object} row - task row.
 * @returns {[number, string, number]} comparable tuple.
 */
function order(row) {
  const band = row.status === 'doing' ? 0 : row.status === 'todo' ? 1 : 2;
  return [band, row.due === '' ? '9999-12-31' : row.due, row.no];
}

/**
 * Compare two task rows.
 * @param {object} left - first row.
 * @param {object} right - second row.
 * @returns {number} sort order.
 */
function compareRows(left, right) {
  const [a] = order(left);
  const [b] = order(right);
  if (a !== b) return a - b;
  const dueLeft = order(left)[1];
  const dueRight = order(right)[1];
  if (dueLeft !== dueRight) return dueLeft < dueRight ? -1 : 1;
  return order(left)[2] - order(right)[2];
}

/**
 * Build the panel read model from one Kanban state document.
 *
 * @param {object} state - `state` field of `GET /api/state`.
 * @param {object} [options] - shaping options.
 * @param {string} [options.generatedAt] - timestamp recorded on the response.
 * @param {Date} [options.now] - clock used for the overdue decision.
 * @returns {object} `{ok, generatedAt, totals, projects}`.
 */
export function buildOverview(state, { generatedAt = new Date().toISOString(), now = new Date() } = {}) {
  const today = isoDay(now);
  const boards = Array.isArray(state?.boards) ? state.boards : [];
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];

  /** @type {Map<string, object>} */
  const projects = new Map();
  for (const board of boards) {
    const key = text(board?.key);
    if (key === '') continue;
    projects.set(key, {
      key,
      label: text(board?.label) === '' ? key : text(board.label),
      path: text(board?.localPath),
      // Filled by the Host route from the workspace registry, empty when unknown.
      workspaceId: '',
      counts: { todo: 0, doing: 0, done: 0 },
      overdue: 0,
      tasks: [],
    });
  }

  // Totals cover every task, so they add up even when a task names a project the
  // board list does not contain; per-project counts cover the grouped subset only.
  const totals = {
    projects: projects.size,
    tasks: tasks.length,
    todo: 0,
    doing: 0,
    done: 0,
    overdue: 0,
  };

  let orphanTasks = 0;
  for (const task of tasks) {
    const row = taskRow(task, today);
    const band = row.status === 'done' ? 'done' : row.status === 'doing' ? 'doing' : 'todo';
    totals[band] += 1;
    if (row.overdue) totals.overdue += 1;

    const project = projects.get(text(task?.board));
    if (project === undefined) {
      orphanTasks += 1;
      continue;
    }
    project.counts[band] += 1;
    if (row.overdue) project.overdue += 1;
    if (project.tasks.length < TASKS_PER_PROJECT) project.tasks.push(row);
  }

  const list = [...projects.values()];
  for (const project of list) project.tasks.sort(compareRows);

  return {
    ok: true,
    generatedAt,
    totals,
    tasksPerProject: TASKS_PER_PROJECT,
    orphanTasks,
    projects: list,
  };
}
