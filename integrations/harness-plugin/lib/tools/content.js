/**
 * README, Inbox, project knowledge base, and export tools.
 */

import { filenameFromDisposition } from '../http.js';
import { readUploadFile, resolvePath, safeFilename, saveBuffer, stampedName, workspaceCwd } from '../files.js';
import {
  clampInt,
  invalid,
  optionalText,
  reply,
  requireId,
  requireProject,
  requireText,
} from '../format.js';
import { defineKanbanTool } from './common.js';

/** Maximum characters of a stored body shown in tool text. */
const PREVIEW_CHARS = 240;

/**
 * Format a Unix second timestamp for display.
 * @param {unknown} seconds - server timestamp.
 * @returns {string} `YYYY-MM-DD HH:MM` or an empty string.
 */
function formatTime(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value * 1000);
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Collapse and truncate a body for inline display.
 * @param {unknown} value - body text.
 * @returns {string} preview.
 */
function preview(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

/**
 * Render one Inbox or knowledge item line.
 * @param {object} item - stored item.
 * @param {number} index - 1-based position.
 * @returns {string} multi-line entry.
 */
function itemLine(item, index) {
  const flags = [];
  if (item.archived) flags.push('已归档');
  if (item.archive_project) flags.push(`归档到 ${item.archive_project}`);
  const meta = [
    formatTime(item.created),
    item.kind,
    item.filename ? `${item.filename}（${item.size} 字节）` : '',
    item.index_status ? `索引 ${item.index_status}` : '',
    ...flags,
  ].filter(Boolean);
  const lines = [`${index}. ${item.title || item.url || item.id}（${item.id}）· ${meta.join(' · ')}`];
  const body = preview(item.content || item.url || item.ocr_text || '');
  if (body !== '') lines.push(`   ${body}`);
  return lines.join('\n');
}

/**
 * Register the project README tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function readmeTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_readme',
    description: 'Read or replace a project README. A replacement overwrites the complete document and uses the README own version for conflict detection; pass an empty string deliberately to clear it.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['get', 'set'],
        description: 'Operation to perform.',
      },
      project: { type: 'string', required: true, description: 'Project key (p-…).' },
      content: { type: 'string', description: 'Complete new README content. Required by set; an empty string clears the README.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');
      const project = requireProject(args.project);

      if (action === 'get') {
        const document = await client.getReadme(project, { signal: exec.signal });
        const content = typeof document?.content === 'string' ? document.content : '';
        const version = Number(document?.version ?? 0);
        const text = content === ''
          ? `项目 ${project} 的 README 为空（版本 ${version}）。`
          : `项目 ${project} 的 README（版本 ${version}，${content.length} 字）：\n\n${content}`;
        return reply(text.slice(0, 60_000), { project, version, content, length: content.length });
      }

      if (action === 'set') {
        if (args.content === undefined) throw invalid('set 需要提供 content；空字符串表示明确清空');
        const content = String(args.content);
        if (content.length > 100_000) throw invalid('README 内容不能超过 100000 字');
        const current = await client.getReadme(project, { signal: exec.signal });
        const version = Number(current?.version ?? 0);
        const updated = await client.setReadme(project, content, version, { signal: exec.signal });
        return reply(
          `已保存项目 ${project} 的 README（${content.length} 字），README 版本 ${updated?.version ?? version + 1}。`,
          { project, version: updated?.version ?? version + 1, length: content.length },
        );
      }

      throw invalid(`不支持的 README 操作：${action}`);
    },
  });
}

/**
 * Register the personal Inbox tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function inboxTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_inbox',
    description: 'Personal Inbox: list or search items, deliver text or a link, upload a workspace file, download an attachment, archive an item into a project knowledge base, restore, or delete. Delivery is idempotent per requestId; deletion requires confirm=true.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'search', 'add', 'upload', 'download', 'archive', 'unarchive', 'delete', 'status'],
        description: 'Operation to perform.',
      },
      q: { type: 'string', description: 'Search text, at most 500 characters. Empty means browse.' },
      mode: { type: 'string', enum: ['keyword', 'semantic'], description: 'Search mode; semantic search falls back to keyword with a warning when unavailable.' },
      archived: { type: 'boolean', description: 'List only archived items.' },
      offset: { type: 'integer', description: 'Paging offset; the server returns up to 100 items per page.' },
      text: { type: 'string', description: 'Text to deliver to the Inbox. Required by add unless url is given.' },
      url: { type: 'string', description: 'Full http(s) link to deliver.' },
      title: { type: 'string', description: 'Optional title for the delivered item.' },
      sourceUrl: { type: 'string', description: 'Optional full source URL recorded with the delivery.' },
      requestId: { type: 'string', description: 'Stable delivery id used for idempotent retries. Reuse it when retrying the same content.' },
      filePath: { type: 'string', description: 'Workspace path of the file to upload (1 byte–25 MB).' },
      id: { type: 'string', description: 'Inbox item id. Required by download, archive, unarchive, and delete.' },
      project: { type: 'string', description: 'Target project key for archive.' },
      destPath: { type: 'string', description: 'Optional workspace destination for download.' },
      confirm: { type: 'boolean', description: 'Must be true to permanently delete an item.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');

      if (action === 'list' || action === 'search') {
        const q = optionalText(args.q, '搜索内容', 500);
        if (action === 'search' && q === '') throw invalid('search 需要提供 q');
        const mode = args.mode === 'semantic' ? 'semantic' : 'keyword';
        const offset = clampInt(args.offset, 0, 0, 1_000_000);
        const page = await client.listPersonalInbox(
          { q: q === '' ? undefined : q, mode, archived: args.archived === true, offset },
          { signal: exec.signal },
        );
        const items = Array.isArray(page?.items) ? page.items : [];
        const lines = [];
        if (items.length === 0) {
          lines.push(q === '' ? '个人 Inbox 没有内容。' : `没有匹配「${q}」的内容。`);
        } else {
          lines.push(`个人 Inbox 共 ${page?.total ?? items.length} 条，本页 ${items.length} 条（offset ${offset}）：`);
          items.forEach((item, index) => lines.push(itemLine(item, index + 1)));
          if (page?.more === true) lines.push(`还有更多结果，下一页 offset=${offset + 100}。`);
        }
        if (page?.pending > 0) lines.push(`后台索引待处理 ${page.pending} 条，不影响已经投递的内容。`);
        return reply(lines.join('\n'), {
          total: page?.total ?? items.length,
          more: page?.more === true,
          offset,
          pending: page?.pending ?? 0,
          warning: page?.warning ?? '',
          items,
        }, page?.warning);
      }

      if (action === 'add') {
        const text = args.text === undefined ? '' : String(args.text);
        const url = optionalText(args.url, '链接', 2_000);
        if (text === '' && url === '') throw invalid('text 和 url 至少提供一个');
        if (text.length > 100_000) throw invalid('text 不能超过 100000 字');
        if (url !== '' && !/^https?:\/\/[^\s]+$/i.test(url)) throw invalid('链接必须是完整的 http 或 https 地址');
        const title = optionalText(args.title, '标题', 200);
        const payload = {
          request_id: optionalText(args.requestId, '请求编号', 128) || `harness-${crypto.randomUUID()}`,
          source: 'deepseek-harness',
        };
        if (text !== '') payload.text = text;
        if (url !== '') payload.url = url;
        if (title !== '') payload.title = title;
        const sourceUrl = optionalText(args.sourceUrl, '来源链接', 2_000);
        if (sourceUrl !== '') payload.source_url = sourceUrl;

        const result = await client.addToPersonalInbox(payload, { signal: exec.signal });
        const duplicate = result?.duplicate === true;
        return reply(
          `${duplicate ? '该内容已经投递过' : '已投递到个人 Inbox'}（编号 ${payload.request_id}，条目 ${result?.id ?? '未知'}）。后台索引稍后完成。`,
          { requestId: payload.request_id, id: result?.id, duplicate, httpStatus: result?.httpStatus },
        );
      }

      if (action === 'upload') {
        const cwd = workspaceCwd(exec);
        const file = await readUploadFile(args.filePath, cwd);
        const payload = {
          data: file.data,
          filename: file.filename,
          requestId: optionalText(args.requestId, '请求编号', 128) || `harness-${crypto.randomUUID()}`,
          sourceUrl: optionalText(args.sourceUrl, '来源链接', 2_000),
        };
        const result = await client.uploadPersonalInbox(payload, { signal: exec.signal });
        return reply(
          `${result?.duplicate === true ? '该文件已经投递过' : '已上传到个人 Inbox'}：${file.filename}（${file.data.length} 字节，编号 ${payload.requestId}）。`,
          { requestId: payload.requestId, id: result?.id, filename: file.filename, size: file.data.length, duplicate: result?.duplicate === true },
        );
      }

      if (action === 'download') {
        const id = requireId(args.id, 'Inbox 条目 id');
        const download = await client.downloadPersonalInbox(id, { signal: exec.signal });
        const cwd = workspaceCwd(exec);
        const suggested = filenameFromDisposition(download.headers.get('content-disposition') ?? '') || safeFilename(`${id}.bin`);
        const target = resolvePath(args.destPath !== undefined ? String(args.destPath) : suggested, cwd);
        await saveBuffer(target, download.buffer);
        return reply(`已下载 Inbox 附件到 ${target}（${download.buffer.length} 字节）。`, { id, path: target, size: download.buffer.length });
      }

      if (action === 'archive') {
        const id = requireId(args.id, 'Inbox 条目 id');
        const project = requireProject(args.project);
        await client.archivePersonalInbox({ id, archived: true, project }, { signal: exec.signal });
        return reply(`已将 Inbox 条目 ${id} 归档到项目 ${project} 的知识库（个人条目与附件保留副本）。`, { id, project, archived: true });
      }

      if (action === 'unarchive') {
        const id = requireId(args.id, 'Inbox 条目 id');
        await client.archivePersonalInbox({ id, archived: false }, { signal: exec.signal });
        return reply(`已恢复 Inbox 条目 ${id}；项目知识库中的副本仍然保留。`, { id, archived: false });
      }

      if (action === 'delete') {
        const id = requireId(args.id, 'Inbox 条目 id');
        if (args.confirm !== true) throw invalid('删除个人 Inbox 条目需要传入 confirm=true');
        await client.deletePersonalInbox(id, { signal: exec.signal });
        return reply(`已永久删除个人 Inbox 条目 ${id} 及其个人附件；项目知识库副本保留。`, { id, deleted: true });
      }

      if (action === 'status') {
        const status = await client.personalInboxStatus({ signal: exec.signal });
        return reply(`个人 Inbox 索引版本：${status?.revision ?? '未知'}。`, { revision: status?.revision });
      }

      throw invalid(`不支持的 Inbox 操作：${action}`);
    },
  });
}

/**
 * Register the project knowledge base tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function knowledgeTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_knowledge',
    description: 'Project knowledge base (`/api/inbox`): list items, add a note or link, upload a workspace file, download an attachment, archive or restore an item, or export the whole base as a ZIP. There is no permanent delete for project knowledge.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'add_note', 'add_link', 'upload', 'download', 'archive', 'restore', 'export'],
        description: 'Operation to perform.',
      },
      project: { type: 'string', description: 'Project key (p-…). Required except for download/archive/restore.' },
      id: { type: 'string', description: 'Knowledge item id. Required by download, archive, and restore.' },
      title: { type: 'string', description: 'Item title, at most 200 characters.' },
      content: { type: 'string', description: 'Note body or link URL, at most 20000 characters.' },
      url: { type: 'string', description: 'Full http(s) link for add_link.' },
      filePath: { type: 'string', description: 'Workspace path of the file to upload (1 byte–25 MB).' },
      archived: { type: 'boolean', description: 'List only archived items.' },
      offset: { type: 'integer', description: 'Paging offset; up to 100 items per page.' },
      destPath: { type: 'string', description: 'Optional workspace destination for download or export.' },
    },
    async run(args, exec) {
      const action = String(args.action ?? '');

      if (action === 'list') {
        const project = requireProject(args.project);
        const offset = clampInt(args.offset, 0, 0, 1_000_000);
        const page = await client.listProjectInbox(project, { archived: args.archived === true, offset }, { signal: exec.signal });
        const items = Array.isArray(page?.items) ? page.items : [];
        const lines = items.length === 0
          ? [`项目 ${project} 的知识库没有内容。`]
          : [`项目 ${project} 知识库本页 ${items.length} 条（offset ${offset}）：`, ...items.map((item, index) => itemLine(item, index + 1))];
        if (page?.more === true) lines.push(`还有更多结果，下一页 offset=${offset + 100}。`);
        return reply(lines.join('\n'), { project, offset, more: page?.more === true, items });
      }

      if (action === 'add_note' || action === 'add_link') {
        const project = requireProject(args.project);
        let content = String(args.content ?? '').trim();
        if (action === 'add_link') {
          const url = optionalText(args.url, '链接', 2_000);
          if (url === '') throw invalid('add_link 需要提供 url');
          if (!/^https?:\/\/[^\s]+$/i.test(url)) throw invalid('链接必须是完整的 http 或 https 地址');
          content = url;
        }
        if (content === '') throw invalid('content 不能为空');
        if (content.length > 20_000) throw invalid('content 不能超过 20000 字');
        const title = optionalText(args.title, '标题', 200);
        await client.addToProjectInbox(
          { project, kind: action === 'add_link' ? 'link' : 'note', title, content },
          { signal: exec.signal },
        );
        return reply(`已添加到项目 ${project} 的知识库（${action === 'add_link' ? '链接' : '备注'}）。服务器只返回成功标志，可用 list 确认。`, { project, kind: action === 'add_link' ? 'link' : 'note' });
      }

      if (action === 'upload') {
        const project = requireProject(args.project);
        const cwd = workspaceCwd(exec);
        const file = await readUploadFile(args.filePath, cwd);
        await client.uploadProjectInbox(
          project,
          { data: file.data, filename: file.filename, requestId: `harness-${crypto.randomUUID()}` },
          { signal: exec.signal },
        );
        return reply(`已上传 ${file.filename}（${file.data.length} 字节）到项目 ${project} 的知识库。`, {
          project, filename: file.filename, size: file.data.length,
        });
      }

      if (action === 'download') {
        const id = requireId(args.id, '知识库条目 id');
        const download = await client.downloadProjectInbox(id, { signal: exec.signal });
        const cwd = workspaceCwd(exec);
        const suggested = filenameFromDisposition(download.headers.get('content-disposition') ?? '') || safeFilename(`${id}.bin`);
        const target = resolvePath(args.destPath !== undefined ? String(args.destPath) : suggested, cwd);
        await saveBuffer(target, download.buffer);
        return reply(`已下载知识库附件到 ${target}（${download.buffer.length} 字节）。`, { id, path: target, size: download.buffer.length });
      }

      if (action === 'archive' || action === 'restore') {
        const id = requireId(args.id, '知识库条目 id');
        const archived = action === 'archive';
        await client.archiveProjectInbox(id, archived, { signal: exec.signal });
        return reply(`${archived ? '已归档' : '已恢复'}知识库条目 ${id}。`, { id, archived });
      }

      if (action === 'export') {
        const project = requireProject(args.project);
        const download = await client.exportProjectInbox(project, { signal: exec.signal });
        const cwd = workspaceCwd(exec);
        const target = resolvePath(
          args.destPath !== undefined ? String(args.destPath) : stampedName(`kanban-project-${project}`, '.zip'),
          cwd,
        );
        await saveBuffer(target, download.buffer);
        return reply(`已导出项目 ${project} 的知识库 ZIP 到 ${target}（${download.buffer.length} 字节）。`, {
          project, path: target, size: download.buffer.length,
        });
      }

      throw invalid(`不支持的知识库操作：${action}`);
    },
  });
}

/**
 * Register the export tool.
 * @param {object} deps - `{ client, config }`.
 * @returns {object} tool definition.
 */
export function exportTool({ client, config }) {
  return defineKanbanTool({
    name: 'kanban_export',
    description: 'Download the board JSON export (the server `/api/export` document) into the session workspace. Use it for backups before risky edits. It does not import data.',
    parameters: {
      destPath: { type: 'string', description: 'Optional workspace destination path; defaults to a timestamped filename.' },
      includeState: { type: 'boolean', description: 'Include the full state JSON in the tool result data (can be large).' },
    },
    async run(args, exec) {
      const state = await client.exportState({ signal: exec.signal });
      const cwd = workspaceCwd(exec);
      const body = Buffer.from(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      const target = resolvePath(
        args.destPath !== undefined ? String(args.destPath) : stampedName('kanban-export', '.json'),
        cwd,
      );
      await saveBuffer(target, body);
      const tasks = Array.isArray(state?.tasks) ? state.tasks.length : 0;
      const boards = Array.isArray(state?.boards) ? state.boards.length : 0;
      return reply(`已导出看板 JSON 到 ${target}（${boards} 个项目，${tasks} 个任务，${body.length} 字节）。`, {
        path: target,
        boards,
        tasks,
        size: body.length,
        ...(args.includeState === true ? { state } : {}),
      });
    },
  });
}
