#!/usr/bin/env python3
"""Kanban CLI v1. Python standard library only; stdout is one JSON envelope."""
import argparse
import copy
import datetime
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode,quote,urlsplit
from urllib.request import Request,build_opener,HTTPRedirectHandler

VERSION='1.0.0'
DEFAULT_URL='https://47.96.225.65/kanban/'
class Failure(Exception):
    def __init__(self,code,message,exit_code=2,details=None):self.code,self.message,self.exit_code,self.details=code,message,exit_code,details
class Parser(argparse.ArgumentParser):
    def error(self,message):raise Failure('INVALID_ARGUMENT',message)
class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

def base_url(value):
    p=urlsplit(value)
    if p.scheme!='https' and not(p.scheme=='http' and p.hostname in ('127.0.0.1','localhost')):raise Failure('INVALID_URL','必须使用 HTTPS，本机调试除外')
    if not p.hostname or p.username or p.password or p.query or p.fragment:raise Failure('INVALID_URL','地址不能包含凭据、查询参数或片段')
    return value.rstrip('/')+'/'
def config_path(args):return Path(args.config or os.getenv('KANBAN_CONFIG',str(Path.home()/'.config/kanban/config.json'))).expanduser()
def read_config(path):
    if not path.exists():return {}
    if os.name!='nt' and path.stat().st_mode & 0o077:raise Failure('INSECURE_CONFIG','凭据文件权限过宽，请设为600')
    value=json.loads(path.read_text())
    if not isinstance(value,dict) or any(not isinstance(value.get(k,''),str) for k in ('url','username','session')):raise Failure('INVALID_CONFIG','配置文件格式不正确')
    return value
def save_config(path,value):
    path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    temp=path.with_name(path.name+'.'+secrets.token_hex(6)+'.tmp')
    fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    try:
        with os.fdopen(fd,'w') as f:json.dump(value,f)
        os.replace(temp,path);path.chmod(0o600)
    finally:temp.unlink(missing_ok=True)
def read_text_arg(args,name='text'):
    if getattr(args,'stdin',False):return sys.stdin.read()
    file=getattr(args,'text_file',None)
    return Path(file).expanduser().read_text() if file else getattr(args,name,None) or ''
def nonempty(value):
    if not value or not value.strip():raise Failure('INVALID_ARGUMENT','名称或标题不能为空')
    return value.strip()
def password(args):
    if getattr(args,'password_stdin',False):return sys.stdin.read().rstrip('\r\n')
    if not sys.stdin.isatty():raise Failure('PASSWORD_REQUIRED','非交互调用须使用 --password-stdin',3)
    return getpass.getpass('密码（不保存）：')
def resolve(items,ref,key='id',number=False):
    exact=[x for x in items if x.get(key)==ref]
    found=exact or [x for x in items if (number and ref.startswith('#') and str(x.get('no'))==ref[1:]) or x.get('label',x.get('title'))==ref]
    if not found:raise Failure('NOT_FOUND','找不到目标：'+ref,5)
    if len(found)>1:raise Failure('AMBIGUOUS','名称不唯一，请使用ID',2,{'ids':[x[key] for x in found]})
    return found[0]
def overwrite_guard(args):
    if not getattr(args,'yes',False):raise Failure('CONFIRM_REQUIRED','该操作需要显式 --yes')
