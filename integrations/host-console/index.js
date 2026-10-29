/**
 * Host console — Host half.
 *
 * The browser never touches the board's cookies or `~/.ssh`: this half owns the
 * Kanban session and the SSH probe, and exposes four same-origin routes:
 *
 *   GET  /host-console/api/overview   read model: hosts, assignments, queue
 *   POST /host-console/api/host       cluster membership, capability/action grants
 *   POST /host-console/api/probe      read-only SSH capability probe
 *   POST /host-console/api/assign     write one task's dispatch target
 *
 * Nothing here runs a user-supplied command: `probe` is one fixed command per
 * shell family, and every other action only edits board documents.
 */

import { appendFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { ConsoleError, KanbanApi, normalizeBaseUrl } from './lib/api.js';
import { AgentError, fetchArtifact, listArtifacts, pollTask, probeAgent, submitTask, dropSandbox } from './lib/agent.js';
import { applyPoll, jobsForHost, readJobs, recordJob, runsToday, writeJobs } from './lib/jobs.js';
import { CAPABILITIES, CAPABILITY_LABELS, isAgentHost, load, plan, requirements } from './lib/plan.js';
import { effectiveShell, probeHost, validSshCommand } from './lib/probe.js';

/** Stable Loader identity. */
export const name = 'host-console';

/** Route prefix this half owns; the bundle hardcodes the same value. */
export const ROUTE_PREFIX = '/host-console';

/** Read-model path. */
export const OVERVIEW_PATH = `${ROUTE_PREFIX}/api/overview`;

/** Host write path. */
export const HOST_PATH = `${ROUTE_PREFIX}/api/host`;

/** Probe path. */
export const PROBE_PATH = `${ROUTE_PREFIX}/api/probe`;

/** Assignment path. */
export const ASSIGN_PATH = `${ROUTE_PREFIX}/api/assign`;

/** Capability-tagging path for a task. */
export const TAG_PATH = `${ROUTE_PREFIX}/api/tag`;

/** Cloud-agent operations: probe / submit / poll / artifacts / download / drop. */
export const AGENT_PATH = `${ROUTE_PREFIX}/api/agent`;

/** Default credential reference. */
const DEFAULT_PASSWORD_REF = 'KANBAN_PASSWORD';

/** Credential reference holding the Gemini API key for cloud-agent calls. */
const DEFAULT_AGENT_KEY_REF = 'GEMINI_API_KEY';

/** Largest accepted request body. */
const MAX_BODY = 64 * 1024;

/**
 * Resolve one service from the Host context, tolerating both accessor styles.
 * @param {object} ctx - plugin context.
 * @param {string} name - service name.
 * @returns {object|undefined} the service when reachable.
 */
function resolveService(ctx, name) {
  const attempts = [];
  if (typeof ctx.get === 'function') attempts.push(() => ctx.get(name, false), () => ctx.get(name));
  if (ctx.reflect !== undefined && typeof ctx.reflect.get === 'function') {
    attempts.push(() => ctx.reflect.get(name, false), () => ctx.reflect.get(name));
  }
  for (const attempt of attempts) {
    try {
      const hit = attempt();
      if (hit !== undefined) return hit;
    } catch {
      /* try the next accessor */
    }
  }
  return undefined;
}

/**
 * Resolve the board password, preferring the Harness credential store.
 * @param {object} ctx - plugin context.
 * @param {object} config - plugin configuration.
 * @returns {Promise<string>} the password, or an empty string.
 */
async function resolvePassword(ctx, config) {
  if (typeof config.password === 'string' && config.password !== '') return config.password;
  const ref = String(config.passwordRef ?? '').trim() || DEFAULT_PASSWORD_REF;
  const credentials = resolveService(ctx, 'credentials');
  if (credentials === undefined) return '';
  try {
    const hit = await credentials.resolve(ref);
    return typeof hit?.value === 'string' ? hit.value : '';
  } catch {
    return '';
  }
}

/**
 * Append one line to the boot log when `debug` is on.
 * @param {object} config - plugin configuration.
 * @returns {(message: string) => void} the sink.
 */
function debugMarker(config) {
  if (config.debug !== true) return () => {};
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  const file = join(home, 'host-console-boot.log');
  return (message) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8');
    } catch {
      /* a diagnostic must never fail activation */
    }
  };
}

