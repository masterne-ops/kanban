"""Write-only, per-account Inbox capture tokens and personal Inbox UI endpoints."""
import hashlib
import json
import secrets
import time
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit, quote

MAX_FILE=25*1024*1024
SESSION_POST={'/api/capture-tokens','/api/personal-inbox/archive','/api/personal-inbox/delete','/api/personal-inbox/add','/api/personal-inbox/upload'}
SESSION_GET={'/api/capture-tokens','/api/personal-inbox','/api/personal-inbox/file','/api/personal-inbox/status'}
PUBLIC_POST={'/api/capture','/api/capture/file'}

def setup_tokens(conn):
    conn.executescript('''CREATE TABLE IF NOT EXISTS capture_token(
      hash TEXT PRIMARY KEY,id TEXT NOT NULL UNIQUE,username TEXT NOT NULL,name TEXT NOT NULL,
      created INTEGER NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,
      last_used INTEGER NOT NULL DEFAULT 0,window_start INTEGER NOT NULL DEFAULT 0,window_count INTEGER NOT NULL DEFAULT 0);''')

def setup_inbox(conn):
    conn.executescript('''CREATE TABLE IF NOT EXISTS personal_inbox(
      id TEXT PRIMARY KEY,kind TEXT NOT NULL,title TEXT NOT NULL,content TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',filename TEXT NOT NULL DEFAULT '',size INTEGER NOT NULL DEFAULT 0,
      digest TEXT NOT NULL DEFAULT '',source TEXT NOT NULL,source_url TEXT NOT NULL DEFAULT '',
      request_id TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,created INTEGER NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0);''')
    columns={r[1] for r in conn.execute('PRAGMA table_info(personal_inbox)')}
    for name in ('archive_project','project_entry'):
        if name not in columns:conn.execute("ALTER TABLE personal_inbox ADD COLUMN "+name+" TEXT NOT NULL DEFAULT ''")

def archive_to_project(handler,conn,payload):
    from kanban_server import read_state
    from kanban_extensions import setup
    import shutil
    if not isinstance(payload.get('archived'),bool):raise ValueError('归档状态不正确')
    ident=bounded(payload.get('id',''),64,True)
    item=conn.execute('SELECT * FROM personal_inbox WHERE id=?',(ident,)).fetchone()
    if not item:raise ValueError('内容不存在，请刷新重试')
    if not payload.get('archived'):
        conn.execute('UPDATE personal_inbox SET archived=0 WHERE id=?',(ident,));return
    project=bounded(payload.get('project',''),100)
    if not project:raise ValueError('请先选择目标项目，才能归档')
    _,state=read_state(conn)
    if not state or not any(b['key']==project for b in state['boards']):raise ValueError('请选择当前账号下有效的目标项目')
    setup(conn)
    entry=item['project_entry'] or secrets.token_hex(16)
    exists=conn.execute('SELECT id FROM project_inbox WHERE id=?',(entry,)).fetchone()
    file=None
    if item['kind']=='file' and not exists:
        used=conn.execute('SELECT COALESCE(SUM(size),0) FROM project_inbox').fetchone()[0]
        if used+item['size']>1024**3:raise ValueError('项目知识库附件空间不足')
        root=handler._capture_root(conn).parent/'uploads';root.mkdir(exist_ok=True,mode=0o700)
        file=root/entry
        try:
            shutil.copyfile(handler._capture_root(conn)/ident,file);file.chmod(0o600)
        except Exception:
            file.unlink(missing_ok=True);raise
    content='\n'.join(x for x in (item['content'],item['url'],item['source_url']) if x)
    try:
        conn.execute('BEGIN IMMEDIATE')
        if exists:conn.execute('UPDATE project_inbox SET project=?,context=?,archived=0 WHERE id=?',(project,json.dumps({'project':project,'personal_inbox_id':ident}),entry))
        else:conn.execute('INSERT INTO project_inbox(id,project,kind,title,content,context,filename,size,digest,created) VALUES(?,?,?,?,?,?,?,?,?,?)',(entry,project,item['kind'],item['title'],content,json.dumps({'project':project,'personal_inbox_id':ident}),item['filename'],item['size'],item['digest'],item['created']))
        conn.execute('UPDATE personal_inbox SET archived=1,archive_project=?,project_entry=? WHERE id=?',(project,entry,ident))
        conn.execute('COMMIT')
    except Exception:
        if conn.in_transaction:conn.execute('ROLLBACK')
        if file:file.unlink(missing_ok=True)
        raise

