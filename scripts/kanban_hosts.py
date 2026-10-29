"""Per-account host inventory and write-only, per-host telemetry credentials."""
import hashlib
import ipaddress
import json
import math
import secrets
import time
from uuid import uuid4
from urllib.parse import urlsplit

HOST_GET = '/api/hosts'
HOST_POST = {'/api/hosts/manage', '/api/hosts/report'}
OFFLINE_AFTER = 180

# A cloud agent has no telemetry agent; a successful probe is its heartbeat.
AGENT_OFFLINE_AFTER = 1800

# Fixed vocabulary: a capability tag is how a task asks for a machine, so free-form
# synonyms ("gpu" vs "cuda") would silently break matching.
CAPABILITIES = (
    'rea', 'embedded', 'cuda', 'draw', 'video',
    'build', 'test', 'deploy', 'data', 'edge',
    # Cloud agents: managed sandboxes that research, browse and generate files.
    'research',
)

# Actions the console may run on a host. `raw` stays off unless someone opts in.
CONTROL_ACTIONS = ('probe', 'run', 'restart', 'deploy', 'headless', 'raw')

SHELLS = ('posix', 'powershell')


def setup_hosts(conn):
    conn.execute('''CREATE TABLE IF NOT EXISTS managed_host (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'other', notes TEXT NOT NULL DEFAULT '',
      token_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
      last_seen INTEGER NOT NULL DEFAULT 0, report TEXT NOT NULL DEFAULT '{}',
      archived INTEGER NOT NULL DEFAULT 0)''')
    if 'public_address' not in {r[1] for r in conn.execute('PRAGMA table_info(managed_host)')}:
        conn.execute("ALTER TABLE managed_host ADD COLUMN public_address TEXT NOT NULL DEFAULT ''")
    for column in ('ssh_command', 'ssh_notes', 'capabilities', 'control', 'agents'):
        if column not in {r[1] for r in conn.execute('PRAGMA table_info(managed_host)')}:
            conn.execute("ALTER TABLE managed_host ADD COLUMN "+column+" TEXT NOT NULL DEFAULT ''")
    for column, ddl in (('shell', "TEXT NOT NULL DEFAULT 'posix'"),
                        ('cluster', 'INTEGER NOT NULL DEFAULT 0'),
                        ('last_probe', 'INTEGER NOT NULL DEFAULT 0'),
                        # A cloud agent has no ssh: it is addressed over HTTP through
                        # the relay, so it carries its own transport and target id.
                        ('transport', "TEXT NOT NULL DEFAULT 'ssh'"),
                        ('agent_id', "TEXT NOT NULL DEFAULT ''"),
                        ('quota', "TEXT NOT NULL DEFAULT '{}'")):
        if column not in {r[1] for r in conn.execute('PRAGMA table_info(managed_host)')}:
            conn.execute("ALTER TABLE managed_host ADD COLUMN "+column+" "+ddl)
    conn.execute('CREATE INDEX IF NOT EXISTS managed_host_owner ON managed_host(username,archived)')


def text(value, limit):
    if not isinstance(value, str) or len(value) > limit or any(ord(c) < 32 and c not in '\n\t' for c in value):
        raise ValueError('字段格式或长度不正确')
    return value.strip()


def tag_text(value, limit):
    """Validate a short single-token field (an agent id, a transport label)."""
    if value is None or value == '':
        return ''
    text_value = text(value, limit)
    if any(ch in text_value for ch in ' \t\n\r"\''):
        raise ValueError('字段不能包含空白或引号')
    return text_value


def tag_list(value, allowed, label):
    """Validate a tag list against the fixed vocabulary, rejecting unknown tags."""
    if not isinstance(value, list):
        raise ValueError(label + '必须是数组')
    out = []
    for item in value:
        tag = str(item or '').strip()
        if tag == '':
            continue
        if tag not in allowed:
            raise ValueError('不支持的' + label + '：' + tag)
        if tag not in out:
            out.append(tag)
    return out


def public_address(value):
    value = text(value, 64)
    if value:
        try:
            address = ipaddress.ip_address(value)
        except ValueError:
            raise ValueError('公网 IP 格式不正确')
        if not address.is_global:
            raise ValueError('请填写公网 IP，内网地址由采集程序自动记录')
        return str(address)
    return ''


def number(value, maximum=10**18):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= maximum:
        raise ValueError('采集数值不正确')
    return value


