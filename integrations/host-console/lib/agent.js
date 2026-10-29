/**
 * Cloud-agent transport.
 *
 * An agent host is a machine we cannot ssh into: the work happens in a managed
 * sandbox behind Google's API, and the only way out of this network is the relay
 * host, which runs a fixed-purpose runner (`gagent`). This module speaks that
 * contract: one JSON request on stdin, one JSON answer on stdout.
 *
 * Nothing here takes a URL, a header or a shell string from the caller: the
 * operation name picks the call, and ids/paths are validated.
 */

import { spawn } from 'node:child_process';

/** Default relay target. */
export const DEFAULT_RELAY = 'root@47.79.34.129';

/** Default identity used for the forced-command key. */
export const DEFAULT_IDENTITY = '~/.ssh/id_ed25519_gagent';

/** Largest answer we accept from the relay. */
const MAX_ANSWER = 12 * 1024 * 1024;

/** Resource ids the API hands out. */
const ID_RE = /^[A-Za-z0-9_-]{1,120}$/u;

/** A plain relative path inside the sandbox. */
const PATH_RE = /^[A-Za-z0-9._/-]{0,200}$/u;

/**
 * One reason the transport refused to send a request.
 */
export class AgentError extends Error {
  /**
   * @param {string} message - user-facing message.
   * @param {object} [options] - structured details.
   * @param {string} [options.code] - stable machine code.
   * @param {number} [options.status] - HTTP status when one applies.
   */
  constructor(message, { code = 'ERROR', status = 0 } = {}) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Whether an id looks like an API resource id.
 * @param {unknown} value - candidate id.
 * @returns {boolean} whether it may travel.
 */
export function validId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

/**
 * Whether a path may travel to the sandbox file API.
 * @param {unknown} value - candidate path.
 * @returns {boolean} whether it may travel.
 */
export function validPath(value) {
  return typeof value === 'string' && PATH_RE.test(value.trim().replace(/^\/+/u, ''));
}

/**
 * Run one gagent request over ssh.
 *
 * Injectable so tests never open a socket: `run(argv, stdin, options)`.
 *
 * @param {object} options - call options.
 * @param {object} options.request - the JSON body (without `key`).
 * @param {string} options.key - the API key, sent on stdin and nowhere else.
 * @param {string} [options.relay] - ssh target.
 * @param {string} [options.identity] - private key path.
 * @param {number} [options.timeoutMs] - deadline.
 * @param {(argv: string[], stdin: string, options: object) => Promise<string>} [options.run] - runner.
 * @returns {Promise<object>} the parsed answer.
 */
export async function callAgent({ request, key, relay = DEFAULT_RELAY, identity = DEFAULT_IDENTITY, timeoutMs = 150_000, run }) {
  if (typeof key !== 'string' || key === '') {
    throw new AgentError('没有找到 GEMINI_API_KEY，无法调用云端 agent。', { code: 'CONFIG', status: 503 });
  }
  const body = JSON.stringify({ ...request, key });
  const argv = [
    'ssh', '-T',
    '-i', identity,
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'IdentitiesOnly=yes',
    relay,
  ];
  const runner = typeof run === 'function' ? run : runSsh;
  const stdout = await runner(argv, body, { timeoutMs });
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new AgentError('中转机返回的不是 JSON（检查 gagent 是否安装）。', { code: 'BAD_ANSWER', status: 502 });
  }
  if (parsed?.ok === false) {
    throw new AgentError(String(parsed.error ?? '云端 agent 调用失败').slice(0, 600), {
      code: String(parsed.code ?? 'AGENT_FAILED'),
      status: String(parsed.code ?? '').startsWith('HTTP_4') ? 502 : 502,
    });
  }
  return parsed;
}

/**
 * The default runner: `ssh` with the request on stdin.
 * @param {string[]} argv - ssh arguments.
 * @param {string} stdin - the JSON request.
 * @param {object} options - `{timeoutMs}`.
 * @returns {Promise<string>} stdout.
 */
function runSsh(argv, stdin, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > MAX_ANSWER) {
        killed = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new AgentError(`无法启动 ssh：${error.message}`, { code: 'TRANSPORT' }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) {
        reject(new AgentError('调用云端 agent 超时或被截断。', { code: 'TIMEOUT' }));
        return;
      }
      if (code !== 0 && out.trim() === '') {
        reject(new AgentError(`ssh 失败（退出码 ${code}）：${err.trim().slice(0, 300)}`, { code: 'TRANSPORT' }));
        return;
      }
      resolve(out);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin, 'utf8');
  });
}

/**
 * Read the reachable model count and confirm the key works.
 * @param {object} options - call options.
 * @returns {Promise<{ok: boolean, models: number, agent: string}>} probe facts.
 */