/**
 * Answer one JSON body.
 * @param {object} res - server response.
 * @param {number} status - HTTP status.
 * @param {object} payload - JSON payload.
 * @param {boolean} [head] - whether the request was a HEAD.
 */
function sendJson(res, status, payload, head = false) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(head ? undefined : body);
}

/**
 * Read and parse a JSON request body.
 * @param {object} req - server request.
 * @returns {Promise<object>} the parsed body, or an empty object.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new ConsoleError('请求体过大。', { code: 'BAD_REQUEST', status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new ConsoleError('请求体不是合法 JSON。', { code: 'BAD_REQUEST', status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Shape the console read model from a board snapshot plus hosts.
 * @param {object[]} hosts - board host records.
 * @param {object[]} tasks - board tasks.
 * @param {object} options - shaping options.
 * @returns {object} the read model.
 */
export function buildOverview(hosts, tasks, { generatedAt = new Date().toISOString(), offlineAfter = 180, agentOnlineMinutes = 30, jobs = { jobs: {} } } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const enriched = (Array.isArray(hosts) ? hosts : []).map((host) => {
    if (!isAgentHost(host)) return host;
    const quota = host.quota ?? {};
    const dailyRuns = Number(quota.dailyRuns);
    return {
      ...host,
      runsToday: runsToday(jobs, host.id),
      ...(Number.isFinite(dailyRuns) && dailyRuns > 0 ? { dailyRuns } : {}),
    };
  });
  const { queue, assigned, unmatched } = plan(tasks, enriched, { now, offlineAfter, agentOnlineMinutes });
  const rows = enriched.map((host) => {
    const report = host.report ?? {};
    return {
      id: host.id,
      name: host.name,
      kind: host.kind,
      status: host.status,
      cluster: host.cluster === true,
      capabilities: Array.isArray(host.capabilities) ? host.capabilities : [],
      control: Array.isArray(host.control) ? host.control : [],
      shell: effectiveShell(host),
      agents: host.agents ?? {},
      lastProbe: Number(host.lastProbe ?? 0),
      lastSeen: Number(host.last_seen ?? 0),
      publicAddress: host.publicAddress ?? '',
      sshCommand: host.sshCommand ?? '',
      sshReady: validSshCommand(host.sshCommand ?? ''),
      transport: isAgentHost(host) ? 'http' : 'ssh',
      agentId: String(host.agentId ?? ''),
      runsToday: Number(host.runsToday ?? 0),
      dailyRuns: Number.isFinite(Number(host.dailyRuns)) ? Number(host.dailyRuns) : null,
      jobs: isAgentHost(host) ? jobsForHost(jobs, host.id).slice(0, 5) : [],
      load: Math.round(load(host)),
      os: String(report.os ?? ''),
      hostname: String(report.hostname ?? ''),
      cpuPercent: Number.isFinite(Number(report.cpuPercent)) ? Math.round(Number(report.cpuPercent)) : null,
      memoryPercent: Number.isFinite(Number(report.memoryPercent)) ? Math.round(Number(report.memoryPercent)) : null,
      diskPercent: Number.isFinite(Number(report.diskPercent)) ? Math.round(Number(report.diskPercent)) : null,
      uptimeSeconds: Number.isFinite(Number(report.uptimeSeconds)) ? Math.round(Number(report.uptimeSeconds)) : null,
      tasks: assigned.get(host.id) ?? [],
    };
  });

  const cluster = rows.filter((row) => row.cluster);
  return {
    ok: true,
    generatedAt,
    offlineAfter,
    capabilities: CAPABILITIES.map((id) => ({ id, label: CAPABILITY_LABELS[id] })),
    totals: {
      hosts: rows.length,
      cluster: cluster.length,
      online: cluster.filter((row) => row.status === 'online').length,
      assigned: [...assigned.values()].reduce((sum, list) => sum + list.length, 0),
      queued: queue.length,
      unmatched: unmatched.length,
    },
    hosts: rows,
    queue,
    unmatched,
  };
}

/**
 * Build the route handler.
 * @param {object} options - handler dependencies.
 * @param {object} options.api - Kanban client.
 * @param {object} options.config - plugin configuration.
 * @param {(message: string) => void} [options.log] - diagnostics sink.
 * @param {Function} [options.probe] - probe implementation (tests inject one).
 * @returns {(req: object, res: object) => Promise<void>} the handler.
 */
