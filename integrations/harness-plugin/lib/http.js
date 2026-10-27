/**
 * HTTP transport for the Kanban server.
 *
 * Contract highlights (see docs/DeepSeek-Harness服务器API接入.md):
 * - login returns `{ok:true}` plus a `kanban_session` cookie; we keep and send it ourselves.
 * - every write carries `X-Kanban-User`, whose value is the account verified by `/api/me`.
 * - `PUT /api/state` is a full-snapshot compare-and-write; 409 must never be retried with
 *   the stale snapshot.
 * - secrets (password, cookie) never enter an error message, a tool result, or a URL.
 */

const DEFAULT_TIMEOUT_MS = 45_000;
const LOGIN_TIMEOUT_MS = 30_000;
const SESSION_COOKIE = 'kanban_session';

/** A failure with a stable machine code, safe to surface to the model. */
export class KanbanError extends Error {
  /**
   * @param {string} message - user-facing message (never contains secrets).
   * @param {object} [options] - structured details.
   */
  constructor(message, { code = 'ERROR', status = 0, body, retryAfter, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'KanbanError';
    this.code = code;
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

const STATUS_CODES = Object.freeze({
  400: 'BAD_REQUEST',
  401: 'AUTH_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'TOO_LARGE',
  429: 'RATE_LIMITED',
  500: 'SERVER_ERROR',
  502: 'SERVER_ERROR',
  503: 'SERVER_ERROR',
  504: 'SERVER_ERROR',
});

/**
 * Normalize the configured server address into an API root without a trailing slash.
 * @param {string} raw - configured address, e.g. `https://host/kanban`.
 * @returns {string} normalized origin + path prefix.
 */
export function normalizeBaseUrl(raw) {
  let text = String(raw ?? '').trim();
  if (text === '') text = 'https://47.96.225.65/kanban';
  if (!/^https?:\/\//i.test(text)) {
    throw new KanbanError(`看板地址必须以 http:// 或 https:// 开头：${text}`, { code: 'CONFIG' });
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new KanbanError(`看板地址格式不正确：${text}`, { code: 'CONFIG' });
  }
  if (url.search !== '' || url.hash !== '') {
    throw new KanbanError('看板地址不能包含查询参数或锚点', { code: 'CONFIG' });
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Extract the session cookie from a login response without exposing it elsewhere.
 * @param {Response} response - login response.
 * @returns {string} `name=value` pair, or an empty string.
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

/**
 * Read `filename` from a Content-Disposition header.
 * @param {string} header - raw header value.
 * @returns {string} decoded filename or an empty string.
 */
export function filenameFromDisposition(header) {
  if (!header) return '';
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8 !== null) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return '';
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain === null ? '' : plain[1];
}

/**
 * Cookie-session client for one Kanban account.
 */
export class KanbanClient {
  /** @type {{ username: string, isAdmin: boolean } | undefined} */
  #me;

  #session = '';

  #loginPromise;

  #lastAuthFailureAt = 0;

  /**
   * @param {object} options - client options.
   * @param {string} options.baseUrl - normalized API root.
   * @param {string} options.username - account name.
   * @param {() => Promise<string>} options.password - resolves the password per call.
   * @param {number} [options.timeoutMs] - default request timeout.
   */
  constructor({ baseUrl, username, password, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.baseUrl = baseUrl;
    this.username = username;
    this.timeoutMs = timeoutMs;
    this.#password = password;
  }

  /** @type {() => Promise<string>} */
  #password;

  /** Verified account identity, logging in first when needed. */
  async me(options) {
    if (this.#me !== undefined) return this.#me;
    await this.#ensureSession(options);
    return this.#me;
  }

  /**
   * Drop the cached session so the next call authenticates again.
   */
  resetSession() {
    this.#session = '';
    this.#me = undefined;
  }

  /**
   * Log in, verify `/api/me`, and cache the cookie.
   * @param {object} [options] - call options.
   */
  async #ensureSession(options = {}) {
    if (this.#me !== undefined) return;
    if (this.#loginPromise !== undefined) return this.#loginPromise;
    this.#loginPromise = this.#login(options).finally(() => {
      this.#loginPromise = undefined;
    });
    return this.#loginPromise;
  }

  /**
   * Perform the login handshake.
   * @param {object} options - call options.
   */
  async #login(options) {
    if (Date.now() - this.#lastAuthFailureAt < 30_000) {
      throw new KanbanError(
        '看板登录刚刚失败过，请先确认密码或重新连接账号，稍后再试。',
        { code: 'AUTH_FAILED' },
      );
    }
    const password = await this.#password();
    if (typeof password !== 'string' || password === '') {
      throw new KanbanError(
        '没有找到看板密码。请在 Harness 凭据中设置 KANBAN_PASSWORD（插件配置 passwordRef 指向它），或由管理员重新连接账号。',
        { code: 'CONFIG' },
      );
    }

    const response = await this.#raw('/api/login', {
      method: 'POST',
      body: { username: this.username, password },
      timeoutMs: Math.min(this.timeoutMs, LOGIN_TIMEOUT_MS),
      signal: options.signal,
    });
    if (!response.ok) {
      const error = await this.#errorFor(response, false);
      if (response.status === 401) {
        this.#lastAuthFailureAt = Date.now();
        throw new KanbanError('看板账号或密码不正确，请检查凭据后重试。', {
          code: 'AUTH_FAILED',
          status: 401,
        });
      }
      throw error;
    }

    const cookie = readSessionCookie(response);
    if (cookie === '') {
      throw new KanbanError('看板登录成功但服务器没有下发会话 Cookie，无法继续。', {
        code: 'AUTH_FAILED',
      });
    }
    this.#session = cookie;

    // Use #raw here: #request would await the in-flight login promise this call belongs to.
    const responseMe = await this.#raw('/api/me', {
      session: this.#session,
      timeoutMs: LOGIN_TIMEOUT_MS,
      signal: options.signal,
    });
    if (!responseMe.ok) throw await this.#errorFor(responseMe, false);
    const me = await this.#decodeJson(responseMe);
    if (me?.username !== this.username) {
      this.resetSession();
      throw new KanbanError('看板返回的账号与配置不一致，已中止连接。', { code: 'AUTH_FAILED' });
    }
    this.#me = { username: me.username, isAdmin: Boolean(me.isAdmin) };
    return this.#me;
  }

