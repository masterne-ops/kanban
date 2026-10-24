"""Harness-side subprocess adapter. Keep credentials outside model prompts and arguments."""
import json
import os
import subprocess
from pathlib import Path

def call_kanban(arguments,stdin_text=None,config=None,username=None,command=None):
    command=command or [str(Path.home()/'.local/bin/kanban')]
    env=os.environ.copy()
    if config:env['KANBAN_CONFIG']=str(config)
    if username:env['KANBAN_USERNAME']=username
    try:
        result=subprocess.run([*command,*arguments],input=stdin_text,text=True,capture_output=True,env=env,timeout=60,check=False)
    except subprocess.TimeoutExpired:
        return {'ok':False,'error':{'code':'TIMEOUT','message':'操作结果可能未知，请先查询，不要盲目重复创建'}}
    except OSError:
        return {'ok':False,'error':{'code':'CLI_UNAVAILABLE','message':'找不到CLI，请检查安装路径'}}
    try:return json.loads(result.stdout)
    except json.JSONDecodeError:return {'ok':False,'error':{'code':'INVALID_RESPONSE','message':'CLI没有返回预期JSON'}}

if __name__=='__main__':
    print(json.dumps(call_kanban(['project','list']),ensure_ascii=False))
