/**
 * Workspace-level tools: Kanban → Harness workspace sync and session linking.
 */

import { readSnapshot } from '../state.js';
import { formatSyncResult } from '../sync.js';
import { readLinks, removeLink, setLink } from '../project-link.js';
import { reply } from '../format.js';
import { defineKanbanTool } from './common.js';

/**
 * Resolve a project by key or exact label.
 * @param {object} state - board state.
 * @param {string} wanted - project key or label.
 * @returns {object|undefined} matching board.
 */
function findBoard(state, wanted) {
  const text = String(wanted ?? '').trim();
  if (text === '') return undefined;
  return state.boards.find((board) => board.key === text || board.label === text);
}

/**
 * Prefix a session title once, marking it as belonging to a project.
 * @param {object} ctx - plugin context.
 * @param {object} session - live session.
 * @param {string} label - project label.
 * @param {boolean} remove - strip an existing prefix instead of adding one.
 * @returns {string} the title that was written, or an empty string.
 */
function retitle(ctx, session, label, remove) {
  const titles = ctx.get('sessionTitle');
  let current;
  try {
    current = titles?.get(session)?.title;
  } catch {
    current = undefined;
  }
  if (typeof current !== 'string' || current === '') current = '临时会话';
  const stripped = current.replace(/^\[[^\]]+\]\s*/u, '');
  const next = remove ? stripped : `[${label}] ${stripped}`;
  if (next === current) return '';
  session.append('session/title', {
    title: next,
    messageSeqs: [],
    source: { kind: 'user' },
  });
  return next;
}

/**
 * Build the workspace tools.
 * @param {object} deps - plugin dependencies.
 * @param {object} deps.client - Kanban client.
 * @param {() => Promise<object|undefined>} deps.runSync - workspace synchroniser entry point.
 * @param {object} deps.config - resolved plugin configuration.
 * @param {object} deps.ctx - plugin context.
 * @param {() => Record<string, boolean>} deps.services - service visibility probe.
 * @param {(exec: object) => Promise<{text: string, data?: object}>} deps.brief - briefing provider.
 * @param {string} [deps.linkPath] - link file override.
 * @returns {object[]} tool definitions.
 */
export function workspaceTools({ client, runSync, services, config, ctx, brief, linkPath }) {
  const syncTool = defineKanbanTool({
    name: 'kanban_sync_workspaces',
    description: 'Synchronise Harness workspaces from the Kanban boards (Kanban is the source of truth). Creates, renames, reorders and deletes only workspaces that a board owns through localPath; workspaces created by hand in Harness are never touched. Also reports board workspaces that had been deleted in Harness and were restored.',
    parameters: {},
    async run(_args, exec) {
      if (config.workspaceSync?.enabled === false) return reply('工作区同步已在配置中关闭（workspaceSync.enabled=false）。');
      const result = await runSync({ signal: exec.signal });
      if (result === undefined) {
        const probe = typeof services === 'function' ? services() : {};
        return reply(
          `拿不到 Harness 的 workspace 注册表（workspaceRegistry 不可见）。可见的服务：${JSON.stringify(probe)}。`
          + ' 说明插件与宿主的作用域或加载顺序不允许访问该服务，需要换实现路径。',
        );
      }
      return reply(formatSyncResult(result), result);
    },
  });

  const assignTool = defineKanbanTool({
    name: 'kanban_assign_project',
    description: 'Bind this session to a Kanban project (business-level link): the session title gains a [project] prefix, the opening briefing switches to that project, and the development log is written into that project README. action=clear removes the link; action=status reports the current mapping. The session does not move between workspace groups, because Harness derives that from the creation-time cwd.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['assign', 'clear', 'status'],
        description: 'Operation to perform.',
      },
      project: {
        type: 'string',
        description: 'Project key or exact label. Required by assign.',
      },
      sessionId: {
        type: 'string',
        description: 'Target session id; defaults to the current session.',
      },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');
      const session = exec.agent?.session;
      const sessionId = String(args.sessionId ?? session?.id ?? '').trim();
      if (sessionId === '') {
        return reply('拿不到会话 id：请在会话内调用，或显式传 sessionId。');
      }
      if (action === 'status') {
        const links = await readLinks(linkPath);
        const link = links[sessionId];
        return reply(
          link === undefined
            ? `会话 ${sessionId} 未关联项目。`
            : `会话 ${sessionId} 关联到 ${link.label}（${link.key}），关联于 ${link.linkedAt}。`,
          { sessionId, link: link ?? null },
        );
      }
      if (action === 'clear') {
        const removed = await removeLink(sessionId, linkPath);
        if (session !== undefined && removed) retitle(ctx, session, '', true);
        return reply(removed ? `已解除 ${sessionId} 的项目关联，标题前缀已移除。` : `会话 ${sessionId} 原本没有关联。`);
      }
      if (action !== 'assign') return reply(`未知操作：${action}`);

      const snapshot = await readSnapshot(client, { signal: exec.signal });
      const state = snapshot.state;
      const board = findBoard(state, args.project);
      if (board === undefined) return reply(`找不到项目：${String(args.project ?? '')}。用 kanban_projects 查看可用的 key 或名称。`);

      const link = await setLink(sessionId, { key: board.key, label: board.label }, linkPath);
      let title = '';
      if (session !== undefined && config.titlePrefix !== false) {
        try {
          title = retitle(ctx, session, board.label, false);
        } catch {
          title = '';
        }
      }
      const suffix = title === '' ? '' : `，标题已改为「${title}」`;
      return reply(
        `已把会话 ${sessionId} 关联到 ${board.label}（${board.key}）${suffix}。之后的简报与开发日志都按这个项目走。`,
        { sessionId, link },
      );
    },
  });

  const briefTool = defineKanbanTool({
    name: 'kanban_project_brief',
    description: 'Summarise the project this session belongs to: task counts, in-progress titles, the README head line and the newest development log entries. Use it when starting work to regain project context.',
    parameters: {},
    async run(_args, exec) {
      if (brief === undefined) return reply('当前会话没有关联项目。');
      return brief(exec);
    },
  });

  return [syncTool, assignTool, briefTool];
}
