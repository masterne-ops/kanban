/**
 * Development log written into a Kanban project README.
 *
 * The README is a whole-document compare-and-write resource: every append reads
 * the current content and version, inserts one entry, and writes back with that
 * version. A 409 means someone else wrote first, so the append re-reads and
 * replays the intent. Each entry carries a hidden marker
 * (`<!-- dsh:<session>:turn:<n> -->`) so a retry can never duplicate a line.
 */

/** Heading of the managed section. */
export const LOG_HEADING = '## 开发日志';

/** Line prefix of one entry. */
const ENTRY_PREFIX = '- ';

/**
 * Split into lines without losing the trailing-newline convention.
 * @param {string} content - document body.
 * @returns {{lines: string[], trailing: boolean}} split result.
 */
function splitLines(content) {
  if (content === '') return { lines: [], trailing: false };
  const trailing = content.endsWith('\n');
  const body = trailing ? content.slice(0, -1) : content;
  return { lines: body.split('\n'), trailing };
}

/**
 * Index range of the managed section.
 * @param {string[]} lines - document lines.
 * @returns {{heading: number, end: number}} heading index (or -1) and exclusive end.
 */
function sectionRange(lines) {
  const heading = lines.findIndex((line) => line.trim() === LOG_HEADING);
  if (heading === -1) return { heading: -1, end: -1 };
  let end = lines.length;
  for (let index = heading + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index]) || /^#\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return { heading, end };
}

/**
 * Append one entry to the development log section and trim old entries.
 * @param {string} content - current README content.
 * @param {string} entry - one entry line (with or without the leading dash).
 * @param {object} [options] - tuning knobs.
 * @param {number} [options.maxLines] - newest entries kept in the section.
 * @returns {{content: string, changed: boolean, dropped: number}} next content.
 */
export function appendLogEntry(content, entry, { maxLines = 200 } = {}) {
  const line = entry.trimStart().startsWith(ENTRY_PREFIX) ? entry.trim() : `${ENTRY_PREFIX}${entry.trim()}`;
  if (line === ENTRY_PREFIX) return { content, changed: false, dropped: 0 };

  const { lines, trailing } = splitLines(content);
  const { heading, end } = sectionRange(lines);
  let dropped = 0;

  if (heading === -1) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(LOG_HEADING, '', line);
  } else {
    let insertAt = end;
    while (insertAt > heading + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
    lines.splice(insertAt, 0, line);

    const entries = [];
    for (let index = heading + 1; index < lines.length; index += 1) {
      if (/^##\s/.test(lines[index])) break;
      if (lines[index].trimStart().startsWith(ENTRY_PREFIX)) entries.push(index);
    }
    const excess = entries.length - Math.max(0, maxLines);
    if (excess > 0) {
      for (const index of entries.slice(0, excess)) lines[index] = null;
      dropped = excess;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (lines[index] === null) lines.splice(index, 1);
      }
    }
  }

  const next = lines.join('\n');
  return { content: trailing || content === '' ? `${next}\n` : next, changed: next !== content, dropped };
}

/**
 * Marker embedded in every entry so retries stay idempotent.
 * @param {string} sessionId - session identity.
 * @param {number} turn - turn number.
 * @returns {string} HTML comment marker.
 */
export function logMarker(sessionId, turn) {
  return `<!-- dsh:${sessionId}:turn:${turn} -->`;
}

/**
 * README append helper with conflict replay.
 */
export class DevLog {
  /**
   * @param {object} options - options.
   * @param {object} options.client - Kanban client.
   * @param {number} [options.maxLines] - rolling window size.
   * @param {number} [options.attempts] - read/append/write attempts on conflict.
   * @param {(message: string) => void} [options.log] - diagnostics sink.
   */
  constructor({ client, maxLines = 200, attempts = 3, log = () => {} }) {
    this.client = client;
    this.maxLines = maxLines;
    this.attempts = attempts;
    this.log = log;
  }

  /**
   * Append one entry when its marker is absent.
   * @param {object} options - append options.
   * @param {string} options.project - board key.
   * @param {string} options.entry - entry line.
   * @param {string} options.marker - idempotency marker.
   * @param {AbortSignal} [options.signal] - cancellation.
   * @returns {Promise<{status: 'written'|'duplicate'|'conflict', dropped?: number}>} outcome.
   */
  async append({ project, entry, marker, signal }) {
    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      const document = await this.client.getReadme(project, { signal });
      const content = typeof document?.content === 'string' ? document.content : '';
      const version = Number(document?.version ?? 0);
      if (content.includes(marker)) return { status: 'duplicate' };
      const next = appendLogEntry(content, `${entry} ${marker}`, { maxLines: this.maxLines });
      if (!next.changed) return { status: 'duplicate' };
      try {
        await this.client.setReadme(project, next.content, version, { signal });
        return { status: 'written', dropped: next.dropped };
      } catch (error) {
        if (error?.code !== 'CONFLICT' || attempt === this.attempts) throw error;
        this.log(`README 冲突，重读后重试（第 ${attempt} 次）`);
      }
    }
    return { status: 'conflict' };
  }
}