export function createHandler({ api, config, log, probe = probeHost, agentKey = async () => '', agent = {}, jobsPath }) {
  const note = typeof log === 'function' ? log : () => {};
  const writesEnabled = config?.write?.enabled !== false;
  const probeConfig = { timeoutMs: 25_000, ...(config?.probe ?? {}) };
  const agentConfig = { enabled: true, relay: undefined, identity: undefined, timeoutMs: 150_000, ...(config?.agent ?? {}) };
  /** Transport options for one call, resolved lazily so config edits apply. */
  const agentOptions = async () => ({
    key: await agentKey(),
    relay: agentConfig.relay,
    identity: agentConfig.identity,
    timeoutMs: agentConfig.timeoutMs,
    run: agent.run,
  });

  /**
   * Read hosts + tasks together.
   * @returns {Promise<{hosts: object[], tasks: object[], offlineAfter: number}>} the snapshot.
   */
  const readBoard = async () => {
    const [hostDoc, stateDoc] = await Promise.all([api.hosts(), api.state()]);
    return {
      hosts: Array.isArray(hostDoc?.hosts) ? hostDoc.hosts : [],
      offlineAfter: Number.isFinite(Number(hostDoc?.offlineAfter)) ? Number(hostDoc.offlineAfter) : 180,
      tasks: Array.isArray(stateDoc?.state?.tasks) ? stateDoc.state.tasks : [],
    };
  };

  const routes = {
    async [OVERVIEW_PATH]() {
      const { hosts, tasks, offlineAfter } = await readBoard();
      const jobs = await readJobs(jobsPath);
      return buildOverview(hosts, tasks, { offlineAfter, jobs, generatedAt: new Date().toISOString() });
    },

    async [HOST_PATH](body) {
      if (!writesEnabled) throw new ConsoleError('主机写入已关闭（write.enabled=false）。', { code: 'DISABLED', status: 403 });
      const id = String(body.id ?? '').trim();
      if (id === '') throw new ConsoleError('缺少主机 id。', { code: 'BAD_REQUEST', status: 400 });
      const payload = { action: 'update', id };
      if ('cluster' in body) payload.cluster = body.cluster === true;
      if ('capabilities' in body) payload.capabilities = body.capabilities;
      if ('control' in body) payload.control = body.control;
      if ('shell' in body) payload.shell = body.shell === 'powershell' ? 'powershell' : 'posix';
      await api.manage(payload);
      const { hosts, tasks, offlineAfter } = await readBoard();
      const updated = hosts.find((host) => host.id === id);
      if (updated === undefined) throw new ConsoleError('主机不存在。', { code: 'NOT_FOUND', status: 404 });
      return { ok: true, overview: buildOverview(hosts, tasks, { offlineAfter, jobs: await readJobs(jobsPath) }) };
    },

    async [PROBE_PATH](body) {
      if (probeConfig.enabled === false) throw new ConsoleError('探测已关闭（probe.enabled=false）。', { code: 'DISABLED', status: 403 });
      const id = String(body.id ?? '').trim();
      if (id === '') throw new ConsoleError('缺少主机 id。', { code: 'BAD_REQUEST', status: 400 });
      const { hosts } = await readBoard();
      const host = hosts.find((item) => item.id === id);
      if (host === undefined) throw new ConsoleError('主机不存在。', { code: 'NOT_FOUND', status: 404 });
      if (isAgentHost(host)) {
        const facts = await probeAgent({ ...(await agentOptions()), agentId: host.agentId });
        await api.manage({ action: 'update', id, agents: { ...(host.agents ?? {}), ...facts, probedAt: new Date().toISOString() } });
        note(`[host-console] probe agent ${host.name}: models=${facts.models}`);
        const fresh = await readBoard();
        return { ok: true, facts, error: '', overview: buildOverview(fresh.hosts, fresh.tasks, { offlineAfter: fresh.offlineAfter, jobs: await readJobs(jobsPath) }) };
      }
      const result = await probe(host, { timeoutMs: probeConfig.timeoutMs });
      if (result.ok) {
        const detected = String(result.facts.os ?? '');
        const payload = { action: 'update', id, agents: result.facts };
        if (/windows/i.test(detected)) payload.shell = 'powershell';
        await api.manage(payload);
      }
      note(`[host-console] probe ${host.name}: ${result.ok ? 'ok' : result.error}`);
      const { hosts: fresh, tasks, offlineAfter } = await readBoard();
      return { ok: result.ok, facts: result.facts, error: result.error ?? '', overview: buildOverview(fresh, tasks, { offlineAfter, jobs: await readJobs(jobsPath) }) };
    },

    async [TAG_PATH](body) {
      if (!writesEnabled) throw new ConsoleError('标签写入已关闭（write.enabled=false）。', { code: 'DISABLED', status: 403 });
      const taskId = String(body.taskId ?? '').trim();
      const capability = String(body.capability ?? '').trim();
      const on = body.on === true;
      if (taskId === '') throw new ConsoleError('缺少任务 id。', { code: 'BAD_REQUEST', status: 400 });
      if (!CAPABILITIES.includes(capability)) throw new ConsoleError(`未知能力：${capability}`, { code: 'BAD_REQUEST', status: 400 });
      const outcome = await api.mutate((state) => {
        const tasks = Array.isArray(state.tasks) ? state.tasks : [];
        const task = tasks.find((item) => item.id === taskId);
        if (task === undefined) throw new ConsoleError(`任务不存在：${taskId}`, { code: 'NOT_FOUND', status: 404 });
        const labels = Array.isArray(task.labels) ? task.labels.filter((label) => label !== capability) : [];
        if (on) labels.push(capability);
        task.labels = labels;
        return { taskId, capability, on };
      });
      const { hosts, tasks, offlineAfter } = await readBoard();
      note(`[host-console] tag ${taskId} ${on ? '+' : '-'}${capability}`);
      return { ok: true, tagging: outcome.value, overview: buildOverview(hosts, tasks, { offlineAfter, jobs: await readJobs(jobsPath) }) };
    },

    async [AGENT_PATH](body) {
      if (!writesEnabled) throw new ConsoleError('主机写入已关闭（write.enabled=false）。', { code: 'DISABLED', status: 403 });
      if (agentConfig.enabled === false) throw new ConsoleError('云端 agent 已关闭（agent.enabled=false）。', { code: 'DISABLED', status: 403 });
      const action = String(body.action ?? '').trim();
      const hostId = String(body.id ?? '').trim();
      const { hosts, tasks, offlineAfter } = await readBoard();
      const host = hosts.find((item) => item.id === hostId);
      if (host === undefined) throw new ConsoleError('主机不存在。', { code: 'NOT_FOUND', status: 404 });
      if (!isAgentHost(host)) throw new ConsoleError('这台主机不是云端 agent。', { code: 'BAD_REQUEST', status: 400 });
      const options = await agentOptions();

      if (action === 'probe') {
        const facts = await probeAgent({ ...options, agentId: host.agentId });
        await api.manage({ action: 'update', id: hostId, agents: { ...(host.agents ?? {}), ...facts, probedAt: new Date().toISOString() } });
        note(`[host-console] probe agent ${host.name}: models=${facts.models}`);
        const fresh = await readBoard();
        return { ok: true, facts, overview: buildOverview(fresh.hosts, fresh.tasks, { offlineAfter: fresh.offlineAfter, jobs: await readJobs(jobsPath) }) };
      }

      if (action === 'submit') {
        const taskId = String(body.taskId ?? '').trim();
        const task = tasks.find((item) => item.id === taskId);
        if (task === undefined) throw new ConsoleError(`任务不存在：${taskId}`, { code: 'NOT_FOUND', status: 404 });
        const store = await readJobs(jobsPath);
        const quota = host.quota ?? {};
        const dailyRuns = Number(quota.dailyRuns);
        if (Number.isFinite(dailyRuns) && dailyRuns > 0 && runsToday(store, host.id) >= dailyRuns) {
          throw new ConsoleError(`这台 agent 今天的配额（${dailyRuns} 次）已经用完。`, { code: 'QUOTA', status: 429 });
        }
        const input = [`#${task.no} ${task.title}`, task.desc ?? '', task.accept ? `验收：${task.accept}` : '']
          .filter((part) => String(part).trim() !== '')
          .join('\n\n');
        const handle = await submitTask({ ...options, agentId: host.agentId, input });
        recordJob(store, { taskId, hostId: host.id, agentId: host.agentId, ...handle });
        await writeJobs(store, jobsPath);
        await api.mutate((state) => {
          const target = (state.tasks ?? []).find((item) => item.id === taskId);
          if (target !== undefined) target.host = host.id;
        });
        note(`[host-console] submit ${taskId} → ${host.name} (${handle.interactionId})`);
        const fresh = await readBoard();
        return { ok: true, job: store.jobs[taskId], overview: buildOverview(fresh.hosts, fresh.tasks, { offlineAfter: fresh.offlineAfter, jobs: store }) };
      }

      if (action === 'poll') {
        const taskId = String(body.taskId ?? '').trim();
        const store = await readJobs(jobsPath);
        const job = store.jobs[taskId];
        if (job === undefined) throw new ConsoleError('这个任务还没有云端作业。', { code: 'NOT_FOUND', status: 404 });
        const result = await pollTask({ ...options, interactionId: job.interactionId });
        const updated = applyPoll(store, taskId, result);
        await writeJobs(store, jobsPath);
        const fresh = await readBoard();
        return { ok: true, job: updated, overview: buildOverview(fresh.hosts, fresh.tasks, { offlineAfter: fresh.offlineAfter, jobs: store }) };
      }

      if (action === 'artifacts') {
        const taskId = String(body.taskId ?? '').trim();
        const store = await readJobs(jobsPath);
        const job = store.jobs[taskId];
        if (job === undefined || job.environmentId === '') throw new ConsoleError('这个作业没有沙箱。', { code: 'NOT_FOUND', status: 404 });
        const entries = await listArtifacts({ ...options, environmentId: job.environmentId, path: String(body.path ?? 'workspace') });
        return { ok: true, entries, job };
      }

      if (action === 'download') {
        const taskId = String(body.taskId ?? '').trim();
        const store = await readJobs(jobsPath);
        const job = store.jobs[taskId];
        if (job === undefined || job.environmentId === '') throw new ConsoleError('这个作业没有沙箱。', { code: 'NOT_FOUND', status: 404 });
        const path = String(body.path ?? '').trim();
        const file = await fetchArtifact({ ...options, environmentId: job.environmentId, path });
        const target = join(agentConfig.downloadDir ?? join(homedir(), '.dsh', 'host-console', 'artifacts'), taskId, file.path.replace(/[^A-Za-z0-9._-]/gu, '_'));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.bytes);
        job.artifacts = [...(job.artifacts ?? []).filter((entry) => entry.path !== file.path), { path: file.path, bytes: file.bytes.length, localPath: target, at: new Date().toISOString() }];
        job.updatedAt = new Date().toISOString();
        await writeJobs(store, jobsPath);
        note(`[host-console] download ${taskId}:${file.path} → ${target}`);
        return { ok: true, job, file: { path: file.path, bytes: file.bytes.length, localPath: target } };
      }

      if (action === 'drop') {
        const taskId = String(body.taskId ?? '').trim();
        const store = await readJobs(jobsPath);
        const job = store.jobs[taskId];
        if (job === undefined || job.environmentId === '') throw new ConsoleError('这个作业没有沙箱。', { code: 'NOT_FOUND', status: 404 });
        await dropSandbox({ ...options, environmentId: job.environmentId });
        job.status = 'cancelled';
        job.updatedAt = new Date().toISOString();
        await writeJobs(store, jobsPath);
        return { ok: true, job };
      }

      throw new ConsoleError(`不支持的 agent 操作：${action}`, { code: 'BAD_REQUEST', status: 400 });
    },

    async [ASSIGN_PATH](body) {
      if (!writesEnabled) throw new ConsoleError('派单写入已关闭（write.enabled=false）。', { code: 'DISABLED', status: 403 });
      const taskId = String(body.taskId ?? '').trim();
      const hostId = String(body.hostId ?? '').trim();
      if (taskId === '') throw new ConsoleError('缺少任务 id。', { code: 'BAD_REQUEST', status: 400 });
      const outcome = await api.mutate((state) => {
        const tasks = Array.isArray(state.tasks) ? state.tasks : [];
        const task = tasks.find((item) => item.id === taskId);
        if (task === undefined) throw new ConsoleError(`任务不存在：${taskId}`, { code: 'NOT_FOUND', status: 404 });
        if (hostId === '') {
          delete task.host;
        } else {
          task.host = hostId;
        }
        return { taskId, hostId };
      });
      const { hosts, tasks, offlineAfter } = await readBoard();
      const host = hosts.find((item) => item.id === hostId);
      note(`[host-console] assign ${taskId} → ${host?.name ?? '（取消）'}`);
      return { ok: true, assignment: outcome.value, overview: buildOverview(hosts, tasks, { offlineAfter, jobs: await readJobs(jobsPath) }) };
    },
  };

  return async function handler(req, res) {
    const method = String(req.method ?? 'GET').toUpperCase();
    const head = method === 'HEAD';
    try {
      if (method !== 'GET' && method !== 'POST' && !head) {
        sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET / POST。' } });
        return;
      }
      if (String(req.headers['x-kanban-console'] ?? '') !== '1') {
        sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '缺少控制台请求头。' } }, head);
        return;
      }
      const origin = req.headers.origin;
      if (typeof origin === 'string' && origin !== '') {
        let host = '';
        try {
          host = new URL(origin).host;
        } catch {
          host = '';
        }
        if (host === '' || host !== String(req.headers.host ?? '')) {
          sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '跨站请求被拒绝。' } }, head);
          return;
        }
      }

      const pathname = new URL(String(req.url ?? '/'), 'http://console.invalid').pathname.replace(/\/+$/, '');
      const route = routes[pathname];
      if (route === undefined) {
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的控制台接口。' } }, head);
        return;
      }
      const payload = method === 'POST' ? await readBody(req) : {};
      const answer = await route(payload);
      sendJson(res, 200, answer, head);
    } catch (error) {
      const known = error instanceof ConsoleError || error instanceof AgentError;
      const code = known ? error.code : 'INTERNAL';
      const status = known && Number.isInteger(error.status) && error.status > 0
        ? error.status
        : code === 'CONFIG' || code === 'AUTH_FAILED' ? 503 : 502;
      note(`[host-console] ${String(req.url ?? '')} 失败：${code} ${error?.message ?? error}`);
      sendJson(res, status, {
        ok: false,
        error: { code, message: typeof error?.message === 'string' ? error.message : '控制台请求失败。' },
      }, head);
    }
  };
}