  /**
   * Send an authenticated request, re-authenticating once after a 401.
   * @param {string} path - API path such as `/api/state`.
   * @param {object} [options] - request options.
   */
  async #request(path, options = {}) {
    await this.#ensureSession(options);
    let response = await this.#raw(path, { ...options, session: this.#session });
    if (response.status === 401 && options.allowRelogin !== false) {
      this.resetSession();
      await this.#ensureSession(options);
      response = await this.#raw(path, { ...options, session: this.#session });
    }
    if (!response.ok) throw await this.#errorFor(response, options.method !== undefined && options.method !== 'GET');
    if (options.parse === 'buffer') {
      return { buffer: Buffer.from(await response.arrayBuffer()), headers: response.headers };
    }
    return this.#decodeJson(response);
  }

  /**
   * One fetch without session handling.
   * @param {string} path - API path.
   * @param {object} options - request options.
   */
  async #raw(path, options = {}) {
    const method = options.method ?? 'GET';
    const isWrite = method !== 'GET' && method !== 'HEAD';
    const headers = { Accept: 'application/json' };
    if (options.session) headers.Cookie = options.session;
    if (isWrite && this.#me !== undefined) headers['X-Kanban-User'] = this.#me.username;
    if (isWrite && options.body !== undefined) headers['Content-Type'] = 'application/json';

    let body;
    if (options.body !== undefined) {
      body = typeof options.body === 'string' || Buffer.isBuffer(options.body)
        ? options.body
        : JSON.stringify(options.body);
    }

    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);

    try {
      return await fetch(this.baseUrl + path, {
        method,
        headers: { ...headers, ...options.headers },
        body,
        signal,
        redirect: 'error',
        cache: 'no-store',
      });
    } catch (error) {
      throw this.#transportError(error, isWrite, options.signal?.aborted === true);
    }
  }

  /**
   * Turn a fetch rejection into a KanbanError that tells the model what is safe to do next.
   * @param {unknown} error - rejection reason.
   * @param {boolean} isWrite - whether the request could have changed server state.
   * @param {boolean} aborted - whether the caller cancelled.
   */
  #transportError(error, isWrite, aborted) {
    if (aborted) return new KanbanError('操作已取消。', { code: 'ABORTED', cause: error });
    const name = error?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new KanbanError(
        isWrite
          ? '请求超时，服务器可能已经写入。请先查询确认，不要直接重复提交。'
          : '请求超时，请重试。',
        { code: isWrite ? 'WRITE_UNKNOWN' : 'TIMEOUT', cause: error },
      );
    }
    if (name === 'TypeError' && String(error?.message ?? '').toLowerCase().includes('redirect')) {
      return new KanbanError('看板服务器返回了重定向，插件不会跟随携带凭据的跳转。', {
        code: 'BAD_RESPONSE',
        cause: error,
      });
    }
    return new KanbanError(
      isWrite
        ? '无法连接看板服务器，写入结果未知。请先查询确认后再决定是否重试。'
        : '无法连接看板服务器，请检查网络或看板地址。',
      { code: isWrite ? 'WRITE_UNKNOWN' : 'NETWORK', cause: error },
    );
  }

  /**
   * Decode a successful JSON response.
   * @param {Response} response - successful response.
   */
  async #decodeJson(response) {
    const text = await response.text();
    if (text === '') return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new KanbanError('看板返回了无法解析的内容。', { code: 'BAD_RESPONSE', status: response.status });
    }
  }

  /**
   * Build a typed error from a non-2xx response.
   * @param {Response} response - failed response.
   * @param {boolean} isWrite - whether the request was a write.
   */
  async #errorFor(response, isWrite) {
    let body;
    try {
      const text = await response.text();
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    const message = typeof body?.error === 'string' && body.error !== '' ? body.error : undefined;
    const code = STATUS_CODES[response.status] ?? (isWrite ? 'WRITE_UNKNOWN' : 'ERROR');
    const retryAfter = response.headers.get('retry-after') ?? undefined;

    const suffix = (() => {
      switch (response.status) {
        case 401: return '会话已失效，插件已尝试重新登录；若仍失败请检查看板密码。';
        case 403: return '当前账号没有该权限，或请求来源被服务器拒绝。';
        case 409: return '看板已被其他客户端修改，请重新读取后再提交。';
        case 413: return '请求或文件超过服务器限制。';
        case 429: return retryAfter === undefined
          ? '请求过于频繁，请稍后再试。'
          : `请求过于频繁，请在 ${retryAfter} 秒后重试。`;
        case 500:
        case 502:
        case 503:
        case 504:
          return isWrite
            ? '服务器错误，写入结果未知。请先查询确认。'
            : '服务器暂时无法完成请求，请稍后再试。';
        default: return '';
      }
    })();

    return new KanbanError(
      [message ?? `看板请求失败（HTTP ${response.status}）`, suffix].filter(Boolean).join(' '),
      { code, status: response.status, body, retryAfter },
    );
  }

  /** Current board state with its version. */
  async getState(options) {
    return this.#request('/api/state', { ...options, timeoutMs: options?.timeoutMs ?? this.timeoutMs });
  }

  /**
   * Compare-and-write the complete state.
   * @param {number} version - version the snapshot was read at.
   * @param {object} state - complete state.
   * @param {object} [options] - call options.
   */
  async putState(version, state, options = {}) {
    if (!Number.isInteger(version) || version < 0) {
      throw new KanbanError('内部错误：写回看板时缺少有效版本号。', { code: 'INTERNAL' });
    }
    return this.#request('/api/state', {
      method: 'PUT',
      body: { version, state },
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
  }

  /** Authenticated board health. */
  async health(options) {
    return this.#request('/api/health', options);
  }

  /** API export document (JSON). */
  async exportState(options) {
    return this.#request('/api/export', options);
  }

  /**
   * Log out and drop the cached session.
   * @param {object} [options] - call options.
   */
  async logout(options = {}) {
    try {
      await this.#request('/api/logout', { ...options, method: 'POST', body: {} });
    } finally {
      this.resetSession();
    }
  }

  /**
   * Project README document and its own version.
   * @param {string} project - project key.
   * @param {object} [options] - call options.
   */
  async getReadme(project, options = {}) {
    return this.#request(`/api/project/readme?project=${encodeURIComponent(project)}`, options);
  }

  /**
   * Replace a project README.
   * @param {string} project - project key.
   * @param {string} content - complete new content.
   * @param {number} version - README version read before the edit.
   * @param {object} [options] - call options.
   */
  async setReadme(project, content, version, options = {}) {
    return this.#request('/api/project/readme', {
      ...options,
      method: 'POST',
      body: { project, content, version },
    });
  }

  /**
   * Personal Inbox page.
   * @param {object} query - list parameters.
   * @param {object} [options] - call options.
   */
  async listPersonalInbox(query, options = {}) {
    const params = new URLSearchParams();
    if (query.q) params.set('q', query.q);
    if (query.mode) params.set('mode', query.mode);
    params.set('archived', query.archived ? '1' : '0');
    params.set('offset', String(query.offset ?? 0));
    return this.#request(`/api/personal-inbox?${params}`, {
      ...options,
      timeoutMs: query.mode === 'semantic' ? Math.max(this.timeoutMs, 60_000) : this.timeoutMs,
    });
  }

  /** Personal Inbox indexing revision. */
  async personalInboxStatus(options) {
    return this.#request('/api/personal-inbox/status', options);
  }

  /**
   * Deliver text and/or a link to the personal Inbox.
   * @param {object} payload - delivery fields.
   * @param {object} [options] - call options.
   */
  async addToPersonalInbox(payload, options = {}) {
    return this.#request('/api/personal-inbox/add', { ...options, method: 'POST', body: payload });
  }

  /**
   * Archive or restore a personal Inbox item.
   * @param {object} payload - archive payload.
   * @param {object} [options] - call options.
   */
  async archivePersonalInbox(payload, options = {}) {
    return this.#request('/api/personal-inbox/archive', { ...options, method: 'POST', body: payload });
  }

  /**
   * Permanently delete a personal Inbox item.
   * @param {string} id - item id.
   * @param {object} [options] - call options.
   */
  async deletePersonalInbox(id, options = {}) {
    return this.#request('/api/personal-inbox/delete', { ...options, method: 'POST', body: { id } });
  }

  /**
   * Upload a raw file to the personal Inbox (not multipart).
   * @param {object} file - `{ filename, data, requestId, sourceUrl }`.
   * @param {object} [options] - call options.
   */
  async uploadPersonalInbox(file, options = {}) {
    return this.#upload('/api/personal-inbox/upload', file, {}, options);
  }

  /**
   * Download a personal Inbox attachment.
   * @param {string} id - item id.
   * @param {object} [options] - call options.
   */
  async downloadPersonalInbox(id, options = {}) {
    return this.#request(`/api/personal-inbox/file?id=${encodeURIComponent(id)}`, {
      ...options,
      parse: 'buffer',
    });
  }

  /**
   * Project knowledge base page (`/api/inbox`).
   * @param {string} project - project key.
   * @param {object} query - archived/offset.
   * @param {object} [options] - call options.
   */
  async listProjectInbox(project, query = {}, options = {}) {
    const params = new URLSearchParams({
      project,
      archived: query.archived ? '1' : '0',
      offset: String(query.offset ?? 0),
    });
    return this.#request(`/api/inbox?${params}`, options);
  }

  /**
   * Add a note or link to a project knowledge base.
   * @param {object} payload - `{ project, kind, title, content }`.
   * @param {object} [options] - call options.
   */
  async addToProjectInbox(payload, options = {}) {
    return this.#request('/api/inbox/add', {
      ...options,
      method: 'POST',
      body: {
        context: { project: payload.project },
        kind: payload.kind,
        title: payload.title ?? '',
        content: payload.content,
      },
    });
  }

  /**
   * Archive or restore a project knowledge item.
   * @param {string} id - item id.
   * @param {boolean} archived - target state.
   * @param {object} [options] - call options.
   */
  async archiveProjectInbox(id, archived, options = {}) {
    return this.#request('/api/inbox/archive', {
      ...options,
      method: 'POST',
      body: { id, archived: Boolean(archived) },
    });
  }

  /**
   * Upload a raw file into a project knowledge base.
   * @param {string} project - project key.
   * @param {object} file - `{ filename, data, requestId }`.
   * @param {object} [options] - call options.
   */
  async uploadProjectInbox(project, file, options = {}) {
    return this.#upload('/api/inbox/upload', file, { 'X-Project': project }, options);
  }

  /**
   * Download a project knowledge attachment.
   * @param {string} id - item id.
   * @param {object} [options] - call options.
   */
  async downloadProjectInbox(id, options = {}) {
    return this.#request(`/api/inbox/file?id=${encodeURIComponent(id)}`, {
      ...options,
      parse: 'buffer',
    });
  }

  /**
   * Project knowledge ZIP export.
   * @param {string} project - project key.
   * @param {object} [options] - call options.
   */
  async exportProjectInbox(project, options = {}) {
    return this.#request(`/api/inbox/export?project=${encodeURIComponent(project)}`, {
      ...options,
      parse: 'buffer',
      timeoutMs: Math.max(this.timeoutMs, 90_000),
    });
  }

  /** Admin account list. */
  async listAccounts(options) {
    return this.#request('/api/accounts', options);
  }

  /**
   * Enable or disable an account (no password handling in this plugin).
   * @param {object} payload - `{ action, username }`.
   * @param {object} [options] - call options.
   */
  async updateAccount(payload, options = {}) {
    return this.#request('/api/accounts', { ...options, method: 'POST', body: payload });
  }

  /**
   * Raw binary upload with the header contract the server expects.
   * @param {string} path - API path.
   * @param {object} file - `{ filename, data, requestId, sourceUrl }`.
   * @param {Record<string,string>} extraHeaders - additional headers.
   * @param {object} options - call options.
   */
  async #upload(path, file, extraHeaders, options) {
    const data = file.data;
    if (!Buffer.isBuffer(data)) throw new KanbanError('内部错误：上传内容必须是二进制数据。', { code: 'INTERNAL' });
    const headers = {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.filename),
      'X-Request-Id': file.requestId,
      'X-Capture-Source': 'deepseek-harness',
      ...(file.sourceUrl ? { 'X-Source-Url': encodeURIComponent(file.sourceUrl) } : {}),
      ...extraHeaders,
    };
    const timeout = AbortSignal.timeout(Math.max(this.timeoutMs, 120_000));
    const signal = options?.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    await this.#ensureSession(options);
    let response = await this.#raw(path, { method: 'POST', body: data, headers, signal, session: this.#session });
    if (response.status === 401) {
      this.resetSession();
      await this.#ensureSession(options);
      response = await this.#raw(path, { method: 'POST', body: data, headers, signal, session: this.#session });
    }
    if (!response.ok) throw await this.#errorFor(response, true);
    const json = await this.#decodeJson(response);
    return Object.assign({}, json, { httpStatus: response.status });
  }
}
