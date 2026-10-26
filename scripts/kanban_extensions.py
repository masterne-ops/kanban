"""Project Inbox and validated, additive DeepSeek organization workflow."""
import copy
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import sqlite3
import shutil
import tempfile
import zipfile
import time
from urllib.parse import parse_qs, unquote, urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from datetime import datetime, timezone, timedelta

POST_ROUTES = {'/api/project/readme','/api/ai/config','/api/ai/plan','/api/ai/apply','/api/inbox/add','/api/inbox/upload','/api/inbox/archive'}
GET_ROUTES = {'/api/project/readme','/api/ai/config','/api/inbox','/api/inbox/file','/api/inbox/export'}
MAX_FILE = 25 * 1024 * 1024

class InputError(ValueError): pass

def setup(conn):
    conn.executescript('''
      CREATE TABLE IF NOT EXISTS project_readme(project TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS project_inbox (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', context TEXT NOT NULL DEFAULT '{}',
        filename TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS inbox_project ON project_inbox(project,created);
      CREATE TABLE IF NOT EXISTS ai_plan (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, version INTEGER NOT NULL, context TEXT NOT NULL,
        source TEXT NOT NULL, result TEXT NOT NULL, created INTEGER NOT NULL, applied INTEGER NOT NULL DEFAULT 0);
    ''')

def text(value, limit=10000, required=False):
    if not isinstance(value,str) or len(value)>limit or (required and not value.strip()):
        raise InputError('文字格式不正确或内容过长')
    return value.strip()

def context_for(state, raw):
    if not isinstance(raw,dict): raise InputError('请选择项目')
    result={k: str(raw.get(k) or '') for k in ('project','task','branch','node')}
    board=next((b for b in state['boards'] if b['key']==result['project']),None)
    if not board: raise InputError('项目不存在，请刷新后重试')
    task=next((t for t in state['tasks'] if t['id']==result['task'] and t['board']==result['project']),None)
    chain=next((c for c in state.get('chains',[]) if task and c['taskId']==task['id']),{})
    branch=next((b for b in chain.get('branches',[]) if b['id']==result['branch']),None)
    node=next((n for n in (branch or {}).get('nodes',[]) if n['id']==result['node']),None)
    if result['task'] and not task or result['branch'] and not branch or result['node'] and not node:
        raise InputError('所在任务、支线或节点已不存在，请重新选择')
    return result, {'project':board['label'],'task':task,'branch':branch,'node':node}

def validate_plan(raw, ctx):
    if not isinstance(raw,dict) or not isinstance(raw.get('actions'),list) or not 1<=len(raw['actions'])<=30:
        raise InputError('AI没有返回有效整理结果，请重新整理')
    allowed={'task','note'}
    if ctx['task']: allowed.add('branch')
    if ctx['branch']: allowed.add('node')
    if ctx['node']: allowed.add('subtask')
    count=[0]
    def entity(item,kind):
        count[0]+=1
        if count[0]>100 or not isinstance(item,dict): raise InputError('AI拆分内容过多或格式不正确')
        obj={'title':text(item.get('title',''),200,True),'content':text(item.get('content',''))}
        if kind in ('task','subtask'):
            due=text(item.get('due',''),10)
            if due:
                try: datetime.strptime(due,'%Y-%m-%d')
                except ValueError: raise InputError('AI返回了无效日期')
            obj.update(due=due,owner=text(item.get('owner',''),100),expected=text(item.get('expected',''),2000),priority=text(item.get('priority',''),1))
            if obj['priority'] not in ('','高','中','低'): raise InputError('AI优先级不正确')
        child={'task':('branches','branch'),'branch':('nodes','node'),'node':('tasks','subtask')}.get(kind)
        if child:
            values=item.get(child[0],[])
            if not isinstance(values,list): raise InputError('AI层级格式不正确')
            obj[child[0]]=[entity(v,child[1]) for v in values]
        return obj
    actions=[]
    for item in raw['actions']:
        if not isinstance(item,dict) or item.get('kind') not in allowed: raise InputError('AI结果与当前层级不匹配，请重新整理')
        actions.append(dict(kind=item['kind'],**entity(item,item['kind'])))
    return {'summary':text(raw.get('summary',''),1000),'actions':actions}

