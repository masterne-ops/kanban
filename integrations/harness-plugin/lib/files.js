/**
 * Workspace file access for Inbox uploads and attachments.
 *
 * Uploads read the raw bytes of a workspace file; downloads write the server
 * response back into the session workspace.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

import { invalid } from './format.js';

/** Server limit for one uploaded file. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Resolve the session workspace directory.
 * @param {object} exec - tool execution context.
 * @returns {string} absolute directory.
 */
export function workspaceCwd(exec) {
  const cwd = exec?.agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd();
}

/**
 * Resolve a user-supplied path against the workspace.
 * @param {string} filePath - relative or absolute path.
 * @param {string} cwd - workspace directory.
 * @returns {string} absolute path.
 */
export function resolvePath(filePath, cwd) {
  const text = String(filePath ?? '').trim();
  if (text === '') throw invalid('文件路径不能为空');
  return isAbsolute(text) ? text : resolve(cwd, text);
}

/**
 * Read a workspace file for upload and enforce the server size window.
 * @param {string} filePath - path to read.
 * @param {string} cwd - workspace directory.
 * @returns {Promise<{ data: Buffer, filename: string, path: string }>} file payload.
 */
export async function readUploadFile(filePath, cwd) {
  const target = resolvePath(filePath, cwd);
  const data = await readFile(target).catch((error) => {
    throw invalid(`读取文件失败：${target}（${error.code ?? 'ERROR'}）`, 'FILE');
  });
  if (data.length < 1) throw invalid(`文件为空，不能上传：${target}`);
  if (data.length > MAX_UPLOAD_BYTES) throw invalid('单个文件须小于 25MB');
  const filename = target.split(sep).pop() ?? 'upload.bin';
  return { data, filename, path: target };
}

/**
 * Write binary content into the workspace, creating parent directories.
 * @param {string} targetPath - destination path.
 * @param {Buffer} data - binary content.
 * @returns {Promise<string>} absolute destination path.
 */
export async function saveBuffer(targetPath, data) {
  const target = targetPath;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
  return target;
}

/**
 * Build a timestamped default filename.
 * @param {string} prefix - filename prefix.
 * @param {string} extension - extension including the dot.
 * @returns {string} filename.
 */
export function stampedName(prefix, extension) {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${prefix}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${extension}`;
}

/**
 * Sanitize a server-provided attachment name for local storage.
 * @param {string} name - original filename.
 * @returns {string} safe basename.
 */
export function safeFilename(name) {
  const base = String(name ?? '').split(/[/\\]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'attachment.bin' : cleaned;
}
