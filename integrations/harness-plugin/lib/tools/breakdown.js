/**
 * Breakdown tools: branches (支线) → nodes (节点) → subtasks (子任务).
 *
 * The server stores the whole breakdown per task and rebuilds it on every write,
 * so each tool re-reads the chain, edits one level, and writes the full state back.
 */

import {
  findChain,
  findTask,
  invalid,
  newId,
  normalizeBranchStatus,
  normalizeDue,
  normalizeTaskStatus,
  optionalText,
  reply,
  requireId,
  requireTaskId,
  requireText,
} from '../format.js';
import {
  findBranch,
  findNode,
  findSubtask,
  mutateState,
  readSnapshot,
} from '../state.js';
import { defineKanbanTool } from './common.js';

/**
 * Render one subtask line.
 * @param {object} subtask - stored subtask.
 * @returns {string} single line.
 */
function subtaskLine(subtask) {
  const parts = [`[${subtask.status ?? 'todo'}]`, subtask.id, subtask.title];
  if (subtask.owner) parts.push(`@${subtask.owner}`);
  if (subtask.due) parts.push(`due ${subtask.due}`);
  if (subtask.expected) parts.push(`预期：${subtask.expected}`);
  return `    - ${parts.join(' | ')}`;
}

/**
 * Render a whole breakdown tree.
 * @param {object} task - parent task.
 * @param {object|undefined} chain - stored chain.
 * @returns {string} multi-line text.
 */
function renderTree(task, chain) {
  const branches = chain?.branches ?? [];
  if (branches.length === 0) return `任务「${task.title}」（${task.id}）还没有支线拆解。`;
  const lines = [`任务「${task.title}」（${task.id}）的拆解：`];
  for (const branch of branches) {
    lines.push(`- 支线 ${branch.title || '（未命名）'}（${branch.id}）[${branch.status}]`);
    const nodes = branch.nodes ?? [];
    if (nodes.length === 0) lines.push('    （没有节点）');
    for (const node of nodes) {
      lines.push(`  - 节点 ${node.title || '（未命名）'}（${node.id}）`);
      const subtasks = node.tasks ?? [];
      if (subtasks.length === 0) lines.push('      （没有子任务）');
      for (const subtask of subtasks) lines.push(subtaskLine(subtask));
    }
  }
  return lines.join('\n');
}