def bounded(value,limit,required=False):
    if not isinstance(value,str) or len(value)>limit or (required and not value.strip()):raise ValueError('内容格式不正确或过长')
    return value.strip()

def valid_url(value):
    value=bounded(value,4096)
    if value and (urlsplit(value).scheme not in ('https','http') or not urlsplit(value).netloc):raise ValueError('链接必须是完整的HTTP/HTTPS地址')
    return value

class CaptureMixin:
    def _capture_conn(self):
        conn=self._workspace_conn();setup_inbox(conn);from kanban_index import setup;setup(conn);return conn

    def _capture_root(self,conn):
        return Path(conn.execute('PRAGMA database_list').fetchone()[2]).parent/'personal-uploads'

    def _capture_auth(self):
        auth=self.headers.get('Authorization','')
        if not auth.startswith('Bearer ') or len(auth)>256:
            self.close_connection=True;self._json(401,{'error':'请提供有效的个人投递令牌'});return False
        digest=hashlib.sha256(auth[7:].encode()).hexdigest();now=int(time.time())
        with self.server.db_lock:
            conn=self.server.db_conn;setup_tokens(conn)
            row=conn.execute('SELECT t.*,u.is_admin,u.workspace,u.enabled FROM capture_token t JOIN auth_user u ON u.username=t.username WHERE t.hash=?',(digest,)).fetchone()
            if not row or row['revoked'] or row['expires']<=now or not row['enabled']:
                self.close_connection=True;self._json(401,{'error':'投递令牌无效、已过期或账号已停用'});return False
            count=row['window_count'] if row['window_start']>now-60 else 0
            start=row['window_start'] if row['window_start']>now-60 else now
            if count>=60:self.close_connection=True;self._json(429,{'error':'每分钟最多投递60次'},{'Retry-After':'60'});return False
            conn.execute('UPDATE capture_token SET window_start=?,window_count=?,last_used=? WHERE hash=?',(start,count+1,now,digest))
            self.capture_token_hash=digest
            self.current_user={'username':row['username'],'is_admin':row['is_admin'],'workspace':row['workspace']}
        return True

    def _capture_get(self,path):
        try:
            with self.server.db_lock:
                if path=='/api/capture-tokens':
                    conn=self.server.db_conn;setup_tokens(conn)
                    rows=conn.execute('SELECT id,name,created,expires,revoked,last_used FROM capture_token WHERE username=? ORDER BY created DESC',(self.current_user['username'],)).fetchall()
                    return self._json(200,{'tokens':[dict(r) for r in rows]})
                conn=self._capture_conn();query=parse_qs(urlsplit(self.path).query)
                if path=='/api/personal-inbox/status':
                    rows=conn.execute('SELECT p.id,p.archived,p.archive_project,i.status,length(i.ocr_text),length(i.vector) FROM personal_inbox p LEFT JOIN personal_index i ON i.id=p.id ORDER BY p.id').fetchall()
                    revision=hashlib.sha256(json.dumps([tuple(r) for r in rows]).encode()).hexdigest()
                    return self._json(200,{'revision':revision})
                if path=='/api/personal-inbox/file':
                    row=conn.execute('SELECT id,filename FROM personal_inbox WHERE id=? AND kind="file"',(query.get('id',[''])[0],)).fetchone()
                    if not row:return self._json(404,{'error':'文件不存在'})
                    content=(self._capture_root(conn)/row['id']).read_bytes()
                    return self._send(200,content,'application/octet-stream',{'Content-Disposition':"attachment; filename*=UTF-8''"+quote(row['filename']),'Content-Security-Policy':"sandbox; default-src 'none'"})
                archived=int(query.get('archived',['0'])[0]=='1');offset=max(0,int(query.get('offset',['0'])[0]))
                from kanban_index import search,ranked,call
                q=bounded(query.get('q',[''])[0],500);mode=query.get('mode',['keyword'])[0]
                rows=search(conn,q,None if q and not archived else archived);warning=''
                target=bounded(query.get('id',[''])[0],64)
                if target:rows=[row for row in rows if row['id']==target]
                pending=conn.execute('SELECT COUNT(*) FROM personal_inbox p LEFT JOIN personal_index i ON p.id=i.id WHERE i.status IS NULL OR i.status!="ready"').fetchone()[0]
            # Remote search must not hold the shared database lock.
            if q and mode=='semantic':
                try:
                    owner='admin' if self.current_user['username']=='admin' else self.current_user['workspace']
                    result=call({'action':'query','owner':owner,'query':q},timeout=20)
                    rows=ranked(rows,result);warning=result.get('warning','')
                except Exception:rows=[r for r in rows if r['_keyword']];warning='语义检索暂不可用，已使用关键词搜索。'
            elif q:rows=[r for r in rows if r['_keyword']]
            total=len(rows);rows=rows[offset:offset+100]
            for row in rows:
                for key in ('vector','external_id','_keyword','fingerprint','request_id','digest'):row.pop(key,None)
            return self._json(200,{'items':rows,'more':offset+100<total,'total':total,'username':self.current_user['username'],'warning':warning,'pending':pending})
        except (ValueError,TypeError):return self._json(400,{'error':'请求格式不正确'})
        except Exception:return self._json(500,{'error':'读取失败，请重试'})

    def _capture_post(self,path,token=False):
        self.capture_token_hash=None
        if token:
            if not self._capture_auth():return
        else:
            if not self._require_auth():self.close_connection=True;return
            if self.headers.get('X-Kanban-User')!=self.current_user['username']:
                self.close_connection=True;return self._json(401,{'error':'登录账号已改变，请刷新页面'})
        try:
            if path in ('/api/capture/file','/api/personal-inbox/upload'):
                if not self._same_origin():self.close_connection=True;return self._json(403,{'error':'请求来源不允许'})
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=MAX_FILE:self.close_connection=True;return self._json(413,{'error':'单个文件须为1字节至25MB'})
                filename=bounded(unquote(self.headers.get('X-File-Name','')),255,True).replace('\\','/').split('/')[-1]
                if not filename or any(ord(c)<32 for c in filename):raise ValueError()
                payload={'title':filename[:200],'source':self.headers.get('X-Capture-Source','skill' if token else 'web'),'source_url':unquote(self.headers.get('X-Source-Url','')),'request_id':self.headers.get('X-Request-Id','')}
                content=self.rfile.read(size)
                if len(content)!=size:raise ValueError('文件上传不完整')
                return self._capture_store(payload,content,filename)
            payload=self._read_json()
            if payload is None:return
            with self.server.db_lock:
                if path=='/api/capture-tokens':
                    conn=self.server.db_conn;setup_tokens(conn)
                    if payload.get('action')=='revoke':
                        conn.execute('UPDATE capture_token SET revoked=1 WHERE id=? AND username=?',(str(payload.get('id','')),self.current_user['username']))
                        return self._json(200,{'ok':True})
                    if payload.get('action')!='create':raise ValueError('请选择创建或停用')
                    name=bounded(payload.get('name','Agent'),80,True)
                    active=conn.execute('SELECT COUNT(*) FROM capture_token WHERE username=? AND revoked=0 AND expires>?',(self.current_user['username'],int(time.time()))).fetchone()[0]
                    if active>=20:return self._json(400,{'error':'最多保留20个有效令牌，请先停用旧令牌'})
                    secret='kbi_'+secrets.token_urlsafe(32);ident=secrets.token_hex(12);now=int(time.time());expires=now+90*86400
                    conn.execute('INSERT INTO capture_token(hash,id,username,name,created,expires) VALUES(?,?,?,?,?,?)',(hashlib.sha256(secret.encode()).hexdigest(),ident,self.current_user['username'],name,now,expires))
                    return self._json(200,{'token':secret,'id':ident,'username':self.current_user['username'],'expires':expires,'scope':'inbox:write'})
                if path=='/api/personal-inbox/delete':
                    conn=self._capture_conn()
                    row=conn.execute('SELECT id,kind FROM personal_inbox WHERE id=?',(str(payload.get('id','')),)).fetchone()
                    if row:
                        if row['kind']=='file':(self._capture_root(conn)/row['id']).unlink(missing_ok=True)
                        conn.execute('UPDATE personal_index SET deleted=1,status="pending",retry_at=0,ocr_text="",vector="" WHERE id=?',(row['id'],))
                        conn.execute('DELETE FROM personal_inbox WHERE id=?',(row['id'],))
                    return self._json(200,{'ok':True})
                if path=='/api/personal-inbox/archive':
                    conn=self._capture_conn();archive_to_project(self,conn,payload)
                    return self._json(200,{'ok':True})
            return self._capture_store(payload)
        except (ValueError,TypeError) as error:
            self.close_connection=True;return self._json(400,{'error':str(error) or '请求格式不正确'})
        except Exception:
            self.close_connection=True;return self._json(500,{'error':'投递未完成，请使用相同请求编号重试'})

    def _capture_store(self,payload,file_bytes=None,filename=''):
        if any(k in payload for k in ('username','owner','workspace')):raise ValueError('收件账号由鉴权决定，不能指定他人账号')
        request_id=bounded(payload.get('request_id',''),128,True)
        content=bounded(payload.get('text',''),100000);url=valid_url(payload.get('url',''));source_url=valid_url(payload.get('source_url',''))
        source=bounded(payload.get('source','skill'),40,True)
        if any(ord(c)<32 or ord(c)>126 for c in source):raise ValueError('source请使用英文来源名')
        if file_bytes is None and not content and not url:raise ValueError('请提供文字、链接或文件')
        title=bounded(payload.get('title',''),200) or (filename or content[:80] or url[:80])
        digest=hashlib.sha256(file_bytes).hexdigest() if file_bytes is not None else ''
        fingerprint=hashlib.sha256(json.dumps([content,url,title,filename,digest,source,source_url],ensure_ascii=False).encode()).hexdigest()
        with self.server.db_lock:
            if getattr(self,'capture_token_hash',None):
                active=self.server.db_conn.execute('SELECT t.revoked,t.expires,u.enabled FROM capture_token t JOIN auth_user u ON t.username=u.username WHERE t.hash=?',(self.capture_token_hash,)).fetchone()
                if not active or active['revoked'] or active['expires']<=time.time() or not active['enabled']:return self._json(401,{'error':'投递令牌已失效'})
            conn=self._capture_conn()
            existing=conn.execute('SELECT id,fingerprint FROM personal_inbox WHERE request_id=?',(request_id,)).fetchone()
            if existing:
                if existing['fingerprint']!=fingerprint:return self._json(409,{'error':'同一请求编号已用于不同内容，请生成新的请求编号'})
                return self._json(200,{'ok':True,'id':existing['id'],'duplicate':True,'username':self.current_user['username']})
            size=len(file_bytes) if file_bytes is not None else 0
            if size:
                used=conn.execute('SELECT COALESCE(SUM(size),0) FROM personal_inbox').fetchone()[0]
                if used+size>1024**3:return self._json(413,{'error':'个人Inbox附件空间已达1GB'})
            ident=secrets.token_hex(16);root=self._capture_root(conn);file=root/ident
            try:
                if size:
                    root.mkdir(exist_ok=True,mode=0o700)
                    with file.open('xb') as f:f.write(file_bytes)
                    file.chmod(0o600)
                conn.execute('INSERT INTO personal_inbox(id,kind,title,content,url,filename,size,digest,source,source_url,request_id,fingerprint,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',(ident,'file' if size else 'link' if url else 'note',title,content,url,filename,size,digest,source,source_url,request_id,fingerprint,int(time.time())))
            except Exception:
                if size:file.unlink(missing_ok=True)
                raise
            conn.execute('INSERT OR IGNORE INTO personal_index(id) VALUES(?)',(ident,))
        return self._json(201,{'ok':True,'id':ident,'username':self.current_user['username'],'scope':'inbox:write'})
