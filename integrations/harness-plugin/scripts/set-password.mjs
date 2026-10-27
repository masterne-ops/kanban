#!/usr/bin/env node
/**
 * Store the Kanban account password in the Harness credential store.
 *
 * The password is read from a hidden terminal prompt (or stdin) and written as a
 * credential reference; it never appears in this script's output. Run it once per
 * profile that should reach the board:
 *
 *   node scripts/set-password.mjs
 *   node scripts/set-password.mjs --ref KANBAN_PASSWORD --file /path/to/.credentials.yaml
 *
 * The default target is ~/.dsh/.credentials.yaml, the store the local profile
 * composition already loads.
 */

import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Read the password without echoing it.
 * @param {string} prompt - prompt text.
 * @returns {Promise<string>} entered text.
 */
function promptHidden(prompt) {
  return new Promise((resolve, reject) => {
    const muted = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
    process.stdout.write(prompt);
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('已取消'));
    });
  });
}

/**
 * Read every line from stdin.
 * @returns {Promise<string>} trimmed first line.
 */
async function readStdinLine() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.split('\n')[0].trim();
}

/**
 * Quote a value as a YAML double-quoted scalar.
 * @param {string} value - raw secret.
 * @returns {string} quoted scalar.
 */
function yamlScalar(value) {
  return JSON.stringify(value);
}

/**
 * Set or remove one reference inside the version-1 credentials document.
 * @param {string} text - current document.
 * @param {string} ref - reference name.
 * @param {string|null} value - secret, or null to remove the reference.
 * @returns {string} updated document.
 */
function updateDocument(text, ref, value) {
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  const entry = `  ${ref}: ${value === null ? '' : yamlScalar(value)}`;

  const refsIndex = lines.findIndex((line) => /^refs:\s*(#.*)?$/.test(line));
  if (refsIndex === -1) {
    if (value === null) return `${lines.join('\n')}\n`;
    const versionIndex = lines.findIndex((line) => /^version:/.test(line));
    const block = ['refs:', entry];
    if (versionIndex === -1) lines.unshift('version: 1', ...block);
    else lines.splice(versionIndex + 1, 0, ...block);
    return `${lines.join('\n')}\n`;
  }

  let blockEnd = lines.length;
  for (let index = refsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() !== '' && !line.startsWith(' ') && !line.startsWith('\t')) {
      blockEnd = index;
      break;
    }
  }

  const entryPattern = new RegExp(`^\\s+${ref}:`);
  const existing = lines.findIndex((line, index) => index > refsIndex && index < blockEnd && entryPattern.test(line));
  if (value === null) {
    if (existing !== -1) lines.splice(existing, 1);
  } else if (existing !== -1) {
    lines[existing] = entry;
  } else {
    let insertAt = blockEnd;
    while (insertAt > refsIndex + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
    lines.splice(insertAt, 0, entry);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Parse simple `--key value` flags.
 * @param {string[]} argv - arguments.
 * @returns {Record<string, string|boolean>} flags.
 */
function parseArgs(argv) {
  const flags = { delete: false, stdin: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--delete') flags.delete = true;
    else if (arg === '--stdin') flags.stdin = true;
    else if (arg === '--file') flags.file = argv[++index];
    else if (arg === '--ref') flags.ref = argv[++index];
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return flags;
}

const flags = parseArgs(process.argv.slice(2));
if (flags.help === true) {
  process.stdout.write('用法：node scripts/set-password.mjs [--file <credentials.yaml>] [--ref KANBAN_PASSWORD] [--stdin | --delete]\n');
  process.exit(0);
}

const ref = String(flags.ref ?? 'KANBAN_PASSWORD');
if (!REF_PATTERN.test(ref)) {
  process.stderr.write(`凭据名不合法：${ref}（需匹配 ${REF_PATTERN}）\n`);
  process.exit(2);
}
const file = String(flags.file ?? process.env.DSH_CREDENTIALS_FILE ?? join(homedir(), '.dsh', '.credentials.yaml'));

let password = null;
if (flags.delete !== true) {
  if (flags.stdin === true) {
    password = await readStdinLine();
  } else if (process.stdin.isTTY) {
    const first = await promptHidden(`请输入 ${ref}（输入不显示）：`);
    const second = await promptHidden('请再输入一次确认：');
    if (first !== second) {
      process.stderr.write('两次输入不一致，未保存。\n');
      process.exit(2);
    }
    password = first;
  } else {
    process.stderr.write('没有交互式终端，请通过 --stdin 传入密码，或直接在终端中运行本脚本。\n');
    process.exit(2);
  }
  if (password === '') {
    process.stderr.write('密码为空，未保存。\n');
    process.exit(2);
  }
}

const current = await readFile(file, 'utf8').catch((error) => {
  if (error.code === 'ENOENT') return '';
  throw error;
});
const next = updateDocument(current, ref, flags.delete === true ? null : password);
if (next === current) {
  process.stdout.write(`${ref} 未变化。\n`);
  process.exit(0);
}

const temporary = `${file}.tmp-${process.pid}`;
await writeFile(temporary, next, { mode: 0o600 });
await chmod(temporary, 0o600);
await rename(temporary, file);

process.stdout.write(
  flags.delete === true
    ? `已从 ${file} 删除 ${ref}。\n`
    : `已保存 ${ref} 到 ${file}（值不会显示）。重启 Harness 后生效。\n`,
);
