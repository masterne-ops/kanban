/**
 * Dispatch bookkeeping for cloud-agent work.
 *
 * An interaction lives on Google's side; what we must not lose is the mapping
 * from a board task to its interaction, and whatever it produced. That is a small
 * JSON sidecar rather than a board write: the board stays the source of truth for
 * intent, the sidecar holds execution facts (ids, status, usage, artifacts).
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

/** Default store path. */
export const DEFAULT_JOBS_PATH = join(homedir(), '.dsh', 'host-console', 'agent-jobs.json');

/** How many finished jobs to keep. */
const KEEP_FINISHED = 200;

/**
 * Read the job store.
 * @param {string} [path] - store path.
 * @returns {Promise<{jobs: Record<string, object>}>} the store.
 */
export async function readJobs(path = DEFAULT_JOBS_PATH) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && parsed.jobs !== null && typeof parsed.jobs === 'object') return parsed;
    return { jobs: {} };
  } catch {
    return { jobs: {} };
  }
}

/**
 * Write the job store atomically.
 * @param {object} store - `{jobs}`.
 * @param {string} [path] - store path.
 */
export async function writeJobs(store, path = DEFAULT_JOBS_PATH) {
  const finished = Object.entries(store.jobs)
    .filter(([, job]) => job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')
    .sort((left, right) => String(right[1].updatedAt ?? '').localeCompare(String(left[1].updatedAt ?? '')));
  for (const [taskId] of finished.slice(KEEP_FINISHED)) delete store.jobs[taskId];
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

/**
 * Record one submitted job.
 * @param {object} store - the store, mutated in place.
 * @param {object} job - `{taskId, hostId, interactionId, environmentId, status}`.
 * @returns {object} the stored job.
 */
export function recordJob(store, job) {
  const now = new Date().toISOString();
  const existing = store.jobs[job.taskId];
  const next = {
    taskId: job.taskId,
    hostId: job.hostId,
    agentId: job.agentId ?? '',
    interactionId: job.interactionId,
    environmentId: job.environmentId ?? '',
    status: job.status ?? 'submitted',
    submittedAt: existing?.submittedAt ?? now,
    updatedAt: now,
    outputText: '',
    usage: {},
    artifacts: [],
    ...(job.patch ?? {}),
  };
  store.jobs[job.taskId] = next;
  return next;
}

/**
 * Apply one poll result to a job.
 * @param {object} store - the store, mutated in place.
 * @param {string} taskId - board task id.
 * @param {object} result - `{status, outputText, usage, environmentId}`.
 * @returns {object|undefined} the updated job.
 */
export function applyPoll(store, taskId, result) {
  const job = store.jobs[taskId];
  if (job === undefined) return undefined;
  job.status = result.status === 'completed' ? 'completed' : result.status === 'failed' ? 'failed' : result.status;
  job.updatedAt = new Date().toISOString();
  if (typeof result.outputText === 'string' && result.outputText !== '') job.outputText = result.outputText.slice(0, 20_000);
  if (result.usage !== undefined) job.usage = result.usage;
  if (typeof result.environmentId === 'string' && result.environmentId !== '') job.environmentId = result.environmentId;
  return job;
}

/**
 * Jobs for one host, newest first.
 * @param {object} store - the store.
 * @param {string} hostId - host id.
 * @returns {object[]} jobs.
 */
export function jobsForHost(store, hostId) {
  return Object.values(store.jobs)
    .filter((job) => job.hostId === hostId)
    .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')));
}

/**
 * How many jobs one host started since local midnight.
 * @param {object} store - the store.
 * @param {string} hostId - host id.
 * @returns {number} today's submissions.
 */
export function runsToday(store, hostId) {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const since = midnight.toISOString();
  return Object.values(store.jobs).filter((job) => job.hostId === hostId && String(job.submittedAt ?? '') >= since).length;
}
