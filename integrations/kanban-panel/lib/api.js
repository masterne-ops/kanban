/**
 * Minimal Kanban HTTP client for the panel's Host half.
 *
 * The panel reads exactly one document — `GET /api/state` — so this client is
 * deliberately smaller than the tool plugin's: cookie session, one retry after a
 * 401, and no write path at all. It never logs a credential and never returns
 * one in an error message.
 */

const SESSION_COOKIE = 'kanban_session';
const LOGIN_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 15_000;

/** A failure with a stable machine code, safe to surface to the browser. */
export class PanelApiError extends Error {
  /**
   * @param {string} message - user-facing message, never carrying a secret.
   * @param {object} [options] - structured details.
   * @param {string} [options.code] - stable machine code.
   * @param {number} [options.status] - HTTP status when one applies.
   */
  constructor(message, { code = 'ERROR', status = 0 } = {}) {
    super(message);
    this.name = 'PanelApiError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Normalize the configured Kanban address into an API root.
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
    throw new PanelApiError(`看板地址格式不正确：${text}`, { code: 'CONFIG' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PanelApiError(`看板地址必须以 http:// 或 https:// 开头：${text}`, { code: 'CONFIG' });
  }
  if (url.search !== '' || url.hash !== '') {
    throw new PanelApiError('看板地址不能包含查询参数或锚点', { code: 'CONFIG' });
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

/** Cookie-session reader for one Kanban account. */
export class PanelApi {
  #session = '';

  #me;

  #login;

  #lastAuthFailureAt = 0;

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
   * Read the whole snapshot.
   * @param {object} [options] - call options.
   * @param {AbortSignal} [options.signal] - caller cancellation.
   * @returns {Promise<{version?: number, state?: object}>} the document.
   */
  async state(options = {}) {
    return this.#request('/api/state', options);
  }

  /**
   * Verified account identity; logs in first when needed.
   * @param {object} [options] - call options.
   * @returns {Promise<{username: string, isAdmin: boolean}>} the account.
   */
  async me(options = {}) {
    if (this.#me !== undefined) return this.#me;
    await this.#ensureSession(options);
    return this.#me;
  }

  /** Drop the cached session so the next call authenticates again. */
  resetSession() {
    this.#session = '';
    this.#me = undefined;
  }

  /**
   * Log in once, verifying the identity the server reports.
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
    if (Date.now() - this.#lastAuthFailureAt < 30_000) {
      throw new PanelApiError('看板登录刚刚失败过，请稍后重试。', { code: 'AUTH_FAILED' });
    }
    const password = await this.#password();
    if (typeof password !== 'string' || password === '') {
      throw new PanelApiError('没有找到看板密码：请在 Harness 凭据中设置 KANBAN_PASSWORD。', { code: 'CONFIG' });
    }
    const response = await this.#raw('/api/login', {
      method: 'POST',
      body: { username: this.username, password },
      timeoutMs: Math.min(this.timeoutMs, LOGIN_TIMEOUT_MS),
      signal: options.signal,
    });
    if (!response.ok) {
      if (response.status === 401) {
        this.#lastAuthFailureAt = Date.now();
        throw new PanelApiError('看板账号或密码不正确。', { code: 'AUTH_FAILED', status: 401 });
      }
      throw new PanelApiError(`看板登录失败：HTTP ${response.status}`, { code: 'LOGIN_FAILED', status: response.status });
    }
    const cookie = readSessionCookie(response);
    if (cookie === '') {
      throw new PanelApiError('看板登录成功但服务器没有下发会话 Cookie。', { code: 'AUTH_FAILED' });
    }
    this.#session = cookie;

    // #raw, not #request: this call belongs to the in-flight login it would await.
    const meResponse = await this.#raw('/api/me', {
      session: this.#session,
      timeoutMs: Math.min(this.timeoutMs, LOGIN_TIMEOUT_MS),
      signal: options.signal,
    });
    if (!meResponse.ok) {
      throw new PanelApiError(`看板账号校验失败：HTTP ${meResponse.status}`, { code: 'AUTH_FAILED', status: meResponse.status });
    }
    const me = await meResponse.json().catch(() => null);
    if (me?.username !== this.username) {
      this.resetSession();
      throw new PanelApiError('看板返回的账号与配置不一致，已中止连接。', { code: 'AUTH_FAILED' });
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
      throw new PanelApiError(`看板接口返回 HTTP ${response.status}`, {
        code: response.status === 401 ? 'AUTH_FAILED' : 'REQUEST_FAILED',
        status: response.status,
      });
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
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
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
        throw new PanelApiError('看板服务器请求超时。', { code: 'TIMEOUT' });
      }
      throw new PanelApiError(`连不上看板服务器：${error?.message ?? error}`, { code: 'NETWORK' });
    }
  }
}
