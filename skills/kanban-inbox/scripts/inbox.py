#!/usr/bin/env python3
"""Portable authenticated Kanban Inbox capture client. Python standard library only."""
import argparse
import getpass
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler, HTTPCookieProcessor
from uuid import uuid4

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

def config_path():
    return Path(os.environ.get('KANBAN_INBOX_CONFIG',str(Path.home()/'.config'/'kanban-inbox'/'config.json'))).expanduser()

def server_url(value):
    parsed=urlsplit(value)
    if parsed.scheme!='https' and not (parsed.scheme=='http' and parsed.hostname in ('127.0.0.1','localhost')):
        raise ValueError('服务器必须使用HTTPS（本机调试除外）')
    if parsed.username or parsed.password or parsed.query or parsed.fragment:raise ValueError('服务器地址不能包含凭据或查询参数')
    return value.rstrip('/')+'/'

def call(opener,url,token=None,data=None,headers=None,raw=None,retry=False):
    hdr={'Content-Type':'application/json'}
    if token:hdr['Authorization']='Bearer '+token
    hdr.update(headers or {})
    body=raw if raw is not None else json.dumps(data).encode() if data is not None else None
    for attempt in range(3 if retry else 1):
        try:
            with opener.open(Request(url,data=body,headers=hdr),timeout=45) as response:return json.load(response)
        except HTTPError as error:
            if retry and error.code in (429,502,503,504) and attempt<2:
                time.sleep(2);continue
            try:message=json.loads(error.read()).get('error','请求失败')
            except Exception:message='请求失败'
            raise ValueError('HTTP '+str(error.code)+': '+message) from None
        except (URLError,TimeoutError):
            if retry and attempt<2:time.sleep(2);continue
            raise ValueError('网络连接失败，请使用相同 --request-id 重试') from None

def write_config(config):
    path=config_path();path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    temp=path.with_name(path.name+'.tmp')
    fd=os.open(temp,os.O_CREAT|os.O_WRONLY|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as f:json.dump(config,f)
    os.replace(temp,path);path.chmod(0o600)

def main(argv=None):
    parser=argparse.ArgumentParser(description='把文字、链接、图片或文件投递到本人Kanban Inbox')
    sub=parser.add_subparsers(dest='command',required=True)
    cfg=sub.add_parser('configure');cfg.add_argument('--url',default='https://47.96.225.65/kanban/');cfg.add_argument('--username');cfg.add_argument('--token-stdin',action='store_true');cfg.add_argument('--name',default='Agent Skill')
    sub.add_parser('status')
    send=sub.add_parser('send');send.add_argument('--text');send.add_argument('--stdin',action='store_true');send.add_argument('--url',dest='item_url',default='');send.add_argument('--file',action='append',default=[]);send.add_argument('--title',default='');send.add_argument('--source',default='skill');send.add_argument('--source-url',default='');send.add_argument('--request-id',default=None)
    args=parser.parse_args(argv);opener=build_opener(NoRedirect())
    if args.command=='configure':
        base=server_url(args.url)
        if args.token_stdin:
            token=sys.stdin.read().strip()
        else:
            username=args.username or input('用户名：').strip();password=getpass.getpass('密码（不会保存）：')
            jar=http.cookiejar.CookieJar();auth=build_opener(NoRedirect(),HTTPCookieProcessor(jar))
            call(auth,base+'api/login',data={'username':username,'password':password});password=''
            try:
                result=call(auth,base+'api/capture-tokens',data={'action':'create','name':args.name},headers={'X-Kanban-User':username});token=result['token']
            finally:
                try:call(auth,base+'api/logout',data={})
                except Exception:pass
        identity=call(opener,base+'api/capture/identity',token)
        write_config({'url':base,'token':token,'username':identity['username']})
        print(json.dumps({'ok':True,'username':identity['username'],'scope':'inbox:write','config':str(config_path())},ensure_ascii=False));return
    path=config_path()
    if not path.exists():raise ValueError('尚未配置。请先运行 configure --username 你的用户名，或从网页创建令牌后运行 configure --token-stdin')
    config=json.loads(path.read_text());base=server_url(config['url']);token=config['token']
    if args.command=='status':
        print(json.dumps(call(opener,base+'api/capture/identity',token),ensure_ascii=False));return
    content=sys.stdin.read() if args.stdin else args.text or ''
    if not content and not args.item_url and not args.file:raise ValueError('请提供 --text、--stdin、--url 或 --file')
    request_id=args.request_id or str(uuid4())
    print(json.dumps({'request_id':request_id},ensure_ascii=False),file=sys.stderr)
    files=[]
    for name in args.file:
        path=Path(name).expanduser().resolve()
        if not path.is_file() or not 0<path.stat().st_size<=25*1024*1024:raise ValueError('文件不存在、为空或超过25MB：'+str(path))
        files.append(path)
    items=[]
    if content or args.item_url:
        items.append(call(opener,base+'api/capture',token,data={'text':content,'url':args.item_url,'title':args.title,'source':args.source,'source_url':args.source_url,'request_id':request_id+':text'},retry=True))
    for index,path in enumerate(files):
        items.append(call(opener,base+'api/capture/file',token,raw=path.read_bytes(),headers={'Content-Type':'application/octet-stream','X-File-Name':quote(path.name),'X-Capture-Source':args.source,'X-Source-Url':quote(args.source_url,safe=''),'X-Request-Id':request_id+':file:'+str(index)},retry=True))
    print(json.dumps({'ok':True,'request_id':request_id,'username':config['username'],'items':items},ensure_ascii=False))

if __name__=='__main__':
    try:main()
    except (ValueError,OSError,KeyError,json.JSONDecodeError) as error:
        print(json.dumps({'ok':False,'error':str(error)},ensure_ascii=False),file=sys.stderr);sys.exit(1)