def clean_report(payload):
    if payload.get('schema') != 1:
        raise ValueError('不支持的采集版本')
    result = {'schema': 1}
    for key in ('hostname', 'os', 'release', 'arch', 'agentVersion'):
        result[key] = text(payload.get(key, ''), 200)
    for key in ('cpuPercent', 'memoryPercent', 'diskPercent'):
        result[key] = number(payload.get(key), 100)
    for key in ('memoryTotal', 'diskTotal', 'uptimeSeconds', 'cpuCount'):
        result[key] = number(payload.get(key))
    for key, limit in (('addresses', 32), ('warnings', 20)):
        values = payload.get(key, [])
        if not isinstance(values, list) or len(values) > limit:
            raise ValueError('采集列表过长')
        result[key] = [text(v, 300) for v in values]
    services = payload.get('services', [])
    if not isinstance(services, list) or len(services) > 1000:
        raise ValueError('服务列表过长')
    result['services'] = []
    for item in services:
        if not isinstance(item, dict):
            raise ValueError('服务格式不正确')
        result['services'].append({
            'name': text(item.get('name', ''), 200),
            'address': text(item.get('address', ''), 200),
            'port': number(item.get('port'), 65535),
            'pid': number(item.get('pid'), 2**32),
            'kind': text(item.get('kind', 'listener'), 40),
            'state': text(item.get('state', 'running'), 60),
        })
    return result


def tags(value):
    """Read a comma-separated tag column as a filtered list."""
    return [part for part in (value or '').split(',') if part]


def public_host(row, now):
    item = {k: row[k] for k in ('id', 'name', 'kind', 'notes', 'created', 'last_seen')}
    item['publicAddress'] = row['public_address']
    item['sshCommand'] = row['ssh_command']
    item['sshNotes'] = row['ssh_notes']
    item['cluster'] = bool(row['cluster'])
    item['capabilities'] = tags(row['capabilities'])
    item['control'] = tags(row['control'])
    item['shell'] = row['shell'] or 'posix'
    item['transport'] = row['transport'] or 'ssh'
    item['agentId'] = row['agent_id']
    try:
        item['quota'] = json.loads(row['quota'] or '{}')
    except ValueError:
        item['quota'] = {}
    item['lastProbe'] = row['last_probe']
    try:
        item['agents'] = json.loads(row['agents'] or '{}')
    except ValueError:
        item['agents'] = {}
    if (row['transport'] or 'ssh') == 'http' or row['kind'] == 'agent':
        probed = row['last_probe'] or 0
        item['status'] = 'pending' if not probed else 'online' if now-probed <= AGENT_OFFLINE_AFTER else 'offline'
    else:
        item['status'] = 'pending' if not row['last_seen'] else 'online' if now-row['last_seen'] <= OFFLINE_AFTER else 'offline'
    item['report'] = json.loads(row['report'])
    return item


