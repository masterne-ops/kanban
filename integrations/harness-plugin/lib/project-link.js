/**
 * Session → Kanban project links.
 *
 * Harness decides workspace membership from the session's creation-time cwd, so a
 * temporary session cannot be moved into a project group afterwards. A link is a
 * business-level association instead: the session stays wherever it is, but the
 * briefing, the title prefix and the development log all point at one project.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

/** Durable link file. */
export const DEFAULT_LINK_PATH = join(homedir(), '.dsh', 'kanban-session-links.json');

/**
 * Read the link file.
 * @param {string} path - link file path.
 * @returns {Promise<Record<string, {key: string, label: string, linkedAt: string}>>} links by session id.
 */
export async function readLinks(path = DEFAULT_LINK_PATH) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Persist the link file atomically.
 * @param {Record<string, object>} links - links by session id.
 * @param {string} path - link file path.
 */
export async function writeLinks(links, path = DEFAULT_LINK_PATH) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(links, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

/**
 * Attach one session to a project.
 * @param {string} sessionId - session identity.
 * @param {{key: string, label: string}} project - project identity.
 * @param {string} [path] - link file path.
 * @returns {Promise<object>} the stored link.
 */
export async function setLink(sessionId, project, path = DEFAULT_LINK_PATH) {
  const links = await readLinks(path);
  links[sessionId] = { key: project.key, label: project.label, linkedAt: new Date().toISOString() };
  await writeLinks(links, path);
  return links[sessionId];
}

/**
 * Remove one session link.
 * @param {string} sessionId - session identity.
 * @param {string} [path] - link file path.
 * @returns {Promise<boolean>} whether a link was removed.
 */
export async function removeLink(sessionId, path = DEFAULT_LINK_PATH) {
  const links = await readLinks(path);
  if (links[sessionId] === undefined) return false;
  delete links[sessionId];
  await writeLinks(links, path);
  return true;
}

/**
 * Board whose `localPath` exactly equals the session cwd.
 * @param {object[]} boards - Kanban boards from the state snapshot.
 * @param {string} cwd - session working directory.
 * @returns {object|null} matching board.
 */
export function boardForCwd(boards, cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  return (Array.isArray(boards) ? boards : []).find(
    (board) => typeof board?.localPath === 'string' && board.localPath.trim() === cwd,
  ) ?? null;
}

/**
 * Resolve the project a session should report to: explicit link first, then cwd.
 * @param {object} options - resolution options.
 * @param {string} options.sessionId - session identity.
 * @param {string} [options.cwd] - session working directory.
 * @param {object[]} options.boards - boards from the state snapshot.
 * @param {Record<string, object>} options.links - stored links.
 * @returns {{key: string, label: string, via: 'link'|'cwd'}|null} resolved project.
 */
export function resolveProject({ sessionId, cwd, boards, links }) {
  const linked = links?.[sessionId];
  if (linked !== undefined && typeof linked.key === 'string') {
    return { key: linked.key, label: String(linked.label ?? linked.key), via: 'link' };
  }
  const board = boardForCwd(boards, cwd);
  if (board === null) return null;
  return { key: String(board.key), label: String(board.label), via: 'cwd' };
}

/**
 * Render the opening briefing injected into a mapped session.
 * @param {object} input - briefing facts.
 * @param {{key: string, label: string}} input.project - resolved project.
 * @param {object[]} input.tasks - tasks of that project.
 * @param {string} [input.readme] - project README body.
 * @param {string[]} [input.logLines] - newest development log lines, oldest first.
 * @returns {string} briefing text.
 */
export function renderBriefing({ project, tasks, readme = '', logLines = [] }) {
  const rows = Array.isArray(tasks) ? tasks : [];
  const count = (status) => rows.filter((task) => task.status === status).length;
  const doing = rows
    .filter((task) => task.status === 'doing')
    .slice(0, 5)
    .map((task) => `${task.title}${task.due ? `（截止 ${task.due}）` : ''}`);
  const readmeLine = String(readme)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))[0];

  const lines = [
    `看板项目：${project.label}（${project.key}）`,
    `任务：待办 ${count('todo')} / 进行中 ${count('doing')} / 已完成 ${count('done')}`,
  ];
  if (doing.length > 0) lines.push(`进行中：${doing.join('；')}`);
  if (readmeLine) lines.push(`项目 README：${readmeLine.slice(0, 120)}`);
  if (logLines.length > 0) lines.push(`最近日志：${logLines.slice(-3).join(' / ')}`);
  lines.push('需要时用 kanban_* 工具读写这块看板；把本次会话归到该项目用 kanban_assign_project。');
  return `【工作看板】\n${lines.join('\n')}`;
}
