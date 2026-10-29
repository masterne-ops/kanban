/**
 * Project, task, label and connection tools.
 */

import {
  clampInt,
  findBoard,
  findTask,
  invalid,
  newId,
  normalizeDue,
  normalizeLabels,
  normalizePriority,
  normalizeTaskStatus,
  optionalText,
  reply,
  requireProject,
  requireTaskId,
  requireText,
  taskLine,
  taskView,
  typeOf,
} from '../format.js';
import {
  deleteLabel,
  ensureProjectMeta,
  mutateState,
  readSnapshot,
  registerLabels,
  removeProject,
  removeTask,
  renameLabel,
  setTaskLabels,
} from '../state.js';
import { filterBoards, filterTasks } from '../scope.js';
import { countByStatus, defineKanbanTool } from './common.js';

/**
 * Map project keys to display labels.
 * @param {object} state - board state.
 * @returns {Map<string, string>} labels by key.
 */
function boardLabels(state) {
  return new Map(state.boards.map((board) => [board.key, board.label]));
}

/**
 * Sort tasks for list output.
 * @param {object[]} tasks - filtered tasks.
 * @param {'time'|'no'|'due'} order - sort order.
 * @returns {object[]} sorted tasks.
 */
function sortTasks(tasks, order) {
  const list = [...tasks];
  if (order === 'no') {
    return list.sort((a, b) => String(a.board).localeCompare(String(b.board)) || (a.no ?? 0) - (b.no ?? 0));
  }
  if (order === 'due') {
    return list.sort((a, b) => (a.due || '9999-99-99').localeCompare(b.due || '9999-99-99') || (a.no ?? 0) - (b.no ?? 0));
  }
  return list.sort((a, b) => {
    const left = a.doneAt || a.createdAt || '';
    const right = b.doneAt || b.createdAt || '';
    return right.localeCompare(left) || (b.no ?? 0) - (a.no ?? 0);
  });
}

/** Today in local time as `YYYY-MM-DD`. */
function today() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Register the connection-status tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function statusTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_status',
    description: 'Check the Kanban server connection, the authenticated account, and board totals. Use it before other Kanban tools when the connection or account state is unknown.',
    parameters: {
      includeBoards: {
        type: 'boolean',
        description: 'Include the project list with per-project task counts.',
      },
    },
    async run(args, exec) {
      const me = await client.me({ signal: exec.signal });
      const health = await client.health({ signal: exec.signal });
      const snapshot = await readSnapshot(client, { signal: exec.signal });
      const boardsAll = filterBoards(snapshot.state.boards);
      const tasksAll = filterTasks(snapshot.state.tasks);
      const state = { ...snapshot.state, boards: boardsAll, tasks: tasksAll };
      const counts = countByStatus(state.tasks);

      const lines = [
        `看板已连接：${config.baseUrl}`,
        `账号：${me.username}${me.isAdmin ? '（管理员）' : ''}`,
        `版本：v${health?.version ?? 0}，${health?.initialized ? '已初始化' : '尚未初始化'}`,
        `项目：${state.boards.length} 个，任务：${state.tasks.length} 个（待办 ${counts.todo} / 进行中 ${counts.doing} / 已完成 ${counts.done}）`,
      ];
      let boards;
      if (args.includeBoards === true) {
        boards = state.boards.map((board) => {
          const boardTasks = state.tasks.filter((task) => task.board === board.key);
          return {
            key: board.key,
            label: board.label,
            no: board.no,
            tasks: boardTasks.length,
            ...countByStatus(boardTasks),
            labels: Array.isArray(state.types[board.key]) ? state.types[board.key].length : 0,
          };
        });
        lines.push('项目列表：');
        for (const board of boards) {
          lines.push(`- ${board.label}（${board.key}）· ${board.tasks} 个任务 · 待办 ${board.todo} / 进行中 ${board.doing} / 已完成 ${board.done}`);
        }
      }

      return reply(lines.join('\n'), {
        baseUrl: config.baseUrl,
        username: me.username,
        isAdmin: me.isAdmin,
        version: health?.version ?? 0,
        initialized: Boolean(health?.initialized),
        projects: state.boards.length,
        tasks: state.tasks.length,
        byStatus: counts,
        ...(boards === undefined ? {} : { boards }),
      });
    },
  });
}