def add_actions(state, ctx, plan):
    state=copy.deepcopy(state)
    notes=[]
    def entity(raw,kind,where=None):
        where = dict(where or ctx)
        obj={'id':secrets.token_hex(16),'title':raw['title']}
        if kind=='subtask': obj.update(content=raw['content'],due=raw['due'],owner=raw['owner'],expected=raw['expected'],status='todo')
        elif kind=='node':
            where['node']=obj['id']
            obj['tasks']=[entity(x,'subtask',where) for x in raw['tasks']]
        elif kind=='branch':
            where.update(branch=obj['id'],node='')
            obj.update(status='todo',nodes=[entity(x,'node',where) for x in raw['nodes']])
        if kind in ('node','branch') and raw['content']:
            notes.append((raw['title'],raw['content'],where))
        return obj
    task=next((t for t in state['tasks'] if t['id']==ctx['task']),None)
    chain=next((c for c in state['chains'] if task and c['taskId']==task['id']),None)
    if task and not chain:
        chain={'taskId':task['id'],'branches':[]};state['chains'].append(chain)
    branch=next((b for b in (chain or {}).get('branches',[]) if b['id']==ctx['branch']),None)
    node=next((n for n in (branch or {}).get('nodes',[]) if n['id']==ctx['node']),None)
    for action in plan['actions']:
        kind=action['kind']
        if kind=='note': notes.append((action['title'],action['content'] or action['title'],ctx))
        elif kind=='task':
            new={'id':secrets.token_hex(16),'board':ctx['project'],'title':action['title'],'desc':action['content'] + ('\n预期：'+action['expected'] if action['expected'] else ''),'assignee':action['owner'],'due':action['due'],'priority':action['priority'],'status':'todo','type':''}
            state['tasks'].append(new)
            if action['branches']:
                state['chains'].append({'taskId':new['id'],'branches':[entity(x,'branch',dict(ctx,task=new['id'],branch='',node='')) for x in action['branches']]})
        elif kind=='branch': chain['branches'].append(entity(action,'branch'))
        elif kind=='node': branch['nodes'].append(entity(action,'node'))
        elif kind=='subtask': node['tasks'].append(entity(action,'subtask'))
    return state,notes

