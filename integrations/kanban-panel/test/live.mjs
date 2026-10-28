/**
 * Live check for the panel's Host half: credential → login → `GET /api/state` →
 * read model. Opt-in: it skips when the profile holds no Kanban credential, and
 * it never prints the password or the raw state document.
 *
 * Usage: node test/live.mjs [baseUrl]
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { PanelApi, normalizeBaseUrl } from '../lib/api.js';
import { buildOverview } from '../lib/overview.js';

const BASE_URL = normalizeBaseUrl(process.argv[2] ?? 'https://47.96.225.65/kanban');

/**
 * Read one credential reference out of the Harness credential file.
 * @param {string} ref - reference name.
 * @returns {Promise<string>} the value, or an empty string when absent.
 */
async function readCredential(ref) {
  let text;
  try {
    text = await readFile(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
  } catch {
    return '';
  }
  let section = '';
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const [key, ...rest] = line.trim().split(':');
    const value = rest.join(':').trim();
    if (indent === 0) {
      section = key;
      continue;
    }
    if (section === 'refs' && key === ref) return value.replace(/^['"]|['"]$/g, '');
  }
  return '';
}

const password = await readCredential('KANBAN_PASSWORD');
if (password === '') {
  process.stdout.write('skip: no KANBAN_PASSWORD in ~/.dsh/.credentials.yaml\n');
  process.exit(0);
}

const api = new PanelApi({ baseUrl: BASE_URL, username: 'admin', password: async () => password });
try {
  const me = await api.me();
  const payload = await api.state();
  const overview = buildOverview(payload?.state, { generatedAt: new Date().toISOString() });
  process.stdout.write(`ok live ${BASE_URL}\n`);
  process.stdout.write(`   account: ${me.username} (admin=${String(me.isAdmin)})\n`);
  process.stdout.write(`   state version: ${String(payload?.version)}\n`);
  process.stdout.write(`   totals: ${JSON.stringify(overview.totals)} orphans=${String(overview.orphanTasks)}\n`);
  for (const project of overview.projects.slice(0, 5)) {
    process.stdout.write(`   - ${project.label} (${project.key}) todo=${project.counts.todo} doing=${project.counts.doing} done=${project.counts.done} overdue=${project.overdue}\n`);
  }
} catch (error) {
  process.stdout.write(`fail live: ${error?.code ?? 'ERROR'} ${error?.message ?? error}\n`);
  process.exit(1);
}