/**
 * Register the project tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function projectsTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_projects',
    description: 'List, create, rename, or delete Kanban projects. Deleting a project keeps its tasks but moves them to the unclassified bucket, and requires confirm=true.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'create', 'rename', 'delete'],
        description: 'Operation to perform.',
      },
      project: {
        type: 'string',
        description: 'Project key (p-…). Required by rename and delete.',
      },
      name: {
        type: 'string',
        description: 'Project display name, at most 80 characters. Required by create and rename.',
      },
      confirm: {
        type: 'boolean',
        description: 'Must be true to delete a project.',
      },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');
      if (action === 'list') {
        const { state } = await readSnapshot(client, { signal: exec.signal });
        const rows = filterBoards(state.boards).map((board) => {
          const tasks = state.tasks.filter((task) => task.board === board.key);
          return {
            key: board.key,
            label: board.label,
            no: board.no,
            tasks: tasks.length,
            ...countByStatus(tasks),
            labels: Array.isArray(state.types[board.key]) ? [...state.types[board.key]] : [],
          };
        });
        const text = rows.length === 0
          ? '还没有项目。用 kanban_projects action=create 创建第一个项目。'
          : [`共 ${rows.length} 个项目：`, ...rows.map((row) => `- ${row.label}（${row.key}）· 任务 ${row.tasks}（待办 ${row.todo} / 进行中 ${row.doing} / 已完成 ${row.done}）· 标签 ${row.labels.length} 个`)].join('\n');
        return reply(text, { total: rows.length, projects: rows });
      }

      if (action === 'create') {
        const label = requireText(args.name, '项目名称', 80);
        const key = newId('p');
        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          state.boards.push({ key, label, no: 0 });
          ensureProjectMeta(state, key);
          if (state.ui?.board === undefined) state.ui = { board: key };
        });
        return reply(`已创建项目「${label}」（${key}），当前看板版本 v${result.version}。`, { key, label, version: result.version });
      }

      if (action === 'rename') {
        const key = requireProject(args.project);
        const label = requireText(args.name, '项目名称', 80);
        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          const board = findBoard(state, key);
          const previous = board.label;
          board.label = label;
          return { value: previous };
        });
        return reply(`已将项目 ${key} 重命名为「${label}」（原名「${result.value}」）。`, { key, label, previous: result.value, version: result.version });
      }

      if (action === 'delete') {
        const key = requireProject(args.project);
        if (args.confirm !== true) throw invalid('删除项目需要传入 confirm=true');
        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          const board = findBoard(state, key);
          const affected = state.tasks.filter((task) => task.board === key).length;
          removeProject(state, key);
          return { value: { label: board.label, affected } };
        });
        return reply(
          `已删除项目「${result.value.label}」（${key}）。${result.value.affected} 个任务已转为未分类，任务内容保留。`,
          { key, ...result.value, version: result.version },
        );
      }

      throw invalid(`不支持的项目操作：${action}`);
    },
  });
}

/**
 * Register the task tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function tasksTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_tasks',
    description: 'Query and modify Kanban tasks. Filter by project, status, priority, label, assignee, keyword, or due window; create, update, move, or delete a task. Deleting requires confirm=true.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'get', 'create', 'update', 'delete'],
        description: 'Operation to perform.',
      },
      id: { type: 'string', description: 'Task id (t-…). Required except for list/create.' },
      board: { type: 'string', description: 'Project key (p-…), or an empty string for unclassified. On update, moves the task.' },
      title: { type: 'string', description: 'Task title. Required by create.' },
      desc: { type: 'string', description: 'Task description. Empty string clears it.' },
      labels: {
        type: 'array',
        items: { type: 'string' },
        description: 'Complete label list. Replaces the current labels.',
      },
      addLabels: { type: 'array', items: { type: 'string' }, description: 'Labels to add.' },
      removeLabels: { type: 'array', items: { type: 'string' }, description: 'Labels to remove.' },
      priority: { type: 'string', description: '高, 中, 低, or an empty string.' },
      due: { type: 'string', description: 'Due date as YYYY-MM-DD, or an empty string.' },
      assignee: { type: 'string', description: 'Assignee name. Empty string clears it.' },
      status: { type: 'string', description: 'todo, doing, or done. Used as a filter on list and as the target state on update.' },
      keyword: { type: 'string', description: 'Case-insensitive keyword over title, description, assignee, and labels.' },
      label: { type: 'string', description: 'Keep only tasks carrying this label.' },
      assigneeFilter: { type: 'string', description: 'Keep only tasks assigned to this person.' },
      dueBefore: { type: 'string', description: 'Keep tasks due on or before this YYYY-MM-DD date.' },
      dueAfter: { type: 'string', description: 'Keep tasks due on or after this YYYY-MM-DD date.' },
      overdue: { type: 'boolean', description: 'Keep only unfinished tasks past their due date.' },
      order: {
        type: 'string',
        enum: ['time', 'no', 'due'],
        description: 'Sort order for list: time (newest activity first), no (project and task number), due (earliest due date).',
      },
      limit: { type: 'integer', description: 'Maximum tasks to return (1–200, default 50).' },
      offset: { type: 'integer', description: 'Paging offset for list (default 0).' },
      confirm: { type: 'boolean', description: 'Must be true to delete a task.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');

      if (action === 'list') {
        const { state } = await readSnapshot(client, { signal: exec.signal });
        const labels = boardLabels(state);
        // Scope first: a receive-only machine must not enumerate other projects.
        let tasks = filterTasks(state.tasks);

        if (args.board !== undefined) {
          const board = String(args.board);
          if (board !== '') findBoard(state, board);
          tasks = tasks.filter((task) => task.board === board);
        }
        if (args.status !== undefined) {
          const status = normalizeTaskStatus(args.status);
          tasks = tasks.filter((task) => task.status === status);
        }
        if (args.priority !== undefined) {
          const priority = normalizePriority(args.priority);
          tasks = tasks.filter((task) => (task.priority ?? '') === priority);
        }
        if (args.label !== undefined) {
          const label = String(args.label);
          tasks = tasks.filter((task) => Array.isArray(task.labels) && task.labels.includes(label));
        }
        if (args.assigneeFilter !== undefined) {
          const assignee = String(args.assigneeFilter);
          tasks = tasks.filter((task) => (task.assignee ?? '') === assignee);
        }
        if (args.keyword !== undefined) {
          const keyword = String(args.keyword).toLowerCase();
          tasks = tasks.filter((task) => [
            task.title,
            task.desc,
            task.assignee,
            ...(Array.isArray(task.labels) ? task.labels : []),
          ].some((field) => String(field ?? '').toLowerCase().includes(keyword)));
        }
        if (args.dueBefore !== undefined) {
          const bound = normalizeDue(args.dueBefore, 'dueBefore');
          tasks = tasks.filter((task) => task.due !== '' && task.due <= bound);
        }
        if (args.dueAfter !== undefined) {
          const bound = normalizeDue(args.dueAfter, 'dueAfter');
          tasks = tasks.filter((task) => task.due !== '' && task.due >= bound);
        }
        if (args.overdue === true) {
          const now = today();
          tasks = tasks.filter((task) => task.due !== '' && task.due < now && task.status !== 'done');
        }

        const order = ['time', 'no', 'due'].includes(String(args.order)) ? String(args.order) : 'time';
        const limit = clampInt(args.limit, 50, 1, 200);
        const offset = clampInt(args.offset, 0, 0, 100_000);
        const sorted = sortTasks(tasks, order);
        const page = sorted.slice(offset, offset + limit);
        const counts = countByStatus(sorted);

        const heading = `共 ${sorted.length} 条任务（待办 ${counts.todo} / 进行中 ${counts.doing} / 已完成 ${counts.done}），返回第 ${page.length === 0 ? 0 : offset + 1}–${offset + page.length} 条：`;
        const text = page.length === 0
          ? '没有符合条件的任务。'
          : [heading, ...page.map((task) => taskLine(task, labels))].join('\n');
        return reply(text, {
          total: sorted.length,
          offset,
          limit,
          order,
          ...counts,
          tasks: page.map(taskView),
        });
      }

      if (action === 'get') {
        const id = requireTaskId(args.id);
        const { state } = await readSnapshot(client, { signal: exec.signal });
        const task = findTask(state, id);
        const chain = state.chains.find((item) => item.taskId === id);
        const board = task.board === '' ? undefined : state.boards.find((item) => item.key === task.board);
        const branches = chain?.branches ?? [];
        const subtasks = branches.reduce(
          (sum, branch) => sum + (branch.nodes ?? []).reduce((count, node) => count + (node.tasks?.length ?? 0), 0),
          0,
        );
        const lines = [
          `任务 ${task.title}（${task.id}）`,
          `项目：${board === undefined ? '未分类' : `${board.label}（${board.key}）`} · 编号 #${task.no} · 状态 ${task.status}`,
          `标签：${(task.labels ?? []).join('、') || '无'} · 优先级：${task.priority || '无'} · 截止：${task.due || '无'} · 负责人：${task.assignee || '无'}`,
          `创建 ${task.createdAt || '-'} · 更新 ${task.updated || '-'}${task.doneAt ? ` · 完成 ${task.doneAt}` : ''}`,
          `拆解：${branches.length} 条支线，${subtasks} 个子任务`,
        ];
        if (task.desc) lines.push('', task.desc);
        return reply(lines.join('\n'), {
          task: taskView(task),
          boardLabel: board?.label ?? '',
          chain: { branches: branches.length, subtasks },
        });
      }

      if (action === 'create') {
        const title = requireText(args.title, '任务标题');
        const board = String(args.board ?? '').trim();
        const labels = normalizeLabels(args.labels);
        const status = args.status === undefined ? 'todo' : normalizeTaskStatus(args.status);
        const priority = args.priority === undefined ? '' : normalizePriority(args.priority);
        const due = normalizeDue(args.due);
        const desc = optionalText(args.desc, '任务描述', 100_000);
        const assignee = optionalText(args.assignee, '负责人', 100);
        const id = newId('t');

        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          if (board !== '') findBoard(state, board);
          const task = {
            id,
            no: 0,
            board,
            title,
            desc,
            labels,
            type: typeOf(labels),
            assignee,
            priority,
            due,
            status,
            updated: '',
            createdAt: '',
            doneAt: '',
          };
          state.tasks.push(task);
          if (board !== '') registerLabels(state, board, labels);
          const boardLabel = board === '' ? '未分类' : boardDisplay(state, board);
          return {
            value: { boardLabel },
            verify: (next) => next.tasks.some((item) => item.id === id),
          };
        });

        const label = result.value?.boardLabel ?? (board === '' ? '未分类' : `项目 ${board}`);
        const warning = board === '' ? '任务创建在未分类下，标签不会保存；建议指定项目。' : undefined;
        return reply(
          `已创建任务「${title}」（${id}）到${label}，当前看板版本 v${result.version}。`,
          { id, title, board, status, version: result.version },
          warning,
        );
      }

      if (action === 'update') {
        const id = requireTaskId(args.id);
        const touched = [
          'board', 'title', 'desc', 'labels', 'addLabels', 'removeLabels', 'priority', 'due', 'assignee', 'status',
        ].some((key) => args[key] !== undefined);
        if (!touched) throw invalid('请至少提供一个要修改的字段');

        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          const task = findTask(state, id);
          const changes = {};

          if (args.board !== undefined) {
            const board = String(args.board).trim();
            if (board !== '') findBoard(state, board);
            if (board !== (task.board ?? '')) {
              task.board = board;
              changes.board = board;
            }
          }
          if (args.title !== undefined) {
            task.title = requireText(args.title, '任务标题');
            changes.title = task.title;
          }
          if (args.desc !== undefined) {
            task.desc = optionalText(args.desc, '任务描述', 100_000);
            changes.desc = task.desc;
          }
          if (args.labels !== undefined) {
            setTaskLabels(task, normalizeLabels(args.labels));
            changes.labels = task.labels;
          } else if (args.addLabels !== undefined || args.removeLabels !== undefined) {
            const added = normalizeLabels(args.addLabels);
            const removed = new Set(normalizeLabels(args.removeLabels));
            const next = [...(task.labels ?? []), ...added].filter((label) => !removed.has(label));
            setTaskLabels(task, [...new Set(next)]);
            changes.labels = task.labels;
          }
          if (args.priority !== undefined) {
            task.priority = normalizePriority(args.priority);
            changes.priority = task.priority;
          }
          if (args.due !== undefined) {
            task.due = normalizeDue(args.due);
            changes.due = task.due;
          }
          if (args.assignee !== undefined) {
            task.assignee = optionalText(args.assignee, '负责人', 100);
            changes.assignee = task.assignee;
          }
          if (args.status !== undefined) {
            task.status = normalizeTaskStatus(args.status);
            changes.status = task.status;
          }

          if (task.board === '') {
            setTaskLabels(task, []);
          } else {
            registerLabels(state, task.board, task.labels ?? []);
          }
          return { value: changes };
        });

        const summary = Object.entries(result.value)
          .map(([key, value]) => `${key}=${Array.isArray(value) ? (value.join(',') || '（空）') : (value === '' ? '（空）' : value)}`)
          .join('，');
        return reply(
          `已更新任务 ${id}：${summary || '无字段变化'}。`,
          { id, changes: result.value, version: result.version },
        );
      }

      if (action === 'delete') {
        const id = requireTaskId(args.id);
        if (args.confirm !== true) throw invalid('删除任务需要传入 confirm=true');
        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          const task = findTask(state, id);
          removeTask(state, id);
          return { value: { title: task.title } };
        });
        return reply(`已删除任务「${result.value.title}」（${id}），其支线拆解一并移除。`, { id, version: result.version });
      }

      throw invalid(`不支持的任务操作：${action}`);
    },
  });
}

/**
 * Resolve a board label from the mutated state.
 * @param {object} state - board state.
 * @param {string} board - project key.
 * @returns {string} display label.
 */
