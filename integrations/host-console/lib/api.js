/**
 * Kanban client for the host console.
 *
 * The console reads and writes the same documents the board does: hosts through
 * `/api/hosts`, tasks through the whole-state compare-and-write. Writes go
 * through `mutate` so a stale version re-reads instead of overwriting someone
 * else's edit. No secret is ever returned in an error message.
 */

const SESSION_COOKIE = 'kanban_session';
const LOGIN_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 20_000;

/** A failure with a stable machine code, safe to surface to the browser. */
export class ConsoleError extends Error {
  /**
   * @param {string} message - user-facing message.
   * @param {object} [options] - structured details.
   * @param {string} [options.code] - stable machine code.
   * @param {number} [options.status] - HTTP status when one applies.
   */
  constructor(message, { code = 'ERROR', status = 0 } = {}) {
    super(message);
    this.name = 'ConsoleError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Normalize the configured board address into an API root.
 * @param {unknown} raw - configured address.
 * @returns {string} origin plus mount path, without a trailing slash.
 */
export function normalizeBaseUrl(raw) {
  const fallback = 'https://47.96.225.65/kanban';
  const text = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : fallback;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ConsoleError(`看板地址格式不正确：${text}`, { code: 'CONFIG' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConsoleError(`看板地址必须以 http:// 或 https:// 开头：${text}`, { code: 'CONFIG' });
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Read the session cookie out of a login response.
 * @param {Response} response - login response.
 * @returns {string} `name=value`, or an empty string.
 */
function readSessionCookie(response) {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
  for (const cookie of cookies) {
    const match = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;,\\s]+)`).exec(cookie);
    if (match !== null) return `${SESSION_COOKIE}=${match[1]}`;
  }
  return '';
}

/** Cookie-session client for one Kanban account. */
export class KanbanApi {
  #session = '';

  #me;

  #login;

  /**
   * @param {object} options - client options.
   * @param {string} options.baseUrl - normalized API root.
   * @param {string} options.username - account name.
   * @param {() => Promise<string>} options.password - resolves the password per login.
   * @param {number} [options.timeoutMs] - per-request timeout.
   */
  constructor({ baseUrl, username, password, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.baseUrl = baseUrl;
    this.username = username;
    this.timeoutMs = timeoutMs;
    this.#password = password;
  }

  /** @type {() => Promise<string>} */
  #password;

  /**
   * Every managed host of the account.
   * @param {object} [options] - call options.
   * @returns {Promise<{hosts: object[], offlineAfter: number}>} the inventory.
   */
  async hosts(options = {}) {
    return this.#request('/api/hosts', options);
  }

  /**
   * Create, update, rotate or archive a host.
   * @param {object} payload - `{action, ...}` body.
   * @param {object} [options] - call options.
   * @returns {Promise<object>} the server answer.
   */
  async manage(payload, options = {}) {
    return this.#request('/api/hosts/manage', { ...options, method: 'POST', body: payload });
  }

  /**
   * Read the whole board snapshot.
   * @param {object} [options] - call options.
   * @returns {Promise<{version: number, state: object}>} the document.
   */
  async state(options = {}) {
    return this.#request('/api/state', options);
  }

  /**
   * Replace the whole board snapshot under its version.
   * @param {number} version - version the caller read.
   * @param {object} state - the document to store.
   * @param {object} [options] - call options.
   * @returns {Promise<object>} the write answer.
   */
  async putState(version, state, options = {}) {
    return this.#request('/api/state', { ...options, method: 'PUT', body: { version, state } });
  }

  /**
   * Apply one transformation to a fresh snapshot, re-reading on a conflict.
   *
   * Writes are state-wide, so a 409 must re-read and re-apply rather than resend
   * the stale document.
   *
   * @param {(state: object, version: number) => unknown} apply - mutates the snapshot.
   * @param {object} [options] - call options plus `attempts`.
   * @returns {Promise<{version: number, value: unknown}>} write outcome.
   */
  async mutate(apply, options = {}) {
    const attempts = Number.isInteger(options.attempts) ? options.attempts : 3;
    for (let attempt = 0; ; attempt += 1) {
      const snapshot = await this.state(options);
      const state = snapshot?.state ?? {};
      const version = Number.isInteger(snapshot?.version) ? snapshot.version : 0;
      const value = apply(state, version);
      try {
        const written = await this.putState(version, state, options);
        return { version: written?.version ?? version + 1, value };
      } catch (error) {
        if (error instanceof ConsoleError && error.code === 'CONFLICT' && attempt < attempts) continue;
        throw error;
      }
    }
  }

  /** Drop the cached session so the next call authenticates again. */
  resetSession() {
    this.#session = '';
    this.#me = undefined;
  }

  /**
   * Log in once and verify the identity the server reports.
   * @param {object} options - call options.
   */
  async #ensureSession(options) {
    if (this.#me !== undefined) return;
    if (this.#login !== undefined) return this.#login;
    this.#login = this.#loginOnce(options).finally(() => {
      this.#login = undefined;
    });
    return this.#login;
  }

  /**
   * The login handshake.
   * @param {object} options - call options.
   */
  async #loginOnce(options) {
    const password = await this.#password();
    if (typeof password !== 'string' || password === '') {
      throw new ConsoleError('没有找到看板密码：请在 Harness 凭据中设置 KANBAN_PASSWORD。', { code: 'CONFIG' });
    }
    const response = await this.#raw('/api/login', {
      method: 'POST',
      body: { username: this.username, password },
      timeoutMs: Math.min(this.timeoutMs, LOGIN_TIMEOUT_MS),
      signal: options.signal,
    });
    if (!response.ok) {
      throw new ConsoleError('看板账号或密码不正确。', {
        code: response.status === 401 ? 'AUTH_FAILED' : 'LOGIN_FAILED',
        status: response.status,
      });
    }
    const cookie = readSessionCookie(response);
    if (cookie === '') throw new ConsoleError('看板登录成功但服务器没有下发会话 Cookie。', { code: 'AUTH_FAILED' });
    this.#session = cookie;

    const meResponse = await this.#raw('/api/me', { session: this.#session, signal: options.signal });
    if (!meResponse.ok) throw new ConsoleError('看板账号校验失败。', { code: 'AUTH_FAILED', status: meResponse.status });
    const me = await meResponse.json().catch(() => null);
    if (me?.username !== this.username) {
      this.resetSession();
      throw new ConsoleError('看板返回的账号与配置不一致，已中止连接。', { code: 'AUTH_FAILED' });
    }
    this.#me = { username: me.username, isAdmin: Boolean(me.isAdmin) };
    return this.#me;
  }

  /**
   * Authenticated request with one re-login after a 401.
   * @param {string} path - API path.
   * @param {object} [options] - call options.
   * @returns {Promise<object>} decoded JSON.
   */
  async #request(path, options = {}) {
    await this.#ensureSession(options);
    let response = await this.#raw(path, { ...options, session: this.#session });
    if (response.status === 401) {
      this.resetSession();
      await this.#ensureSession(options);
      response = await this.#raw(path, { ...options, session: this.#session });
    }
    if (!response.ok) {
      const status = response.status;
      throw new ConsoleError(
        status === 409 ? '看板被其他窗口改过，已重新读取。' : `看板接口返回 HTTP ${status}`,
        { code: status === 409 ? 'CONFLICT' : status === 401 ? 'AUTH_FAILED' : 'REQUEST_FAILED', status },
      );
    }
    return response.json();
  }

  /**
   * One fetch with no session handling.
   * @param {string} path - API path.
   * @param {object} options - request options.
   * @returns {Promise<Response>} the raw response.
   */
  async #raw(path, options = {}) {
    const method = options.method ?? 'GET';
    const headers = { Accept: 'application/json' };
    if (options.session) headers.Cookie = options.session;
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && this.#me !== undefined) headers['X-Kanban-User'] = this.#me.username;

    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    try {
      return await fetch(this.baseUrl + path, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
        redirect: 'error',
        cache: 'no-store',
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new ConsoleError('看板服务器请求超时。', { code: 'TIMEOUT' });
      }
      throw new ConsoleError(`连不上看板服务器：${error?.message ?? error}`, { code: 'NETWORK' });
    }
  }
}
