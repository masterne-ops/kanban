"""Persistent single-user authentication; no plaintext passwords or session tokens on disk."""
import getpass
import sys
import hashlib
import hmac
import json
import os
import secrets
import re
from uuid import uuid4
import time
from http.cookies import SimpleCookie, CookieError
from urllib.parse import urlsplit

COOKIE = 'kanban_session'
LIFETIME = 30 * 86400


def setup_auth(conn):
    conn.executescript('''
      CREATE TABLE IF NOT EXISTS auth_user (
        username TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_session (
        token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_attempt (
        address TEXT PRIMARY KEY, attempts INTEGER NOT NULL, reset_at INTEGER NOT NULL);
    ''')
    # Upgrade existing single-user installations without changing admin data or sessions.
    for table, column, ddl in (
        ('auth_user', 'enabled', 'INTEGER NOT NULL DEFAULT 1'),
        ('auth_user', 'is_admin', 'INTEGER NOT NULL DEFAULT 0'),
        ('auth_user', 'workspace', 'TEXT'),
        ('auth_session', 'username', "TEXT NOT NULL DEFAULT 'admin'"),
    ):
        if column not in {r[1] for r in conn.execute('PRAGMA table_info(' + table + ')')}:
            conn.execute('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + ddl)
    conn.execute("UPDATE auth_user SET is_admin=1 WHERE username='admin'")
    if conn.execute('SELECT 1 FROM auth_user').fetchone():
        return
    password = os.environ.get('KANBAN_INITIAL_PASSWORD')
    if not password and sys.stdin.isatty():
        password = getpass.getpass('首次启动：为 admin 设置登录密码：')
    if not password:
        raise RuntimeError('首次启动请设置 KANBAN_INITIAL_PASSWORD 环境变量；初始化后不再需要。')
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), 600000).hex()
    conn.execute('INSERT INTO auth_user (username,salt,password_hash,is_admin) VALUES (?,?,?,1)', ('admin', salt, digest))