function boardDisplay(state, board) {
  const found = state.boards.find((item) => item.key === board);
  return found === undefined ? `项目 ${board}` : `项目「${found.label}」`;
}

/**
 * Register the label tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function labelsTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_labels',
    description: 'List, add, rename, or delete labels inside a Kanban project. Renaming or deleting a label updates every task that carries it. Deleting requires confirm=true.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'add', 'rename', 'delete'],
        description: 'Operation to perform.',
      },
      project: { type: 'string', description: 'Project key (p-…). Required by add, rename, and delete.' },
      name: { type: 'string', description: 'Current label name. Required by add, rename, and delete.' },
      newName: { type: 'string', description: 'New label name. Required by rename.' },
      confirm: { type: 'boolean', description: 'Must be true to delete a label.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');

      if (action === 'list') {
        const { state } = await readSnapshot(client, { signal: exec.signal });
        const projects = args.project === undefined
          ? state.boards
          : [findBoard(state, requireProject(args.project))];
        const rows = projects.map((board) => {
          const live = Array.isArray(state.types[board.key]) ? state.types[board.key] : [];
          const names = live.map((name) => ({
            name,
            tasks: state.tasks.filter((task) => task.board === board.key && Array.isArray(task.labels) && task.labels.includes(name)).length,
          }));
          return {
            key: board.key,
            label: board.label,
            labels: names,
            deleted: Array.isArray(state.deletedTypes[board.key]) ? [...state.deletedTypes[board.key]] : [],
          };
        });
        const lines = [];
        for (const row of rows) {
          lines.push(`${row.label}（${row.key}）：${row.labels.length === 0 ? '没有标签' : row.labels.map((item) => `${item.name}(${item.tasks})`).join('、')}`);
        }
        return reply(lines.join('\n') || '还没有项目。', { projects: rows });
      }

      const project = requireProject(args.project);
      const name = requireText(args.name, '标签名', 100);

      if (action === 'add') {
        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          findBoard(state, project);
          ensureProjectMeta(state, project);
          const existed = state.types[project].includes(name);
          registerLabels(state, project, [name]);
          return { value: { existed } };
        });
        return reply(
          result.value.existed ? `标签「${name}」已存在于项目 ${project}。` : `已在项目 ${project} 添加标签「${name}」。`,
          { project, name, existed: result.value.existed, version: result.version },
        );
      }

      if (action === 'rename') {
        const newName = requireText(args.newName, '新标签名', 100);
        if (newName === name) throw invalid('新旧标签名相同');
        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          const changed = renameLabel(state, project, name, newName);
          return { value: changed };
        });
        return reply(`已将标签「${name}」重命名为「${newName}」，更新了 ${result.value} 个任务。`, {
          project, from: name, to: newName, tasks: result.value, version: result.version,
        });
      }

      if (action === 'delete') {
        if (args.confirm !== true) throw invalid('删除标签需要传入 confirm=true');
        const result = await mutateState(client, { signal: exec.signal }, (state) => {
          const changed = deleteLabel(state, project, name);
          return { value: changed };
        });
        return reply(`已删除标签「${name}」，从 ${result.value} 个任务上移除。`, {
          project, name, tasks: result.value, version: result.version,
        });
      }

      throw invalid(`不支持的标签操作：${action}`);
    },
  });
}