/**
 * Register the console: one route prefix, one lazily created board client.
 * @param {object} ctx - plugin context.
 * @param {object} config - plugin configuration.
 */
export function apply(ctx, config = {}) {
  const mark = debugMarker(config);
  mark(`apply pid=${String(process.pid)}`);
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const username = String(config.username ?? '').trim() || 'admin';
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 20_000;

  const api = new KanbanApi({
    baseUrl,
    username,
    timeoutMs,
    password: () => resolvePassword(ctx, config),
  });

  const log = (message) => {
    try {
      ctx.logger?.warn?.(message);
    } catch {
      /* diagnostics must never break a request */
    }
  };

  /**
   * Resolve the Gemini key for the relay call.
   *
   * It is read per call from the Harness credential store (or the `key` config
   * escape hatch for tests) so rotating it needs no restart.
   * @returns {Promise<string>} the key, or an empty string.
   */
  const agentKey = async () => {
    if (typeof config.agent?.key === 'string' && config.agent.key !== '') return config.agent.key;
    const ref = String(config.agent?.keyRef ?? '').trim() || DEFAULT_AGENT_KEY_REF;
    const credentials = resolveService(ctx, 'credentials');
    if (credentials === undefined) return '';
    try {
      const hit = await credentials.resolve(ref);
      return typeof hit?.value === 'string' ? hit.value : '';
    } catch {
      return '';
    }
  };

  const handler = createHandler({ api, config, log, agentKey });

  ctx.inject(['webServer'], (inner) => {
    mark('webServer injected');
    const server = inner.webServer ?? resolveService(inner, 'webServer');
    if (server === undefined || typeof server.register !== 'function') {
      mark('webServer unavailable');
      log('[host-console] webServer 不可用，控制台路由未注册。');
      return;
    }
    const dispose = server.register({ kind: 'prefix', path: ROUTE_PREFIX, handler });
    inner.effect(() => dispose, 'host-console: route');
    mark(`route registered ${ROUTE_PREFIX}`);
  });
}