export async function probeAgent(options) {
  const answer = await callAgent({ ...options, request: { op: 'ping' } });
  const models = Array.isArray(answer?.response?.models) ? answer.response.models.length : 0;
  return { ok: true, models, agent: String(options.agentId ?? '') };
}

/**
 * Submit one task to a managed agent.
 *
 * @param {object} options - call options plus the work.
 * @param {string} options.agentId - agent id such as `antigravity-preview-09-2026`.
 * @param {string} options.input - the prompt.
 * @param {string} [options.environmentId] - reuse a sandbox (files persist).
 * @param {object} [options.network] - optional network rules.
 * @returns {Promise<{interactionId: string, environmentId: string, status: string}>} the job handle.
 */
export async function submitTask({ agentId, input, environmentId, network, ...options }) {
  if (typeof agentId !== 'string' || agentId === '') {
    throw new AgentError('这台 agent 主机没有配置 agentId。', { code: 'CONFIG', status: 400 });
  }
  if (typeof input !== 'string' || input.trim() === '') {
    throw new AgentError('任务内容为空。', { code: 'BAD_REQUEST', status: 400 });
  }
  const environment = environmentId !== undefined && validId(environmentId)
    ? environmentId
    : network !== undefined ? { type: 'remote', network } : { type: 'remote' };
  const answer = await callAgent({
    ...options,
    request: {
      op: 'create',
      body: {
        agent: agentId,
        input: [{ type: 'text', text: input }],
        environment,
        background: true,
      },
    },
  });
  const response = answer?.response ?? {};
  if (!validId(response.id)) throw new AgentError('云端没有返回 interaction id。', { code: 'BAD_ANSWER', status: 502 });
  return {
    interactionId: response.id,
    environmentId: String(response.environment_id ?? ''),
    status: String(response.status ?? 'submitted'),
  };
}

/**
 * Read one interaction's current state.
 * @param {object} options - call options plus `interactionId`.
 * @returns {Promise<object>} status, output text and usage.
 */
export async function pollTask({ interactionId, ...options }) {
  if (!validId(interactionId)) throw new AgentError('interaction id 不合法。', { code: 'BAD_ID', status: 400 });
  const answer = await callAgent({ ...options, request: { op: 'get', id: interactionId } });
  const response = answer?.response ?? {};
  return {
    status: String(response.status ?? 'unknown'),
    outputText: typeof response.output_text === 'string' ? response.output_text : '',
    usage: response.usage ?? {},
    environmentId: String(response.environment_id ?? ''),
  };
}

/**
 * List one directory inside a sandbox.
 * @param {object} options - call options plus `environmentId` and optional `path`.
 * @returns {Promise<object[]>} entries.
 */
export async function listArtifacts({ environmentId, path = 'workspace', ...options }) {
  if (!validId(environmentId)) throw new AgentError('environment id 不合法。', { code: 'BAD_ID', status: 400 });
  const clean = String(path).trim().replace(/^\/+/u, '');
  if (clean !== '' && !validPath(clean)) throw new AgentError('路径不合法。', { code: 'BAD_PATH', status: 400 });
  const answer = await callAgent({
    ...options,
    request: { op: 'files', id: environmentId, ...(clean === '' ? {} : { path: clean }) },
  });
  return Array.isArray(answer?.response?.files) ? answer.response.files : [];
}

/**
 * Download one file from a sandbox.
 * @param {object} options - call options plus `environmentId` and `path`.
 * @returns {Promise<{path: string, bytes: Buffer}>} the file.
 */
export async function fetchArtifact({ environmentId, path, ...options }) {
  if (!validId(environmentId)) throw new AgentError('environment id 不合法。', { code: 'BAD_ID', status: 400 });
  const clean = String(path ?? '').trim().replace(/^\/+/u, '');
  if (!validPath(clean) || clean === '') throw new AgentError('需要一个相对文件路径。', { code: 'BAD_PATH', status: 400 });
  const answer = await callAgent({ ...options, request: { op: 'download', id: environmentId, path: clean } });
  if (typeof answer?.base64 !== 'string') throw new AgentError('下载没有返回内容。', { code: 'BAD_ANSWER', status: 502 });
  return { path: clean, bytes: Buffer.from(answer.base64, 'base64') };
}

/**
 * Destroy one sandbox. Files in it are lost.
 * @param {object} options - call options plus `environmentId`.
 * @returns {Promise<{ok: boolean}>} the outcome.
 */
export async function dropSandbox({ environmentId, ...options }) {
  if (!validId(environmentId)) throw new AgentError('environment id 不合法。', { code: 'BAD_ID', status: 400 });
  await callAgent({ ...options, request: { op: 'delete-env', id: environmentId } });
  return { ok: true };
}