def write_file(path,data,overwrite=False):
    out=Path(path).expanduser()
    with out.open('wb' if overwrite else 'xb') as f:f.write(data)
    return {'path':str(out.resolve()),'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()}

class Client:
    def __init__(self,args,auth=True):
        self.args=args;self.path=config_path(args);self.config=read_config(self.path);self.username='';self.version=None;self.operation_id=None
        self.url=base_url(args.url or os.getenv('KANBAN_URL') or self.config.get('url') or DEFAULT_URL)
        self.token=os.getenv('KANBAN_SESSION_TOKEN') or self.config.get('session','')
        if auth and not os.getenv('KANBAN_SESSION_TOKEN') and self.token and self.url!=self.config.get('url'):
            raise Failure('SERVER_MISMATCH','凭据绑定的服务器不同，请为新地址单独登录',3)
        self.opener=build_opener(NoRedirect())
        if auth:
            if not self.token:raise Failure('AUTH_REQUIRED','请先运行 auth login --username 用户名',3)
            me=self.request('me');self.username=me['username']
            expected=os.getenv('KANBAN_USERNAME') or (self.config.get('username') if not os.getenv('KANBAN_SESSION_TOKEN') else None)
            if expected and expected!=self.username:raise Failure('ACCOUNT_MISMATCH','凭据账号与预期账号不一致',3)
    def request(self,path,data=None,method=None,raw=None,headers=None,binary=False,with_headers=False):
        hdr={'Content-Type':'application/json','X-Kanban-User':self.username}
        if self.token:hdr['Cookie']='kanban_session='+self.token
        hdr.update(headers or {})
        body=raw if raw is not None else json.dumps(data,ensure_ascii=False).encode() if data is not None else None
        try:
            with self.opener.open(Request(self.url+'api/'+path,data=body,method=method,headers=hdr),timeout=self.args.timeout) as r:
                value=r.read() if binary else json.load(r)
                return (value,r.headers) if with_headers else value
        except HTTPError as e:
            try:obj=json.load(e);message=obj.get('error') or '请求失败'
            except Exception:obj={};message='请求失败'
            code={401:'AUTH_REQUIRED',403:'FORBIDDEN',404:'NOT_FOUND',409:'CONFLICT',429:'RATE_LIMITED'}.get(e.code,'HTTP_ERROR')
            raise Failure(code,str(message),3 if e.code in (401,403) else 4 if e.code==409 else 5 if e.code==404 else 6,{'http_status':e.code,**({'version':obj['version']} if 'version'in obj else {})}) from None
        except (URLError,TimeoutError):raise Failure('NETWORK_ERROR','连接失败；写入结果可能未知，请先查询再重试',6) from None
    def state(self):
        result=self.request('state');self.version=result['version']
        state=result['state'] or {'boards':[],'tasks':[],'types':{},'deletedTypes':{},'chains':[],'ui':{'board':'all'}}
        return copy.deepcopy(state)
    def commit(self,state):
        if self.args.if_version is not None and self.args.if_version!=self.version:raise Failure('CONFLICT','版本已变化，请重新查询',4,{'version':self.version})
        try:result=self.request('state',{'version':self.version,'state':state},method='PUT')
        except Failure as error:
            if self.operation_id:error.details={**(error.details or {}),'entity_id':self.operation_id}
            raise
        self.version=result['version']
        for b in state['boards']:b['no']=result['numbering']['boards'][b['key']]
        for t in state['tasks']:
            t['no']=result['numbering']['tasks'][t['id']];t.update(result['numbering']['times'][t['id']])
    def project(self,state,ref):return resolve(state['boards'],ref,'key',True)
    def upload(self,path,args,project=None):
        file=Path(args.file).expanduser();size=file.stat().st_size
        if not 0<size<=25*1024*1024:raise Failure('INVALID_FILE','文件须为1字节至25MB')
        hdr={'Content-Type':'application/octet-stream','X-File-Name':quote(file.name),'X-Capture-Source':'cli','X-Request-Id':getattr(args,'request_id',None) or secrets.token_hex(16)}
        if project:hdr['X-Project']=project
        return self.request(path,raw=file.read_bytes(),headers=hdr)

def schema(parser):
    def inspect(p):
        out={'arguments':[],'commands':{}}
        for action in p._actions:
            if isinstance(action,argparse._SubParsersAction):
                for name,sub in action.choices.items():out['commands'][name]=inspect(sub)
            elif action.dest!='help':
                out['arguments'].append({'name':action.dest,'flags':action.option_strings,'required':action.required,'choices':action.choices,'repeatable':isinstance(action,argparse._AppendAction),'type':'integer' if action.type is int else 'boolean' if isinstance(action,argparse._StoreTrueAction) else 'string'})
        return out
    return {'cli_version':VERSION,'api_version':1,'output':{'ok':'boolean','data':'any on success','meta':'username/version when available','error':'code/message/details on failure'},'exit_codes':{'0':'success','2':'invalid input','3':'authentication/permission','4':'version conflict','5':'not found','6':'network/server/io'},'discovery':inspect(parser)}

def run(args,parser):
    if args.command=='schema':return schema(parser),None
    if args.command=='auth' and args.action=='login':
        c=Client(args,False);c.token='';c.username=args.username
        _,headers=c.request('login',{'username':args.username,'password':password(args)},with_headers=True)
        from http.cookies import SimpleCookie
        jar=SimpleCookie();jar.load(headers.get('Set-Cookie',''));c.token=jar['kanban_session'].value
        me=c.request('me');save_config(c.path,{'url':c.url,'username':me['username'],'session':c.token});c.username=me['username']
        return {'username':c.username,'config':str(c.path),'url':c.url},c
    c=Client(args)
    if args.command=='auth':
        if args.action=='status':return c.request('me'),c
        c.request('logout',{})
        if not os.getenv('KANBAN_SESSION_TOKEN'):c.path.unlink(missing_ok=True)
        return {'logged_out':True},c
    if args.command=='account':
        if args.action=='list':return c.request('accounts'),c
        payload={'action':args.action,'username':args.username}
        if args.action in ('create','reset'):payload['password']=password(args)
        if args.action in ('reset','disable'):overwrite_guard(args)
        return c.request('accounts',payload),c
    if args.command=='inbox':
        if args.action in ('list','search'):
            q={'q':args.query if args.action=='search' else '', 'mode':getattr(args,'mode','keyword'),'archived':int(args.archived),'offset':args.offset}
            return c.request('personal-inbox?'+urlencode(q)),c
        if args.action=='send':
            if args.file:return c.upload('personal-inbox/upload',args),c
            return c.request('personal-inbox/add',{'text':read_text_arg(args),'url':args.link or '','title':args.title or '','source':'cli','request_id':args.request_id or secrets.token_hex(16)}),c
        if args.action=='download':return write_file(args.output,c.request('personal-inbox/file?'+urlencode({'id':args.id}),binary=True),args.overwrite),c
        if args.action=='delete':overwrite_guard(args);return c.request('personal-inbox/delete',{'id':args.id}),c
        payload={'id':args.id,'archived':args.action=='archive'}
        if args.action=='archive':payload['project']=c.project(c.state(),args.project)['key']
        return c.request('personal-inbox/archive',payload),c
    state=c.state()
    if args.command=='state':
        if args.action=='get':return {'version':c.version,'state':state},c
        if args.action=='export':return write_file(args.output,json.dumps({'version':c.version,'state':state},ensure_ascii=False,indent=2).encode(),args.overwrite),c
        overwrite_guard(args);obj=json.loads(Path(args.file).read_text())
        if not isinstance(obj,dict):raise Failure('INVALID_STATE','导入文件必须是JSON对象')
        replacement=obj.get('state',obj)
        if not isinstance(replacement,dict) or not isinstance(replacement.get('tasks'),list) or not isinstance(replacement.get('boards'),list):raise Failure('INVALID_STATE','导入文件须包含 boards 和 tasks 数组')
        c.commit(replacement);return {'imported':True},c
    if args.command=='project':
        if args.action=='list':return state['boards'],c
        if args.action=='create':
            key=args.entity_id or 'p-'+secrets.token_hex(8)
            if any(b['key']==key for b in state['boards']):raise Failure('ALREADY_EXISTS','项目ID已存在',4,{'id':key})
            c.operation_id=key
            if len(args.name.strip())>80:raise Failure('INVALID_ARGUMENT','项目名称最多80字')
            item={'key':key,'label':nonempty(args.name),'localPath':args.local_path or '', 'githubUrl':args.github_url or ''};state['boards'].append(item);state['types'][item['key']]=[]
        else:
            item=c.project(state,args.id)
            if args.action=='get':return item,c
            if args.action=='update' and args.name is not None:
                if len(args.name.strip())>80:raise Failure('INVALID_ARGUMENT','项目名称最多80字')
                item['label']=nonempty(args.name)
            if args.action=='delete':
                overwrite_guard(args);key=item['key'];state['boards'].remove(item)
                for t in state['tasks']:
                    if t['board']==key:t['board']=''
                for field in ('types','deletedTypes'):state.get(field,{}).pop(key,None)
                if state.get('ui',{}).get('board')==key:state['ui']['board']='all'
        if args.action in ('create','update'):
            for field,option in (('localPath','local_path'),('githubUrl','github_url')):
                if getattr(args,option,None) is not None:item[field]=getattr(args,option)
        c.commit(state);return item,c
    project=c.project(state,args.project)['key'] if getattr(args,'project',None) else None
    if args.command=='readme':
        path='project/readme';current=c.request(path+'?'+urlencode({'project':project}))
        if args.action=='get':return current,c
        return c.request(path,{'project':project,'content':read_text_arg(args),'version':current['version']}),c
    if args.command=='kb':
        if args.action=='list':return c.request('inbox?'+urlencode({'project':project,'archived':int(args.archived),'offset':args.offset})),c
        if args.action=='add':return c.request('inbox/add',{'context':{'project':project},'kind':'link' if args.link else 'note','title':args.title or '', 'content':args.link or read_text_arg(args)}),c
        if args.action=='upload':return c.upload('inbox/upload',args,project),c
        if args.action in ('download','export'):
            path='inbox/file?'+urlencode({'id':args.id}) if args.action=='download' else 'inbox/export?'+urlencode({'project':project})
            return write_file(args.output,c.request(path,binary=True),args.overwrite),c
        return c.request('inbox/archive',{'id':args.id,'archived':args.action=='archive'}),c
    if args.command=='label':
        values=state['types'].setdefault(project,[])
        if args.action=='list':return values,c
        old=getattr(args,'name',None)
        if args.action=='add':
            old=nonempty(old)
            if old not in values:values.append(old)
            removed=state.setdefault('deletedTypes',{}).setdefault(project,[]);removed[:]=[v for v in removed if v!=old]
        else:
            if old not in values:raise Failure('NOT_FOUND','标签不存在',5)
            if args.action=='delete':overwrite_guard(args)
            new=nonempty(args.new_name) if args.action=='rename' else None
            if new and new!=old and new in values:raise Failure('INVALID_ARGUMENT','新标签名称已存在')
            values[:]=[new if v==old else v for v in values if v!=old or new]
            for t in state['tasks']:
                if t['board']==project:
                    t['labels']=[new if v==old else v for v in t.get('labels',[]) if v!=old or new];t['type']=(t['labels'] or [''])[0]
            removed=state.setdefault('deletedTypes',{}).setdefault(project,[])
            if old not in removed and old!=new:removed.append(old)
            if new in removed:removed.remove(new)
        c.commit(state);return {'labels':values},c
    tasks=[t for t in state['tasks'] if project is None or t['board']==project]
    if args.command=='task':
        if args.action=='list':
            if args.status:tasks=[t for t in tasks if t['status']==args.status]
            if args.priority is not None:tasks=[t for t in tasks if t['priority']==priority(args.priority)]
            if args.label:tasks=[t for t in tasks if args.label in t.get('labels',[])]
            if args.query:tasks=[t for t in tasks if args.query.casefold() in (t['title']+'\n'+t['desc']).casefold()]
            if args.sort=='time':tasks.sort(key=lambda t:t.get('doneAt') or t.get('createdAt') or '',reverse=True)
            return tasks,c
        if args.action=='create':
            ident=args.entity_id or 't-'+secrets.token_hex(8)
            if any(t['id']==ident for t in state['tasks']):raise Failure('ALREADY_EXISTS','任务ID已存在',4,{'id':ident})
            c.operation_id=ident
            item={'id':ident,'board':project,'title':nonempty(args.title),'desc':'','labels':[],'status':'todo','priority':'','assignee':'','due':''};state['tasks'].append(item)
        else:
            item=resolve(tasks,args.id,number=True)
            if args.action=='get':return item,c
            if args.action=='delete':
                overwrite_guard(args);state['tasks'].remove(item);state['chains']=[x for x in state.get('chains',[]) if x['taskId']!=item['id']]
        if args.action!='delete':
            for field in ('title','desc','status','assignee','due'):
                value=getattr(args,field,None)
                if value is not None:item[field]=nonempty(value) if field=='title' else value
            if args.priority is not None:item['priority']=priority(args.priority)
            if args.labels is not None:item['labels']=list(dict.fromkeys(nonempty(v) for v in args.labels))
            if getattr(args,'clear_labels',False):item['labels']=[]
            if getattr(args,'move_to',None):item['board']=c.project(state,args.move_to)['key']
            item['type']=(item['labels'] or [''])[0]
            if getattr(args,'desc_stdin',False):item['desc']=sys.stdin.read()
            for label in item['labels']:
                group=state['types'].setdefault(item['board'],[])
                if label not in group:group.append(label)
        c.commit(state);return item,c
    # Hierarchy: every entity is scoped to its parent task; IDs are never guessed globally.
    task=resolve(tasks,args.task,number=True)
    chain=next((x for x in state.get('chains',[]) if x['taskId']==task['id']),None)
    if chain is None:
        chain={'taskId':task['id'],'branches':[]};state.setdefault('chains',[]).append(chain)
    if args.command=='branch':items=chain['branches']
    else:
        branch=resolve(chain['branches'],args.branch)
        if args.command=='node':items=branch['nodes']
        else:items=resolve(branch['nodes'],args.node)['tasks']
    if args.action=='list':return items,c
    if args.action=='get':return resolve(items,args.id),c
    if args.action=='create':
        ident=args.entity_id or args.command[0]+'-'+secrets.token_hex(8)
        branches=[b for chain_item in state.get('chains',[]) for b in chain_item['branches']]
        existing=branches if args.command=='branch' else [n for b in branches for n in b['nodes']] if args.command=='node' else [t for b in branches for n in b['nodes'] for t in n['tasks']]
        if any(x['id']==ident for x in existing):raise Failure('ALREADY_EXISTS','ID已存在',4,{'id':ident})
        c.operation_id=ident;item={'id':ident,'title':nonempty(args.title)}
        if args.command=='branch':item.update(status='todo',nodes=[])
        if args.command=='node':item['tasks']=[]
        if args.command=='subtask':item.update(status='todo',content='',owner='',expected='',due='')
        items.append(item)
    else:item=resolve(items,args.id)
    if args.action=='delete':overwrite_guard(args);items.remove(item)
    else:
        for field in ('title','status','content','owner','expected','due'):
            value=getattr(args,field,None)
            if value is not None:item[field]=nonempty(value) if field=='title' else value
    c.commit(state);return item,c

def priority(value):return {'high':'高','medium':'中','low':'低','none':''}.get(value,value)
def due_date(value):
    if value:
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}',value):raise argparse.ArgumentTypeError('日期须为 YYYY-MM-DD')
        try:datetime.date.fromisoformat(value)
        except ValueError:raise argparse.ArgumentTypeError('日期须为 YYYY-MM-DD，清空用空字符串')
    return value