/**
 * Register the branch tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function chainsTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_chains',
    description: 'Read or edit the branch (支线) level of a task breakdown. Use kanban_nodes and kanban_subtasks for deeper levels. Deleting a branch removes its nodes and subtasks and requires confirm=true.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'get', 'create', 'update', 'delete'],
        description: 'Operation to perform.',
      },
      taskId: { type: 'string', description: 'Parent task id (t-…). Required by every action except a task-less list.' },
      branchId: { type: 'string', description: 'Branch id (b-…). Required by update and delete.' },
      title: { type: 'string', description: 'Branch title. Required by create.' },
      status: { type: 'string', enum: ['todo', 'doing', 'done', 'drop'], description: 'Branch status.' },
      confirm: { type: 'boolean', description: 'Must be true to delete a branch.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');

      if (action === 'list') {
        const { state } = await readSnapshot(client, { signal: exec.signal });
        const chains = args.taskId === undefined ? state.chains : [findChain(state, requireTaskId(args.taskId))].filter(Boolean);
        const rows = chains.map((chain) => {
          const task = state.tasks.find((item) => item.id === chain.taskId);
          return {
            taskId: chain.taskId,
            taskTitle: task?.title ?? '',
            branches: (chain.branches ?? []).map((branch) => ({
              id: branch.id,
              title: branch.title,
              status: branch.status,
              nodes: (branch.nodes ?? []).length,
              subtasks: (branch.nodes ?? []).reduce((sum, node) => sum + (node.tasks?.length ?? 0), 0),
            })),
          };
        });
        if (rows.length === 0) return reply('没有任务拆解记录。', { chains: [] });
        const lines = rows.map((row) => {
          const parts = row.branches.map((branch) => `${branch.title || '（未命名）'}（${branch.id}）[${branch.status}] ${branch.nodes} 节点/${branch.subtasks} 子任务`);
          return `- ${row.taskTitle}（${row.taskId}）：${parts.join('；') || '没有支线'}`;
        });
        return reply(lines.join('\n'), { chains: rows });
      }

      if (action === 'get') {
        const taskId = requireTaskId(args.taskId);
        const { state } = await readSnapshot(client, { signal: exec.signal });
        const task = findTask(state, taskId);
        const chain = state.chains.find((item) => item.taskId === taskId);
        return reply(renderTree(task, chain), { taskId, chain: chain ?? { taskId, branches: [] } });
      }

      if (action === 'create') {
        const taskId = requireTaskId(args.taskId);
        const title = requireText(args.title, '支线标题', 200);
        const status = args.status === undefined ? 'todo' : normalizeBranchStatus(args.status);
        const branchId = newId('b');
        await mutateState(client, { signal: exec.signal }, (state) => {
          findTask(state, taskId);
          const chain = findChain(state, taskId, true);
          chain.branches.push({ id: branchId, title, status, nodes: [] });
          return { verify: (next) => next.chains.some((item) => item.taskId === taskId && item.branches.some((branch) => branch.id === branchId)) };
        });
        return reply(`已为任务 ${taskId} 创建支线「${title}」（${branchId}）。`, { taskId, branchId, title, status });
      }

      if (action === 'update') {
        const taskId = requireTaskId(args.taskId);
        const branchId = requireId(args.branchId, '支线 id');
        if (args.title === undefined && args.status === undefined) throw invalid('请提供要修改的 title 或 status');
        await mutateState(client, { signal: exec.signal }, (state) => {
          const { branch } = findBranch(state, taskId, branchId);
          if (args.title !== undefined) branch.title = requireText(args.title, '支线标题', 200);
          if (args.status !== undefined) branch.status = normalizeBranchStatus(args.status);
          return {};
        });
        return reply(`已更新支线 ${branchId}。`, { taskId, branchId, title: args.title, status: args.status });
      }

      if (action === 'delete') {
        const taskId = requireTaskId(args.taskId);
        const branchId = requireId(args.branchId, '支线 id');
        if (args.confirm !== true) throw invalid('删除支线需要传入 confirm=true');
        const removed = await mutateState(client, { signal: exec.signal }, (state) => {
          const { chain, branch } = findBranch(state, taskId, branchId);
          const subtasks = (branch.nodes ?? []).reduce((sum, node) => sum + (node.tasks?.length ?? 0), 0);
          chain.branches = chain.branches.filter((item) => item.id !== branchId);
          if (chain.branches.length === 0) state.chains = state.chains.filter((item) => item.taskId !== taskId);
          return { value: { title: branch.title, nodes: (branch.nodes ?? []).length, subtasks } };
        });
        return reply(
          `已删除支线「${removed.value.title}」（${branchId}），同时移除 ${removed.value.nodes} 个节点和 ${removed.value.subtasks} 个子任务。`,
          { taskId, branchId, ...removed.value },
        );
      }

      throw invalid(`不支持的支线操作：${action}`);
    },
  });
}

/**
 * Register the node tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function nodesTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_nodes',
    description: 'Create, rename, or delete a node (节点) inside a task branch. Deleting a node removes its subtasks and requires confirm=true.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['create', 'update', 'delete'],
        description: 'Operation to perform.',
      },
      taskId: { type: 'string', required: true, description: 'Parent task id (t-…).' },
      branchId: { type: 'string', required: true, description: 'Branch id (b-…).' },
      nodeId: { type: 'string', description: 'Node id (n-…). Required by update and delete.' },
      title: { type: 'string', description: 'Node title. Required by create.' },
      confirm: { type: 'boolean', description: 'Must be true to delete a node.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');
      const taskId = requireTaskId(args.taskId);
      const branchId = requireId(args.branchId, '支线 id');

      if (action === 'create') {
        const title = requireText(args.title, '节点标题', 200);
        const nodeId = newId('n');
        await mutateState(client, { signal: exec.signal }, (state) => {
          findTask(state, taskId);
          const { branch } = findBranch(state, taskId, branchId);
          branch.nodes.push({ id: nodeId, title, tasks: [] });
          return { verify: (next) => next.chains.some((item) => item.taskId === taskId && item.branches.some((branchItem) => branchItem.id === branchId && branchItem.nodes.some((node) => node.id === nodeId))) };
        });
        return reply(`已在支线 ${branchId} 下创建节点「${title}」（${nodeId}）。`, { taskId, branchId, nodeId, title });
      }

      if (action === 'update') {
        const nodeId = requireId(args.nodeId, '节点 id');
        const title = requireText(args.title, '节点标题', 200);
        await mutateState(client, { signal: exec.signal }, (state) => {
          const { node } = findNode(state, taskId, branchId, nodeId);
          node.title = title;
          return {};
        });
        return reply(`已将节点 ${nodeId} 重命名为「${title}」。`, { taskId, branchId, nodeId, title });
      }

      if (action === 'delete') {
        const nodeId = requireId(args.nodeId, '节点 id');
        if (args.confirm !== true) throw invalid('删除节点需要传入 confirm=true');
        const removed = await mutateState(client, { signal: exec.signal }, (state) => {
          const { branch } = findBranch(state, taskId, branchId);
          const node = branch.nodes.find((item) => item.id === nodeId);
          if (node === undefined) throw invalid(`节点不存在：${nodeId}`, 'NOT_FOUND');
          branch.nodes = branch.nodes.filter((item) => item.id !== nodeId);
          return { value: { title: node.title, subtasks: (node.tasks ?? []).length } };
        });
        return reply(
          `已删除节点「${removed.value.title}」（${nodeId}），同时移除 ${removed.value.subtasks} 个子任务。`,
          { taskId, branchId, nodeId, ...removed.value },
        );
      }

      throw invalid(`不支持的节点操作：${action}`);
    },
  });
}

/**
 * Register the subtask tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function subtasksTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_subtasks',
    description: 'Create, update, or delete a subtask (子任务) inside a breakdown node. Subtask bodies use content; owners use owner. Deleting requires confirm=true.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['create', 'update', 'delete'],
        description: 'Operation to perform.',
      },
      taskId: { type: 'string', required: true, description: 'Parent task id (t-…).' },
      branchId: { type: 'string', required: true, description: 'Branch id (b-…).' },
      nodeId: { type: 'string', required: true, description: 'Node id (n-…).' },
      subtaskId: { type: 'string', description: 'Subtask id (ct-…). Required by update and delete.' },
      title: { type: 'string', description: 'Subtask title. Required by create.' },
      content: { type: 'string', description: 'Subtask body. Empty string clears it.' },
      owner: { type: 'string', description: 'Subtask owner. Empty string clears it.' },
      expected: { type: 'string', description: 'Expected result. Empty string clears it.' },
      due: { type: 'string', description: 'Due date as YYYY-MM-DD, or an empty string.' },
      status: { type: 'string', description: 'todo, doing, or done.' },
      confirm: { type: 'boolean', description: 'Must be true to delete a subtask.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');
      const taskId = requireTaskId(args.taskId);
      const branchId = requireId(args.branchId, '支线 id');
      const nodeId = requireId(args.nodeId, '节点 id');

      if (action === 'create') {
        const title = requireText(args.title, '子任务标题', 500);
        const due = normalizeDue(args.due);
        const content = optionalText(args.content, '子任务正文', 100_000);
        const owner = optionalText(args.owner, '负责人', 100);
        const expected = optionalText(args.expected, '预期结果', 20_000);
        const status = args.status === undefined ? 'todo' : normalizeTaskStatus(args.status);
        const subtaskId = newId('ct');

        await mutateState(client, { signal: exec.signal }, (state) => {
          findTask(state, taskId);
          const { node } = findNode(state, taskId, branchId, nodeId);
          node.tasks.push({ id: subtaskId, title, due, content, owner, expected, status });
          return { verify: (next) => next.chains.some((item) => item.taskId === taskId && item.branches.some((branch) => branch.nodes.some((nodeItem) => nodeItem.tasks.some((subtask) => subtask.id === subtaskId)))) };
        });
        return reply(`已在节点 ${nodeId} 下创建子任务「${title}」（${subtaskId}）。`, { taskId, branchId, nodeId, subtaskId, title, status, due, owner });
      }

      if (action === 'update') {
        const subtaskId = requireId(args.subtaskId, '子任务 id');
        const touched = ['title', 'content', 'owner', 'expected', 'due', 'status'].some((key) => args[key] !== undefined);
        if (!touched) throw invalid('请至少提供一个要修改的字段');
        await mutateState(client, { signal: exec.signal }, (state) => {
          const { subtask } = findSubtask(state, taskId, branchId, nodeId, subtaskId);
          if (args.title !== undefined) subtask.title = requireText(args.title, '子任务标题', 500);
          if (args.content !== undefined) subtask.content = optionalText(args.content, '子任务正文', 100_000);
          if (args.owner !== undefined) subtask.owner = optionalText(args.owner, '负责人', 100);
          if (args.expected !== undefined) subtask.expected = optionalText(args.expected, '预期结果', 20_000);
          if (args.due !== undefined) subtask.due = normalizeDue(args.due);
          if (args.status !== undefined) subtask.status = normalizeTaskStatus(args.status);
          return {};
        });
        return reply(`已更新子任务 ${subtaskId}。`, { taskId, branchId, nodeId, subtaskId });
      }

      if (action === 'delete') {
        const subtaskId = requireId(args.subtaskId, '子任务 id');
        if (args.confirm !== true) throw invalid('删除子任务需要传入 confirm=true');
        const removed = await mutateState(client, { signal: exec.signal }, (state) => {
          const { node } = findNode(state, taskId, branchId, nodeId);
          const subtask = node.tasks.find((item) => item.id === subtaskId);
          if (subtask === undefined) throw invalid(`子任务不存在：${subtaskId}`, 'NOT_FOUND');
          node.tasks = node.tasks.filter((item) => item.id !== subtaskId);
          return { value: { title: subtask.title } };
        });
        return reply(`已删除子任务「${removed.value.title}」（${subtaskId}）。`, {
          taskId, branchId, nodeId, subtaskId, title: removed.value.title,
        });
      }

      throw invalid(`不支持的子任务操作：${action}`);
    },
  });
}
