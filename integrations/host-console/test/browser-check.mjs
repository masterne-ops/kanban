/**
 * Render check for the host console, driven through the Chrome DevTools Protocol.
 *
 * Why: `curl` only proves the Host route. Whether a client plugin actually
 * registered, rendered, and marked the Workspace rows is a browser fact. This
 * script loads the real GUI in headless Chrome, signs in with a session cookie
 * minted from the profile's own connection secret, and then asserts on the DOM.
 *
 * Usage:
 *   # 1. start a debug Chrome once (spawning it from Node is blocked on macOS):
 *   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
 *     --headless=new --remote-debugging-port=9337 \
 *     --user-data-dir=/tmp/dsh-chrome --no-first-run about:blank &
 *   # 2. run the check against the GUI port the runtime context printed:
 *   node test/browser-check.mjs --gui 63842 [--cdp 9337] [--shot /tmp/kanban.png]
 *
 * The cookie is minted locally (HMAC over the same payload the Host verifies) and
 * is never printed.
 */

import { readFile } from 'node:fs/promises';
import { createHash, createHmac } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Read `key: value` arguments.
 * @param {string[]} argv - process arguments after the script name.
 * @returns {Record<string, string>} the parsed arguments.
 */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const next = argv[i + 1];
    out[token.slice(2)] = next !== undefined && !next.startsWith('--') ? (i += 1, next) : 'true';
  }
  return out;
}

/**
 * Mint the browser-session cookie the connection gate accepts.
 * @param {number} port - GUI port.
 * @returns {Promise<string>} `name=value`.
 */
async function mintCookie(port) {
  const text = await readFile(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
  const secretText = /secret:\s*(\S+)/.exec(text)?.[1];
  if (secretText === undefined) throw new Error('no connection secret in ~/.dsh/.credentials.yaml');
  const secret = Buffer.from(secretText, 'base64url');
  const authority = `127.0.0.1:${port}`;
  const now = Date.now();
  const payload = { version: 1, authority, issuedAt: now, expiresAt: now + 3_600_000 };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(body).digest().toString('base64url');
  const name = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`;
  return `${name}=v1.${body}.${signature}`;
}

/**
 * Open one page and drive it.
 * @param {object} options - check options.
 * @returns {Promise<object>} observations.
 */
async function run({ gui, cdp, shot }) {
  const created = await (await fetch(`http://127.0.0.1:${cdp}/json/new?about:blank`, { method: 'PUT' })).json();
  const socket = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let sequence = 0;
  const pending = new Map();
  const exceptions = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      exceptions.push(String(detail.exception?.description ?? detail.text).slice(0, 240));
    }
  });

  const send = (method, params = {}) => new Promise((resolve) => {
    sequence += 1;
    pending.set(sequence, resolve);
    socket.send(JSON.stringify({ id: sequence, method, params }));
  });
  const evaluate = async (expression) => (await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })).result?.result?.value;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  await send('Network.enable');
  await send('Page.enable');
  await send('Runtime.enable');
  const cookie = await mintCookie(gui);
  const split = cookie.indexOf('=');
  await send('Network.setCookie', {
    name: cookie.slice(0, split),
    value: cookie.slice(split + 1),
    domain: '127.0.0.1',
    path: '/',
    httpOnly: true,
  });
  await send('Page.navigate', { url: `http://127.0.0.1:${gui}/` });
  await sleep(9000);

  const observations = {};
  observations.headerLights = await evaluate(`document.querySelector('[data-host-lights]') !== null`);
  observations.headerLamps = await evaluate(`document.querySelectorAll('[data-host-lamp]').length`);
  observations.headerLightsLabel = await evaluate(`document.querySelector('[data-host-lights]')?.getAttribute('title') ?? ''`);
  observations.sidebarButtons = await evaluate(
    `Array.from(document.querySelectorAll('button')).map((b) => b.getAttribute('aria-label') || (b.textContent || '').trim()).filter((x) => x && x.length < 20).slice(0, 12)`,
  );
  observations.openedPanel = await evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '主机');
    if (!button) return 'row missing';
    button.click();
    return 'ok';
  })()`);
  await sleep(4000);
  observations.pagePresent = await evaluate(`document.querySelector('[data-host-console]') !== null`);
  observations.cards = await evaluate(`document.querySelectorAll('[data-host-card]').length`);
  observations.head = await evaluate(`document.querySelector('.hcp-head')?.innerText ?? ''`);
  observations.joinButtons = await evaluate(`Array.from(document.querySelectorAll('[data-host-card] button')).filter((b) => b.textContent === '挂入集群').length`);
  observations.leaveButtons = await evaluate(`Array.from(document.querySelectorAll('[data-host-card] button')).filter((b) => b.textContent === '移出集群').length`);
  observations.capabilityChips = await evaluate(`document.querySelectorAll('[data-host-card] .hcp-chip').length`);
  observations.queueSection = await evaluate(`document.querySelector('[data-host-queue]') !== null`);
  observations.unmatched = await evaluate(`document.querySelectorAll('[data-host-unmatched] [data-tag-task]').length`);
  observations.exceptions = exceptions;

  if (shot !== undefined) {
    const captured = await send('Page.captureScreenshot', { format: 'png' });
    const data = captured.result?.data;
    if (typeof data === 'string') {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(shot, Buffer.from(data, 'base64'));
      observations.screenshot = shot;
    }
  }
  socket.close();
  return observations;
}

const args = parseArgs(process.argv.slice(2));
const gui = Number(args.gui ?? 0);
if (!Number.isInteger(gui) || gui <= 0) {
  process.stdout.write('usage: node test/browser-check.mjs --gui <port> [--cdp 9337] [--shot file.png]\n');
  process.exit(2);
}
const observations = await run({ gui, cdp: Number(args.cdp ?? 9337), shot: args.shot });
process.stdout.write(`${JSON.stringify(observations, null, 2)}\n`);
const ok = observations.pagePresent === true && observations.cards > 0;
process.stdout.write(ok ? 'render ok\n' : 'render FAILED\n');
process.exit(ok ? 0 : 1);