def build_parser():
    p=Parser(prog='kanban',description='Kanban CLI: JSON output for agents and plugins')
    p.add_argument('--config');p.add_argument('--url');p.add_argument('--timeout',type=int,default=45);p.add_argument('--if-version',type=int)
    roots=p.add_subparsers(dest='command',required=True)
    roots.add_parser('schema',help='Machine-readable command schema')
    def group(name,actions):
        subs=roots.add_parser(name).add_subparsers(dest='action',required=True)
        return {name:subs.add_parser(name) for name in actions}
    def text_options(cmd):
        options=cmd.add_mutually_exclusive_group();options.add_argument('--text');options.add_argument('--text-file');options.add_argument('--stdin',action='store_true')
    def output(cmd):cmd.add_argument('--output',required=True);cmd.add_argument('--overwrite',action='store_true')
    auth=group('auth',['login','status','logout']);auth['login'].add_argument('--username',required=True);auth['login'].add_argument('--password-stdin',action='store_true')
    state=group('state',['get','export','import']);output(state['export']);state['import'].add_argument('--file',required=True);state['import'].add_argument('--yes',action='store_true')
    project=group('project',['list','get','create','update','delete'])
    for name in ('get','update','delete'):project[name].add_argument('id')
    for name in ('create','update'):
        project[name].add_argument('--name',required=name=='create');project[name].add_argument('--local-path');project[name].add_argument('--github-url')
    project['delete'].add_argument('--yes',action='store_true')
    task=group('task',['list','get','create','update','delete'])
    for name,cmd in task.items():
        cmd.add_argument('--project',required=name=='create')
        if name in ('get','update','delete'):cmd.add_argument('id')
        if name=='delete':cmd.add_argument('--yes',action='store_true')
        if name in ('create','update'):
            cmd.add_argument('--title',required=name=='create');d=cmd.add_mutually_exclusive_group();d.add_argument('--desc');d.add_argument('--desc-stdin',action='store_true');cmd.add_argument('--due',type=due_date);cmd.add_argument('--assignee');l=cmd.add_mutually_exclusive_group();l.add_argument('--label',dest='labels',action='append');l.add_argument('--clear-labels',action='store_true')
        if name in ('list','create','update'):cmd.add_argument('--status',choices=['todo','doing','done']);cmd.add_argument('--priority',choices=['high','medium','low','none','高','中','低',''])
    task['update'].add_argument('--move-to');task['list'].add_argument('--label');task['list'].add_argument('--query');task['list'].add_argument('--sort',choices=['manual','time'],default='manual')
    label=group('label',['list','add','rename','delete'])
    for name,cmd in label.items():
        cmd.add_argument('--project',required=True)
        if name!='list':cmd.add_argument('--name',required=True)
    label['rename'].add_argument('--new-name',required=True);label['delete'].add_argument('--yes',action='store_true')
    create_commands=[project['create'],task['create']]
    for name in ('branch','node','subtask'):
        commands=group(name,['list','get','create','update','delete'])
        create_commands.append(commands['create'])
        for action,cmd in commands.items():
            cmd.add_argument('--task',required=True);cmd.add_argument('--project')
            if name!='branch':cmd.add_argument('--branch',required=True)
            if name=='subtask':cmd.add_argument('--node',required=True)
            if action in ('get','update','delete'):cmd.add_argument('id')
            if action=='delete':cmd.add_argument('--yes',action='store_true')
            if action in ('create','update'):
                cmd.add_argument('--title',required=action=='create')
                if name!='node':cmd.add_argument('--status',choices=['todo','doing','done']+(['drop'] if name=='branch' else []))
                if name=='subtask':
                    for field in ('content','owner','expected'):cmd.add_argument('--'+field)
                    cmd.add_argument('--due',type=due_date)
    readme=group('readme',['get','set'])
    for cmd in readme.values():cmd.add_argument('--project',required=True)
    text_options(readme['set'])
    inbox=group('inbox',['list','search','send','download','archive','restore','delete'])
    for name in ('list','search'):inbox[name].add_argument('--archived',action='store_true');inbox[name].add_argument('--offset',type=int,default=0)
    inbox['search'].add_argument('query');inbox['search'].add_argument('--mode',choices=['keyword','semantic'],default='keyword')
    text_options(inbox['send']);inbox['send'].add_argument('--file');inbox['send'].add_argument('--link');inbox['send'].add_argument('--title');inbox['send'].add_argument('--request-id')
    for name in ('download','archive','restore','delete'):inbox[name].add_argument('id')
    inbox['archive'].add_argument('--project',required=True);inbox['delete'].add_argument('--yes',action='store_true');output(inbox['download'])
    kb=group('kb',['list','add','upload','download','export','archive','restore'])
    for name,cmd in kb.items():
        if name in ('list','add','upload','export'):cmd.add_argument('--project',required=True)
        if name in ('download','archive','restore'):cmd.add_argument('id')
    kb['list'].add_argument('--archived',action='store_true');kb['list'].add_argument('--offset',type=int,default=0)
    text_options(kb['add']);kb['add'].add_argument('--link');kb['add'].add_argument('--title');kb['upload'].add_argument('--file',required=True);output(kb['download']);output(kb['export'])
    account=group('account',['list','create','reset','enable','disable'])
    for name,cmd in account.items():
        if name!='list':cmd.add_argument('--username',required=True)
        if name in ('create','reset'):cmd.add_argument('--password-stdin',action='store_true')
        if name in ('reset','disable'):cmd.add_argument('--yes',action='store_true')
    # Stable IDs let a plugin reconcile a timed-out create without duplicating records.
    for cmd in create_commands:cmd.add_argument('--id',dest='entity_id')
    return p