class HostMixin:
    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in HOST_POST:
            return super().do_POST()
        if path == '/api/hosts/report':
            # This credential can only replace its own host's telemetry.
            auth = self.headers.get('Authorization', '')
            if not auth.startswith('Bearer ') or len(auth) > 200:
                self.close_connection = True
                return self._json(401, {'error': '主机鉴权失败'})
            digest = hashlib.sha256(auth[7:].encode()).hexdigest()
            with self.server.db_lock:
                conn = self.server.db_conn
                setup_hosts(conn)
                row = conn.execute('SELECT h.id,h.last_seen FROM managed_host h JOIN auth_user u ON u.username=h.username WHERE h.token_hash=? AND h.archived=0 AND u.enabled=1', (digest,)).fetchone()
            if not row:
                self.close_connection = True
                return self._json(401, {'error': '主机令牌已停用或不存在'})
            limit = 256*1024
        else:
            if not self._require_auth():
                self.close_connection = True
                return
            if self.headers.get('X-Kanban-User') != self.current_user['username']:
                self.close_connection = True
                return self._json(401, {'error': '账号已改变，请刷新页面'})
            limit = 16384
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            length = 0
        if not 0 < length <= limit:
            self.close_connection = True
            return self._json(413, {'error': '请求内容过大或为空'})
        payload = self._read_json()
        if payload is None:
            return
        try:
            if path == '/api/hosts/report':
                report = clean_report(payload)
                with self.server.db_lock:
                    # Recheck the token: rotation/archival may occur while reading a request.
                    result = self.server.db_conn.execute('UPDATE managed_host SET report=?,last_seen=? WHERE id=? AND token_hash=? AND archived=0 AND EXISTS(SELECT 1 FROM auth_user WHERE username=managed_host.username AND enabled=1)', (json.dumps(report, ensure_ascii=False), int(time.time()), row['id'], digest))
                    if not result.rowcount:
                        return self._json(401, {'error': '主机令牌已停用'})
                return self._json(200, {'ok': True, 'interval': 60})
            return self._hosts_manage(payload)
        except (ValueError, TypeError) as error:
            return self._json(400, {'error': str(error)})

    def _hosts_get(self):
        with self.server.db_lock:
            conn = self.server.db_conn
            setup_hosts(conn)
            rows = conn.execute('SELECT * FROM managed_host WHERE username=? AND archived=0 ORDER BY created,id', (self.current_user['username'],)).fetchall()
        return self._json(200, {'hosts': [public_host(row, int(time.time())) for row in rows], 'offlineAfter': OFFLINE_AFTER, 'serverTime': int(time.time())})

    def _hosts_manage(self, payload):
        action = payload.get('action')
        owner = self.current_user['username']
        with self.server.db_lock:
            conn = self.server.db_conn
            setup_hosts(conn)
            if action == 'create':
                name = text(payload.get('name', ''), 100)
                if not name:
                    raise ValueError('请填写主机名称')
                kind = payload.get('kind', 'other')
                if kind not in ('windows', 'mac', 'linux', 'box', 'agent', 'other'):
                    raise ValueError('请选择主机类型')
                token, ident = 'kh_' + secrets.token_urlsafe(32), uuid4().hex
                conn.execute('INSERT INTO managed_host(id,username,name,kind,notes,token_hash,created) VALUES(?,?,?,?,?,?,?)', (ident, owner, name, kind, text(payload.get('notes', ''), 4000), hashlib.sha256(token.encode()).hexdigest(), int(time.time())))
                return self._json(200, {'id': ident, 'token': token})
            row = conn.execute('SELECT * FROM managed_host WHERE id=? AND username=? AND archived=0', (str(payload.get('id', '')), owner)).fetchone()
            if not row:
                return self._json(404, {'error': '主机不存在'})
            if action == 'update':
                name = text(payload.get('name', row['name']), 100)
                if not name:
                    raise ValueError('请填写主机名称')
                cluster = row['cluster']
                if 'cluster' in payload:
                    cluster = 1 if payload.get('cluster') else 0
                capabilities = row['capabilities']
                if 'capabilities' in payload:
                    capabilities = ','.join(tag_list(payload.get('capabilities'), CAPABILITIES, '能力'))
                control = row['control']
                if 'control' in payload:
                    control = ','.join(tag_list(payload.get('control'), CONTROL_ACTIONS, '动作'))
                shell = row['shell'] or 'posix'
                if 'shell' in payload:
                    shell = payload.get('shell') if payload.get('shell') in SHELLS else shell
                transport = row['transport'] or 'ssh'
                if 'transport' in payload:
                    requested = payload.get('transport')
                    if requested not in ('ssh', 'http'):
                        raise ValueError('不支持的传输方式：' + str(requested))
                    transport = requested
                agent_id = row['agent_id'] or ''
                if 'agentId' in payload:
                    agent_id = tag_text(payload.get('agentId'), 120)
                quota = row['quota'] or '{}'
                if 'quota' in payload:
                    candidate = payload.get('quota')
                    if not isinstance(candidate, dict):
                        raise ValueError('配额必须是对象')
                    encoded = json.dumps(candidate, ensure_ascii=False)
                    if len(encoded) > 2000:
                        raise ValueError('配额配置过大')
                    quota = encoded
                agents = row['agents'] or '{}'
                last_probe = row['last_probe']
                if 'agents' in payload:
                    probe = payload.get('agents')
                    if not isinstance(probe, dict):
                        raise ValueError('探测结果格式不正确')
                    encoded = json.dumps(probe, ensure_ascii=False)
                    if len(encoded) > 4000:
                        raise ValueError('探测结果过大')
                    agents, last_probe = encoded, int(time.time())
                conn.execute('UPDATE managed_host SET name=?,notes=?,public_address=?,ssh_command=?,ssh_notes=?,cluster=?,capabilities=?,control=?,shell=?,agents=?,last_probe=?,transport=?,agent_id=?,quota=? WHERE id=?', (name, text(payload.get('notes', row['notes']), 4000), public_address(payload.get('publicAddress', row['public_address'])), text(payload.get('sshCommand',row['ssh_command']), 2000), text(payload.get('sshNotes',row['ssh_notes']), 4000), cluster, capabilities, control, shell, agents, last_probe, transport, agent_id, quota, row['id']))
            elif action == 'rotate':
                token = 'kh_' + secrets.token_urlsafe(32)
                conn.execute('UPDATE managed_host SET token_hash=?,last_seen=0 WHERE id=?', (hashlib.sha256(token.encode()).hexdigest(), row['id']))
                return self._json(200, {'id': row['id'], 'token': token})
            elif action == 'archive':
                conn.execute('UPDATE managed_host SET archived=1 WHERE id=?', (row['id'],))
            else:
                raise ValueError('不支持的操作')
        return self._json(200, {'ok': True})