class AuthMixin:
    def _cookie(self, token='', age=LIFETIME):
        secure = self.headers.get('X-Forwarded-Proto') == 'https'
        return f'{COOKIE}={token}; Path={os.environ.get("KANBAN_COOKIE_PATH", "/")}; Max-Age={age}; HttpOnly; SameSite=Strict' + ('; Secure' if secure else '')

    def _token_hash(self):
        try:
            cookie = SimpleCookie(self.headers.get('Cookie', ''))
            token = cookie[COOKIE].value
        except (KeyError, ValueError, CookieError):
            token = ''
        return hashlib.sha256(token.encode()).hexdigest()

    def _authenticated(self):
        with self.server.db_lock:
            row = self.server.db_conn.execute(
                'SELECT u.username,u.is_admin,u.workspace FROM auth_session s '
                'JOIN auth_user u ON u.username=s.username '
                'WHERE s.token_hash=? AND s.expires>? AND u.enabled=1',
                (self._token_hash(), int(time.time()))).fetchone()
        self.current_user = dict(row) if row else None
        return bool(row)

    def _workspace_conn(self):
        # The authenticated identity alone selects the database. No client-supplied user IDs.
        if self.current_user['is_admin']:
            return self.server.db_conn
        workspace = self.current_user['workspace']
        if not workspace or not re.fullmatch(r'[0-9a-f]{32}', workspace):
            raise RuntimeError('Invalid workspace')
        if not hasattr(self.server, 'workspace_conns'):
            self.server.workspace_conns = {}
        if workspace not in self.server.workspace_conns:
            from kanban_server import connect, init_db, write_state, read_state, daily_backup
            path = self.server.db_path.parent / 'workspaces' / workspace / 'kanban.db'
            conn = connect(path)
            init_db(conn, path, seed_defaults=False)
            if read_state(conn)[1] is None:
                write_state(conn, {'boards': [], 'tasks': [], 'types': {}, 'deletedTypes': {}, 'chains': [], 'ui': {'board': 'all'}})
            daily_backup(path)
            self.server.workspace_conns[workspace] = conn
        return self.server.workspace_conns[workspace]

    def _accounts_get(self):
        if not self.current_user['is_admin']:
            return self._json(403, {'error': '只有管理员可以管理账号'})
        with self.server.db_lock:
            rows = self.server.db_conn.execute('SELECT username,enabled,is_admin FROM auth_user ORDER BY is_admin DESC,username').fetchall()
        return self._json(200, {'users': [dict(r) for r in rows]})

    def _accounts_update(self, payload):
        username = payload.get('username', '')
        action = payload.get('action')
        password = payload.get('password', '')
        if not isinstance(username, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{2,39}', username):
            return self._json(400, {'error': '用户名须为3–40位英文字母、数字、点、下划线或短横线'})
        if action not in ('create', 'reset', 'enable', 'disable'):
            return self._json(400, {'error': '不支持的操作'})
        if action in ('create', 'reset') and (not isinstance(password, str) or not 8 <= len(password) <= 200):
            return self._json(400, {'error': '密码须为8–200个字符'})
        with self.server.db_lock:
            conn = self.server.db_conn
            user = conn.execute('SELECT is_admin FROM auth_user WHERE username=?', (username,)).fetchone()
            if action == 'create' and user:
                return self._json(409, {'error': '用户名已存在'})
            if action != 'create' and not user:
                return self._json(404, {'error': '账号不存在'})
            if user and user['is_admin']:
                return self._json(400, {'error': '此处不能修改主管理员账号'})
            conn.execute('BEGIN IMMEDIATE')
            try:
                if action in ('create', 'reset'):
                    salt = secrets.token_hex(16)
                    digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), 600000).hex()
                    if action == 'create':
                        conn.execute('INSERT INTO auth_user (username,salt,password_hash,workspace) VALUES (?,?,?,?)', (username,salt,digest,uuid4().hex))
                    else:
                        conn.execute('UPDATE auth_user SET salt=?,password_hash=? WHERE username=?', (salt,digest,username))
                else:
                    conn.execute('UPDATE auth_user SET enabled=? WHERE username=?', (int(action == 'enable'),username))
                if action in ('reset', 'disable'):
                    conn.execute('DELETE FROM auth_session WHERE username=?', (username,))
                    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='capture_token'").fetchone():
                        conn.execute('UPDATE capture_token SET revoked=1 WHERE username=?',(username,))
                conn.execute('COMMIT')
            except Exception:
                conn.execute('ROLLBACK')
                raise
        return self._json(200, {'ok': True})

    def _require_auth(self):
        if self._authenticated():
            expected = self.headers.get('X-Kanban-User')
            if not expected or expected == self.current_user['username']:
                return True
        if urlsplit(self.path).path.startswith('/api/'):
            self._json(401, {'error': '请重新登录'})
        else:
            self._send(303, b'', 'text/plain', {'Location': 'login'})
        return False

    def _same_origin(self):
        origin = self.headers.get('Origin')
        return (not origin or urlsplit(origin).netloc == self.headers.get('Host')) and self.headers.get('Sec-Fetch-Site') != 'cross-site'

    def _read_json(self):
        if not self._same_origin():
            self.close_connection = True
            self._json(403, {'error': '请求来源不允许'})
            return None
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 8 * 1024 * 1024:
                self.close_connection = True
                self._json(413, {'error': '请求内容过大或为空'})
                return None
            obj = json.loads(self.rfile.read(length))
            if not isinstance(obj, dict):
                raise ValueError()
            return obj
        except (ValueError, UnicodeError):
            self._json(400, {'error': '请求格式不正确'})
            return None

    def do_POST(self):
        path = urlsplit(self.path).path
        from kanban_capture import PUBLIC_POST, SESSION_POST
        if path in PUBLIC_POST:return self._capture_post(path,token=True)
        if path in SESSION_POST:return self._capture_post(path)
        from kanban_extensions import POST_ROUTES
        if path in POST_ROUTES:
            return self._extension_post(path)
        if path == '/api/accounts':
            if not self._require_auth():
                self.close_connection = True
                return
            if not self.current_user['is_admin']:
                self.close_connection = True
                return self._json(403, {'error': '只有管理员可以管理账号'})
            payload = self._read_json()
            if payload is not None:
                return self._accounts_update(payload)
            return
        if path not in ('/api/login', '/api/logout'):
            return self._json(404, {'error': 'not found'})
        payload = self._read_json()
        if payload is None:
            return
        now = int(time.time())
        with self.server.db_lock:
            conn = self.server.db_conn
            if path == '/api/logout':
                conn.execute('DELETE FROM auth_session WHERE token_hash=?', (self._token_hash(),))
                return self._json(200, {'ok': True}, {'Set-Cookie': self._cookie(age=0)})
            address = self.client_address[0] + ':' + str(payload.get('username', ''))[:100]
            attempt = conn.execute('SELECT attempts,reset_at FROM auth_attempt WHERE address=?', (address,)).fetchone()
            if attempt and attempt[0] >= 10 and attempt[1] > now:
                return self._json(429, {'error': '尝试次数过多，请15分钟后重试'}, {'Retry-After': str(attempt[1]-now)})
            row = conn.execute('SELECT * FROM auth_user WHERE username=?', (str(payload.get('username', ''))[:100],)).fetchone()
            password = str(payload.get('password', ''))[:1000]
            salt = row['salt'] if row else '00' * 16
            digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), 600000).hex()
            if not row or not row['enabled'] or not hmac.compare_digest(digest, row['password_hash']):
                count = attempt[0]+1 if attempt and attempt[1] > now else 1
                reset = attempt[1] if attempt and attempt[1] > now else now+900
                conn.execute('INSERT OR REPLACE INTO auth_attempt VALUES (?,?,?)', (address, count, reset))
                return self._json(401, {'error': '用户名或密码不正确'})
            conn.execute('DELETE FROM auth_attempt WHERE address=?', (address,))
            conn.execute('DELETE FROM auth_session WHERE expires<=?', (now,))
            token = secrets.token_urlsafe(32)
            conn.execute('INSERT INTO auth_session (token_hash,expires,username) VALUES (?,?,?)', (hashlib.sha256(token.encode()).hexdigest(), now+LIFETIME,row['username']))
        return self._json(200, {'ok': True}, {'Set-Cookie': self._cookie(token)})
