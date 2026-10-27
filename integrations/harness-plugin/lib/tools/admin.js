/**
 * Optional administrator tool.
 *
 * Password creation and reset stay out of the model surface on purpose: a
 * password typed into a tool argument would be logged in the session. Use the
 * Kanban web UI for those actions.
 */

import { invalid, reply, requireText } from '../format.js';
import { defineKanbanTool } from './common.js';

/**
 * Register the account administration tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function accountsTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_accounts',
    description: 'Administrator only: list Kanban accounts and enable or disable one. Creating accounts and resetting passwords are intentionally not exposed here; use the Kanban web UI so no password is written into the session.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'enable', 'disable'],
        description: 'Operation to perform.',
      },
      username: { type: 'string', description: 'Account name. Required by enable and disable.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');
      const me = await client.me({ signal: exec.signal });
      if (!me.isAdmin) throw invalid('当前账号不是管理员，不能管理账号。', 'FORBIDDEN');

      if (action === 'list') {
        const result = await client.listAccounts({ signal: exec.signal });
        const users = Array.isArray(result?.users) ? result.users : [];
        const lines = users.map((user) => `- ${user.username}${user.is_admin ? '（管理员）' : ''} · ${user.enabled ? '启用' : '已停用'}`);
        return reply([`共 ${users.length} 个账号：`, ...lines].join('\n'), { users });
      }

      if (action === 'enable' || action === 'disable') {
        const username = requireText(args.username, '账号名', 40);
        await client.updateAccount({ action, username }, { signal: exec.signal });
        const note = action === 'disable' ? '该账号现有会话与投递令牌已失效。' : '';
        return reply(`已${action === 'enable' ? '启用' : '停用'}账号 ${username}。${note}`, { username, action });
      }

      throw invalid(`不支持的账号操作：${action}`);
    },
  });
}