def main(argv=None):
    parser=build_parser()
    try:
        args=parser.parse_args(argv)
        if args.timeout<=0:raise Failure('INVALID_ARGUMENT','timeout 必须大于0')
        if args.command=='readme' and args.action=='set' and args.text is None and not args.text_file and not args.stdin:raise Failure('INVALID_ARGUMENT','请提供 --text、--text-file 或 --stdin；明确清空请用 --text 空字符串')
        if args.command in ('inbox','kb') and args.action in ('send','add'):
            if getattr(args,'file',None) and (args.text is not None or args.text_file or args.stdin or args.link or getattr(args,'title',None)):raise Failure('INVALID_ARGUMENT','文件和文字/链接请分次投递')
            if args.link and (args.text is not None or args.text_file or args.stdin):raise Failure('INVALID_ARGUMENT','链接和正文请分次投递')
        if getattr(args,'entity_id',None) and not re.fullmatch(r'[A-Za-z0-9._:-]{1,80}',args.entity_id):raise Failure('INVALID_ARGUMENT','ID须为1–80位字母数字及 . _ : -')
        data,c=run(args,parser)
        meta={'cli_version':VERSION}
        if c:
            if c.username:meta['username']=c.username
            if c.version is not None:meta['version']=c.version
        print(json.dumps({'ok':True,'data':data,'meta':meta},ensure_ascii=False));return 0
    except Failure as e:
        print(json.dumps({'ok':False,'error':{'code':e.code,'message':e.message,**({'details':e.details} if e.details is not None else {})}},ensure_ascii=False));return e.exit_code
    except (OSError,ValueError,KeyError,TypeError) as e:
        print(json.dumps({'ok':False,'error':{'code':'LOCAL_ERROR','message':str(e)}},ensure_ascii=False));return 6
    except Exception:
        print(json.dumps({'ok':False,'error':{'code':'INTERNAL_ERROR','message':'CLI内部错误，请报告命令名称和CLI版本'}},ensure_ascii=False));return 6

if __name__=='__main__':sys.exit(main())