class ExtensionMixin:
    def _ext_db(self):
        conn=self._workspace_conn();setup(conn);return conn

    def _ext_path(self,conn):
        return Path(conn.execute('PRAGMA database_list').fetchone()[2]).parent

    def _config_path(self):
        return self.server.db_path.parent/'deepseek-config.json'

    def _ai_config(self):
        path=self._config_path()
        cfg=json.loads(path.read_text()) if path.exists() else {}
        return {'key':os.environ.get('DEEPSEEK_API_KEY') or cfg.get('key',''),'model':cfg.get('model','deepseek-flash')}

    def _ext_error(self,error):
        self.close_connection=True
        if isinstance(error,InputError): return self._json(400,{'error':str(error)})
        if isinstance(error,(HTTPError,URLError,TimeoutError)):
            code=getattr(error,'code',None)
            return self._json(502,{'error':{401:'DeepSeek Key 无效，请联系管理员',402:'DeepSeek 余额不足',429:'DeepSeek 请求较多，请稍后重试'}.get(code,'DeepSeek 暂时无法连接，请稍后重试')})
        return self._json(500,{'error':'操作未完成，请稍后重试'})

    def _extension_get(self,path):
        try:
            if path.startswith('/api/ai/') and os.environ.get('KANBAN_AI_ENABLED')!='1':return self._json(410,{'error':'AI 功能已暂停'})
            if path=='/api/ai/config':
                cfg=self._ai_config()
                return self._json(200,{'configured':bool(cfg['key']),'model':cfg['model'],'isAdmin':bool(self.current_user['is_admin'])})
            query=parse_qs(urlsplit(self.path).query)
            if path=='/api/inbox/export':return self._export_inbox(query)
            with self.server.db_lock:
                from kanban_server import read_state
                conn=self._ext_db();_,state=read_state(conn)
                if not state: raise InputError('请先创建项目')
                if path=='/api/inbox/file':
                    item=conn.execute('SELECT * FROM project_inbox WHERE id=? AND kind="file"',(query.get('id',[''])[0],)).fetchone()
                    if not item or not any(b['key']==item['project'] for b in state['boards']): return self._json(404,{'error':'文件不存在'})
                    file=self._ext_path(conn)/'uploads'/item['id']
                    from urllib.parse import quote
                    return self._send(200,file.read_bytes(),'application/octet-stream',{'Content-Disposition':"attachment; filename*=UTF-8''"+quote(item['filename']),'Content-Security-Policy':"sandbox; default-src 'none'"})
                project=query.get('project',[''])[0]
                context_for(state,{'project':project})
                if path=='/api/project/readme':
                    row=conn.execute('SELECT content,version FROM project_readme WHERE project=?',(project,)).fetchone()
                    return self._json(200,dict(row) if row else {'content':'','version':0})
                archived=int(query.get('archived',['0'])[0]=='1')
                offset=max(0,int(query.get('offset',['0'])[0]))
                target=query.get('id',[''])[0]
                rows=conn.execute("SELECT id,kind,title,content,context,filename,size,created,archived FROM project_inbox WHERE project=? AND archived=? AND (?='' OR id=?) ORDER BY created DESC,id DESC LIMIT 101 OFFSET ?",(project,archived,target,target,offset)).fetchall()
                return self._json(200,{'items':[dict(r) for r in rows[:100]],'more':len(rows)>100})
        except Exception as error: return self._ext_error(error)

    def _export_inbox(self,query):
        from kanban_server import read_state
        with self.server.db_lock:
            conn=self._ext_db();_,state=read_state(conn)
            project=query.get('project',[''])[0]
            ctx,_=context_for(state,{'project':project})
            rows=[dict(r) for r in conn.execute('SELECT * FROM project_inbox WHERE project=? ORDER BY created,id',(project,))]
            root=self._ext_path(conn)
            readme=conn.execute('SELECT content FROM project_readme WHERE project=?',(project,)).fetchone()
        with tempfile.TemporaryFile() as archive:
            with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED) as z:
                z.writestr('README.md',readme[0] if readme else '')
                z.writestr('manifest.json',json.dumps({'project':ctx['project'],'items':rows},ensure_ascii=False,indent=2))
                for row in rows:
                    if row['kind']=='file':z.write(root/'uploads'/row['id'],'files/'+row['id']+'_'+row['filename'])
            length=archive.tell();archive.seek(0)
            self.send_response(200)
            self.send_header('Content-Type','application/zip')
            self.send_header('Content-Length',str(length))
            self.send_header('Content-Disposition','attachment; filename="project-inbox.zip"')
            self.send_header('Cache-Control','no-store')
            self.send_header('X-Content-Type-Options','nosniff')
            self.end_headers()
            if self.command!='HEAD':shutil.copyfileobj(archive,self.wfile,1024*1024)

    def _extension_post(self,path):
        if not self._require_auth(): self.close_connection=True;return
        if self.headers.get('X-Kanban-User')!=self.current_user['username']:
            self.close_connection=True;return self._json(401,{'error':'登录账号已改变，请刷新页面'})
        try:
            if path.startswith('/api/ai/') and os.environ.get('KANBAN_AI_ENABLED')!='1':
                self.close_connection=True;return self._json(410,{'error':'AI 功能已暂停'})
            if path=='/api/inbox/upload': return self._upload_inbox()
            payload=self._read_json()
            if payload is None:return
            if path=='/api/ai/config':
                if not self.current_user['is_admin']: return self._json(403,{'error':'只有管理员可以配置 AI'})
                key=text(payload.get('key',''),256,True)
                if not re.fullmatch(r'[A-Za-z0-9_.-]{10,256}',key):raise InputError('Key 格式不正确')
                model=payload.get('model','deepseek-flash')
                if model not in ('deepseek-flash','deepseek-v4-pro'):raise InputError('不支持的模型')
                target=self._config_path();temp=target.with_suffix('.tmp')
                with self.server.db_lock:
                    fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
                    with os.fdopen(fd,'w') as f:json.dump({'key':key,'model':model},f)
                    os.replace(temp,target)
                return self._json(200,{'ok':True})
            if path=='/api/ai/plan':
                username=self.current_user['username']
                with self.server.db_lock:
                    if not hasattr(self.server,'ai_busy'):self.server.ai_busy=set()
                    if username in self.server.ai_busy or len(self.server.ai_busy)>=4:
                        return self._json(429,{'error':'已有整理正在进行，请稍后再试'})
                    self.server.ai_busy.add(username)
                try:return self._plan(payload)
                finally:
                    with self.server.db_lock:self.server.ai_busy.discard(username)
            with self.server.db_lock:
                from kanban_server import read_state,write_state
                conn=self._ext_db();version,state=read_state(conn)
                if not state:raise InputError('请先创建项目')
                if path=='/api/project/readme':
                    project=str(payload.get('project',''))
                    context_for(state,{'project':project})
                    content=payload.get('content','')
                    if not isinstance(content,str) or len(content)>100000:raise InputError('README 内容不能超过100000字')
                    row=conn.execute('SELECT version,content FROM project_readme WHERE project=?',(project,)).fetchone()
                    current=row['version'] if row else 0
                    if payload.get('version')!=current:return self._json(409,{'error':'README 已在其他窗口更新，请先保存本地草稿，再重新载入。'})
                    conn.execute('INSERT INTO project_readme VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET content=excluded.content,version=excluded.version',(project,content,current+1))
                    return self._json(200,{'version':current+1})
                if path=='/api/ai/apply':
                    row=conn.execute('SELECT * FROM ai_plan WHERE id=?',(str(payload.get('id','')),)).fetchone()
                    if not row: return self._json(404,{'error':'整理结果不存在'})
                    if row['applied']:return self._json(200,{'ok':True,'alreadyApplied':True})
                    if version!=row['version']:return self._json(409,{'error':'看板已有新改动，请重新整理，避免重复写入'})
                    ctx,_=context_for(state,json.loads(row['context']))
                    plan=validate_plan(json.loads(row['result']),ctx)
                    next_state,notes=add_actions(state,ctx,plan)
                    # write_state normally owns the transaction. A savepoint keeps notes and apply receipt atomic too.
                    conn.execute('BEGIN IMMEDIATE')
                    try:
                        # write_state's tx() detects this outer transaction (see server module).
                        write_state(conn,next_state)
                        for title,content,context in notes:self._insert_inbox(conn,ctx['project'],'note',title,content,context)
                        conn.execute('UPDATE ai_plan SET applied=1 WHERE id=?',(row['id'],))
                        conn.execute('COMMIT')
                    except Exception:conn.execute('ROLLBACK');raise
                    return self._json(200,{'ok':True})
                if path=='/api/inbox/archive':
                    item=conn.execute('SELECT project FROM project_inbox WHERE id=?',(str(payload.get('id','')),)).fetchone()
                    if not item:return self._json(404,{'error':'内容不存在'})
                    context_for(state,{'project':item['project']})
                    conn.execute('UPDATE project_inbox SET archived=? WHERE id=?',(int(bool(payload.get('archived'))),payload['id']))
                    return self._json(200,{'ok':True})
                ctx,_=context_for(state,payload.get('context'))
                kind=payload.get('kind')
                if kind not in ('note','link'):raise InputError('请选择备注或链接')
                title=text(payload.get('title',''),200)
                content=text(payload.get('content',''),20000,True)
                if kind=='link' and (urlsplit(content).scheme not in ('http','https') or not urlsplit(content).netloc):raise InputError('请输入完整的 http 或 https 链接')
                self._insert_inbox(conn,ctx['project'],kind,title or content[:80],content,ctx)
                return self._json(200,{'ok':True})
        except Exception as error:return self._ext_error(error)

    def _insert_inbox(self,conn,project,kind,title,content,context):
        conn.execute('INSERT INTO project_inbox(id,project,kind,title,content,context,created) VALUES(?,?,?,?,?,?,?)',(secrets.token_hex(16),project,kind,title,content,json.dumps(context),int(time.time())))

    def _upload_inbox(self):
        if not self._same_origin():self.close_connection=True;return self._json(403,{'error':'请求来源不允许'})
        length=int(self.headers.get('Content-Length','0'))
        if not 0<length<=MAX_FILE:self.close_connection=True;return self._json(413,{'error':'单个文件须小于25MB'})
        name=text(unquote(self.headers.get('X-File-Name','')),255,True)
        name=Path(name.replace('\\','/')).name
        if any(ord(c)<32 for c in name):raise InputError('文件名不正确')
        project=self.headers.get('X-Project','')
        with self.server.db_lock:
            from kanban_server import read_state
            conn=self._ext_db();_,state=read_state(conn);context_for(state,{'project':project})
            used=conn.execute('SELECT COALESCE(SUM(size),0) FROM project_inbox').fetchone()[0]
            if used+length>1024**3:raise InputError('当前账号附件空间已达1GB')
        content=self.rfile.read(length)
        if len(content)!=length:raise InputError('文件上传不完整，请重试')
        ident=secrets.token_hex(16)
        with self.server.db_lock:
            # Recheck project and quota after receiving bytes.
            conn=self._ext_db();_,state=read_state(conn);context_for(state,{'project':project})
            if conn.execute('SELECT COALESCE(SUM(size),0) FROM project_inbox').fetchone()[0]+length>1024**3:raise InputError('附件空间不足')
            directory=self._ext_path(conn)/'uploads';directory.mkdir(exist_ok=True,mode=0o700)
            file=directory/ident
            try:
                with file.open('xb') as f:f.write(content)
                file.chmod(0o600)
                conn.execute('INSERT INTO project_inbox(id,project,kind,title,filename,size,digest,created) VALUES(?,?,?,?,?,?,?,?)',(ident,project,'file',name,name,length,hashlib.sha256(content).hexdigest(),int(time.time())))
            except Exception:file.unlink(missing_ok=True);raise
        return self._json(200,{'ok':True})

    def _plan(self,payload):
        source=text(payload.get('text',''),20000,True)
        from kanban_server import read_state,BASE_DIR
        with self.server.db_lock:
            conn=self._ext_db();version,state=read_state(conn)
            if not state:raise InputError('请先创建项目')
            ctx,details=context_for(state,payload.get('context'))
            # Only the selected project and hierarchy are sent, never another user's data or Inbox.
            cfg=self._ai_config()
            if not cfg['key']:return self._json(503,{'error':'尚未配置 DeepSeek Key，请联系管理员在设置中配置'})
            recent=conn.execute('SELECT COUNT(*) FROM ai_plan WHERE created>?',(int(time.time())-3600,)).fetchone()[0]
            if recent>=60:return self._json(429,{'error':'每小时最多整理60次，请稍后再试'})
        prompt=(BASE_DIR/'skills'/'project-organizer'/'SKILL.md').read_text()
        message={'date':datetime.now(timezone(timedelta(hours=8))).strftime('%Y-%m-%d'),'timezone':'Asia/Shanghai','selected':details,'input':source}
        if len(json.dumps(message,ensure_ascii=False))>100000:raise InputError('当前层级内容较多，请选择具体支线或节点再整理')
        body={'model':cfg['model'],'messages':[{'role':'system','content':prompt},{'role':'user','content':json.dumps(message,ensure_ascii=False)}],'response_format':{'type':'json_object'},'thinking':{'type':'disabled'},'max_tokens':8000}
        request=Request('https://api.deepseek.com/chat/completions',data=json.dumps(body).encode(),headers={'Authorization':'Bearer '+cfg['key'],'Content-Type':'application/json'})
        with urlopen(request,timeout=75) as response:
            answer=json.loads(response.read(2*1024*1024))
        choice=answer['choices'][0]
        if choice.get('finish_reason')!='stop':raise InputError('AI结果未完整生成，请缩短内容后重试')
        result=validate_plan(json.loads(choice['message']['content']),ctx)
        ident=secrets.token_hex(16)
        with self.server.db_lock:
            conn=self._ext_db()
            if not self._authenticated():return self._json(401,{'error':'登录已失效'})
            conn.execute('INSERT INTO ai_plan VALUES(?,?,?,?,?,?,?,0)',(ident,ctx['project'],version,json.dumps(ctx),source,json.dumps(result,ensure_ascii=False),int(time.time())))
        return self._json(200,{'id':ident,'plan':result})
