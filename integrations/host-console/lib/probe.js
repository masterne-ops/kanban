/**
 * Read-only capability probe over SSH.
 *
 * This is the console's first and lowest-risk control action: one fixed command
 * per shell family, no user input, no writes. The connection prefix comes from
 * the board's own `sshCommand` field, so it is validated before use — a stored
 * value that could run something else is refused rather than executed.
 */

import { execFile } from 'node:child_process';

/** Default cap on captured output. */
const MAX_OUTPUT = 16 * 1024;

/** Facts the probe reports, in display order. */
export const FACT_KEYS = ['os', 'host', 'release', 'dsh', 'dshver', 'node', 'python', 'docker', 'gpu', 'cores', 'load', 'uptime'];

/** POSIX probe: one line per fact, no writes, no interactive prompts. */
export const POSIX_COMMAND = [
  'echo "os=$(uname -s)"',
  'echo "host=$(hostname 2>/dev/null)"',
  'echo "release=$(uname -r)"',
  'echo "dsh=$(command -v dsh || true)"',
  'echo "dshver=$(dsh --version 2>/dev/null | head -1)"',
  'echo "node=$(node -v 2>/dev/null)"',
  'echo "python=$(python3 -V 2>&1 | head -1)"',
  'echo "docker=$(command -v docker || true)"',
  'G=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1)',
  'S=$(system_profiler SPDisplaysDataType 2>/dev/null | grep -m1 Chipset | cut -d: -f2- | head -1)',
  'echo "gpu=$G$S"',
  'echo "cores=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null)"',
  'echo "load=$(uptime 2>/dev/null | head -1)"',
].join('; ');

/**
 * PowerShell probe.
 *
 * Sent through `-EncodedCommand` (UTF-16LE base64) because Windows `ssh` lands in
 * `cmd.exe`: any quote or `;` in a plain `-Command` argument would be eaten by
 * cmd before PowerShell ever sees it.
 */
export const POWERSHELL_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '("os=" + (Get-CimInstance Win32_OperatingSystem).Caption)',
  '("host=" + $env:COMPUTERNAME)',
  '("release=" + [Environment]::OSVersion.VersionString)',
  '("dsh=" + (Get-Command dsh -ErrorAction SilentlyContinue).Source)',
  '("dshver=" + (& dsh --version 2>$null))',
  '("node=" + (& node -v 2>$null))',
  '("python=" + (Get-Command python -ErrorAction SilentlyContinue).Source)',
  '("gpu=" + ((Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join ";"))',
  '("cores=" + (Get-CimInstance Win32_Processor).NumberOfLogicalProcessors)',
  '("load=" + [math]::Round((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average))',
].join('; ');

/**
 * Build the encoded PowerShell invocation for one remote command line.
 * @returns {string} the `powershell … -EncodedCommand` argument string.
 */
export function powershellInvocation() {
  const encoded = Buffer.from(POWERSHELL_SCRIPT, 'utf16le').toString('base64');
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

/**
 * Quote one argument for a POSIX shell.
 * @param {string} value - raw argument.
 * @returns {string} safely quoted argument.
 */
export function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Whether a stored `sshCommand` is safe to use as a connection prefix.
 *
 * The board's field is meant to be a command line (`ssh -i key user@host` or
 * `ssh alias`), never a shell script, so anything with metacharacters is refused.
 *
 * @param {string} value - stored command.
 * @returns {boolean} whether it may be executed.
 */
export function validSshCommand(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!/^ssh[ ]/.test(text)) return false;
  return !/[;&|`$><\n\r\0*?()[\]{}\\]/.test(text);
}

/**
 * Which shell family one host speaks.
 *
 * The board stores a shell per host, but `windows` kind machines default to
 * PowerShell even when the column says `posix`: a stored default must never send
 * a POSIX one-liner to cmd.exe.
 *
 * @param {object} host - board host record.
 * @returns {'posix'|'powershell'} the shell family.
 */
export function effectiveShell(host) {
  if (host?.shell === 'powershell') return 'powershell';
  if (String(host?.kind ?? '').toLowerCase() === 'windows') return 'powershell';
  return 'posix';
}

/**
 * Split a validated command line into argv for `execFile`.
 * @param {string} value - stored command.
 * @returns {string[]} argv without a shell.
 */
export function sshArgv(value) {
  return value.trim().split(/\s+/);
}

/**
 * Parse `key=value` lines into an object.
 * @param {string} text - probe output.
 * @returns {Record<string, string>} facts, empty strings removed.
 */
export function parseFacts(text) {
  const facts = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^([a-z]+)=(.*)$/.exec(line.trim());
    if (match === null) continue;
    const value = match[2].trim();
    if (value !== '') facts[match[1]] = value.slice(0, 200);
  }
  return facts;
}

/**
 * Run the read-only probe against one host.
 *
 * @param {object} host - board host record (`sshCommand`, `shell`).
 * @param {object} [options] - probe options.
 * @param {number} [options.timeoutMs] - command deadline.
 * @param {(argv: string[], command: string, options: object) => Promise<{stdout: string, stderr: string, code: number}>} [options.run]
 *   - injectable runner, so tests never touch a real machine.
 * @returns {Promise<{ok: boolean, facts: object, error?: string, command: string}>} probe result.
 */
export async function probeHost(host, options = {}) {
  const command = String(host?.sshCommand ?? '').trim();
  const shell = effectiveShell(host);
  if (!validSshCommand(command)) {
    return { ok: false, facts: {}, error: '这台主机的 SSH 命令缺失或包含不允许的字符，已拒绝执行。', command };
  }
  const runner = typeof options.run === 'function' ? options.run : defaultRun;
  const remote = shell === 'powershell' ? powershellInvocation() : POSIX_COMMAND;
  // BatchMode/ConnectTimeout keep an unattended probe from waiting on a prompt.
  const argv = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new',
    ...sshArgv(command).slice(1), remote];
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 25_000;
  try {
    const result = await runner(argv, command, { timeoutMs });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.slice(0, MAX_OUTPUT);
    const facts = parseFacts(result.stdout ?? '');
    if (Object.keys(facts).length === 0) {
      return { ok: false, facts, error: `探测没有返回可识别的结果（退出码 ${result.code}）。`, command };
    }
    return { ok: true, facts, command, raw: output };
  } catch (error) {
    return { ok: false, facts: {}, error: `探测失败：${error?.message ?? error}`, command };
  }
}

/**
 * Default runner: `execFile` with a deadline and no shell.
 * @param {string[]} argv - command and arguments.
 * @param {string} _command - original command (unused, kept for the runner signature).
 * @param {object} options - `{timeoutMs}`.
 * @returns {Promise<{stdout: string, stderr: string, code: number}>} captured output.
 */
function defaultRun(argv, _command, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), {
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT * 4,
      encoding: 'utf8',
      // BatchMode keeps a missing key from turning into an interactive prompt.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (error !== null && error.code === 'ENOENT') {
        reject(new Error('本机没有 ssh 可执行文件'));
        return;
      }
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code: error === null ? 0 : (error.code ?? 1) });
    });
  });
}
