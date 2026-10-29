/**
 * Matching and scoring: which machine should take which task.
 *
 * Pure functions over the board documents, so the same decision powers the
 * console's suggestion column, the one-click assignment, and any later
 * unattended scheduler.
 */

/** Capability vocabulary. Mirrors the server's fixed list. */
export const CAPABILITIES = [
  'rea', 'embedded', 'cuda', 'draw', 'video',
  'build', 'test', 'deploy', 'data', 'edge',
  // Cloud agents: work that happens in a managed sandbox.
  'research',
];

/** Human labels for the vocabulary. */
export const CAPABILITY_LABELS = {
  rea: '逆向',
  embedded: '嵌入式',
  cuda: 'CUDA',
  draw: '绘图',
  video: '视频/图像',
  build: '构建',
  test: '测试',
  deploy: '部署',
  data: '数据',
  edge: '边缘常驻',
  research: '调研/检索',
};

/** A task finished in any of these states needs no machine. */
export const CLOSED = new Set(['done']);

/**
 * Capability tags a task asks for, read from its labels.
 * @param {object} task - board task.
 * @returns {string[]} requested capabilities.
 */
export function requirements(task) {
  const labels = Array.isArray(task?.labels) ? task.labels : [];
  return labels.filter((label) => CAPABILITIES.includes(label));
}

/**
 * Whether a host is inside the cluster and currently reachable.
 *
 * A machine proves itself with telemetry (`last_seen`); a cloud agent has no
 * agent process to report, so it proves itself with the last successful probe.
 *
 * @param {object} host - board host record.
 * @param {number} now - current epoch seconds.
 * @param {number} offlineAfter - staleness window for telemetry.
 * @param {number} [agentOnlineMinutes] - staleness window for an agent probe.
 * @returns {boolean} whether it may take work.
 */
export function usable(host, now, offlineAfter, agentOnlineMinutes = 30) {
  if (host?.archived) return false;
  if (host?.cluster !== true) return false;
  if (isAgentHost(host)) {
    const probed = Number(host?.last_probe ?? 0);
    return probed > 0 && now - probed <= Math.max(60, agentOnlineMinutes * 60);
  }
  const seen = Number(host?.last_seen ?? 0);
  return seen > 0 && now - seen <= offlineAfter;
}

/**
 * Whether a host runs work behind an API rather than over ssh.
 * @param {object} host - board host record.
 * @returns {boolean} true for cloud agents.
 */
export function isAgentHost(host) {
  return host?.transport === 'http' || host?.kind === 'agent';
}

/**
 * One host's lamp: the five states the header strip paints.
 *
 * Health outranks work: a machine that is offline or has not reported yet never
 * shows "busy", because work on it is not actually progressing.
 *
 * The hand-written browser bundle carries the same decision as `lampClass`; this
 * copy exists so the mapping is covered by a plain test.
 *
 * @param {object} host - board host record.
 * @param {number} [running] - assigned tasks currently in progress on it.
 * @returns {'idle'|'warn'|'down'|'busy'|'ok'} the lamp state.
 */
export function lampOf(host, running = 0) {
  if (host?.cluster !== true) return 'idle';
  if (host?.status === 'pending') return 'warn';
  if (host?.status !== 'online') return 'down';
  return running > 0 ? 'busy' : 'ok';
}

/**
 * Average load in percent, from the telemetry the agent already reports.
 * @param {object} host - board host record.
 * @returns {number} 0–100, or 0 when unknown.
 */
export function load(host) {
  if (host?.runsToday !== undefined && host?.dailyRuns) {
    return Math.min(100, Math.round((Number(host.runsToday) / Number(host.dailyRuns)) * 100));
  }
  const report = host?.report ?? {};
  const cpu = Number(report.cpuPercent);
  const memory = Number(report.memoryPercent);
  const parts = [cpu, memory].filter((value) => Number.isFinite(value));
  if (parts.length === 0) return 0;
  return parts.reduce((sum, value) => sum + value, 0) / parts.length;
}

/**
 * Score one eligible host: specialised machines win, busy machines lose.
 * @param {object} host - board host record.
 * @param {string[]} needs - required capabilities.
 * @returns {number} larger is better.
 */
export function score(host, needs) {
  const capabilities = Array.isArray(host.capabilities) ? host.capabilities : [];
  // A machine that declares exactly the needed capabilities is a specialist; one
  // that declares many more is a generalist that should be kept free.
  const extra = Math.max(0, capabilities.length - needs.length);
  return needs.length * 10 - extra * 2 - load(host) / 10;
}

/**
 * Candidates for one task, best first, with the reason a host cannot take it.
 *
 * @param {object} task - board task.
 * @param {object[]} hosts - board host records.
 * @param {object} [options] - matching options.
 * @param {number} [options.now] - epoch seconds.
 * @param {number} [options.offlineAfter] - staleness window.
 * @returns {{taskId: string, needs: string[], candidates: object[], reason: string}} decision.
 */
export function decide(task, hosts, { now = Math.floor(Date.now() / 1000), offlineAfter = 180 } = {}) {
  const needs = requirements(task);
  if (CLOSED.has(task?.status)) return { taskId: task?.id ?? '', needs, candidates: [], reason: '已完成，不需要派单' };
  if (needs.length === 0) return { taskId: task?.id ?? '', needs, candidates: [], reason: '没有能力标签，无法匹配主机' };

  const candidates = [];
  for (const host of Array.isArray(hosts) ? hosts : []) {
    const capabilities = Array.isArray(host.capabilities) ? host.capabilities : [];
    const missing = needs.filter((need) => !capabilities.includes(need));
    if (missing.length > 0) continue;
    if (!usable(host, now, offlineAfter)) continue;
    candidates.push({
      id: host.id,
      name: host.name,
      load: Math.round(load(host)),
      score: Math.round(score(host, needs) * 10) / 10,
    });
  }
  candidates.sort((left, right) => right.score - left.score);
  const reason = candidates.length === 0 ? '集群里没有同时在线且具备这些能力的主机' : '';
  return { taskId: task?.id ?? '', needs, candidates, reason };
}

/**
 * Split the open tasks into queued (unassigned) and assigned buckets.
 *
 * @param {object[]} tasks - board tasks.
 * @param {object[]} hosts - board host records.
 * @param {object} [options] - matching options.
 * @returns {{queue: object[], assigned: Map<string, object[]>, unmatched: object[]}} the split.
 */
export function plan(tasks, hosts, options = {}) {
  const byId = new Map((Array.isArray(hosts) ? hosts : []).map((host) => [host.id, host]));
  const queue = [];
  const unmatched = [];
  const assigned = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (CLOSED.has(task.status)) continue;
    const host = typeof task.host === 'string' && task.host !== '' ? byId.get(task.host) : undefined;
    if (host !== undefined) {
      const list = assigned.get(host.id) ?? [];
      list.push({ id: task.id, no: task.no, title: task.title, status: task.status, needs: requirements(task) });
      assigned.set(host.id, list);
      continue;
    }
    const decision = decide(task, hosts, options);
    const row = { id: task.id, no: task.no, title: task.title, status: task.status, needs: decision.needs, suggestion: decision.candidates[0] ?? null, reason: decision.reason };
    if (decision.candidates.length > 0) queue.push(row);
    else unmatched.push(row);
  }
  return { queue, assigned, unmatched };
}
