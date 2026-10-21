import http.client
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
import test_server as fixture

class CaptureTest(unittest.TestCase):
    setUp=fixture.ServerTest.setUp
    tearDown=fixture.ServerTest.tearDown
    request=fixture.ServerTest.request
    login=fixture.ServerTest.login
    login_user=fixture.ServerTest.login_user

    def issue(self):
        status,_,body=self.request('POST','/api/capture-tokens',{'action':'create','name':'test agent'})
        self.assertEqual(status,200);return json.loads(body)

    def bearer(self,token,path,data=None,method=None):
        return self.request(method or ('POST' if data is not None else 'GET'),path,data,{'Cookie':'','Authorization':'Bearer '+token})

    def test_identity_scope_and_dedup(self):
        self.login();credential=self.issue();token=credential['token']
        status,_,body=self.bearer(token,'/api/capture/identity');self.assertEqual(status,200);self.assertEqual(json.loads(body)['username'],'admin')
        for path in ('/api/state','/api/accounts','/api/personal-inbox'):
            self.assertEqual(self.bearer(token,path)[0],401)
        item={'text':'Captured thought','source':'skill','request_id':'one'}
        status,_,body=self.bearer(token,'/api/capture',item);self.assertEqual(status,201);ident=json.loads(body)['id']
        status,_,body=self.bearer(token,'/api/capture',item);self.assertEqual(status,200);self.assertEqual(json.loads(body)['id'],ident)
        self.assertEqual(self.bearer(token,'/api/capture',dict(item,text='different'))[0],409)
        self.assertEqual(self.bearer(token,'/api/capture',dict(item,request_id='two',username='other'))[0],400)
        self.assertEqual(self.bearer(token,'/api/capture',{'url':'javascript:alert(1)','request_id':'bad'})[0],400)
        self.assertEqual(len(json.loads(self.request('GET','/api/personal-inbox')[2])['items']),1)
        self.request('POST','/api/capture-tokens',{'action':'revoke','id':credential['id']})
        self.assertEqual(self.bearer(token,'/api/capture',dict(item,request_id='three'))[0],401)

    def test_user_isolation_upload_and_disable(self):
        self.login();admin=self.cookie
        self.request('POST','/api/accounts',{'action':'create','username':'alice','password':'strong-test-pass'})
        self.login_user('alice','strong-test-pass');token=self.issue()['token']
        c=http.client.HTTPConnection('127.0.0.1',self.server.server_port)
        c.request('POST','/api/capture/file',b'image original bytes',{'Authorization':'Bearer '+token,'X-File-Name':'image.png','X-Request-Id':'file1','Content-Type':'application/octet-stream'})
        response=c.getresponse();self.assertEqual(response.status,201);ident=json.loads(response.read())['id'];c.close()
        self.assertEqual(self.request('GET','/api/personal-inbox/file?id='+ident)[2],b'image original bytes')
        self.username='admin';self.cookie=admin
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox')[2])['items'],[])
        self.assertEqual(self.request('GET','/api/personal-inbox/file?id='+ident)[0],404)
        self.request('POST','/api/accounts',{'action':'disable','username':'alice'})
        self.assertEqual(self.bearer(token,'/api/capture/identity')[0],401)
        self.request('POST','/api/accounts',{'action':'enable','username':'alice'})
        self.assertEqual(self.bearer(token,'/api/capture/identity')[0],401)

    def test_delete_owned_files_and_isolation(self):
        self.login();admin=self.cookie
        self.request('POST','/api/accounts',{'action':'create','username':'alice','password':'strong-test-pass'})
        self.login_user('alice','strong-test-pass');token=self.issue()['token']
        c=http.client.HTTPConnection('127.0.0.1',self.server.server_port)
        c.request('POST','/api/capture/file',b'original file',{'Authorization':'Bearer '+token,'X-File-Name':'sample.txt','X-Request-Id':'delete-file'})
        response=c.getresponse();self.assertEqual(response.status,201);ident=json.loads(response.read())['id'];c.close()
        files=list(Path(self.tmp.name).rglob(ident));self.assertEqual(len(files),1)
        alice=self.cookie;self.username='admin';self.cookie=admin
        self.assertEqual(self.request('POST','/api/personal-inbox/delete',{'id':ident})[0],200)
        self.assertTrue(files[0].exists())
        self.username='alice';self.cookie=alice
        self.assertEqual(self.bearer(token,'/api/personal-inbox/delete',{'id':ident})[0],401)
        self.assertEqual(self.request('POST','/api/personal-inbox/delete',{'id':ident})[0],200)
        self.assertFalse(files[0].exists())
        self.assertEqual(self.request('GET','/api/personal-inbox/file?id='+ident)[0],404)
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox')[2])['items'],[])

    def test_search_keywords_ocr_and_semantic_fallback(self):
        from unittest.mock import patch
        self.login()
        ident=json.loads(self.request('POST','/api/personal-inbox/add',{'text':'Project launch next Tuesday','request_id':'search1','source':'web'})[2])['id']
        self.db.execute("UPDATE personal_index SET ocr_text='chat transcript uniquephrase',status='ready' WHERE id=?",(ident,))
        for q in ('Tuesday','uniquephrase'):
            result=json.loads(self.request('GET','/api/personal-inbox?q='+q)[2]);self.assertEqual(result['total'],1)
            self.assertNotIn('vector',result['items'][0]);self.assertNotIn('external_id',result['items'][0])
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox?q=absent')[2])['items'],[])
        with patch('kanban_index.call',side_effect=OSError('offline')):
            result=json.loads(self.request('GET','/api/personal-inbox?q=Tuesday&mode=semantic')[2]);self.assertEqual(result['total'],1);self.assertTrue(result['warning'])
        self.request('POST','/api/personal-inbox/delete',{'id':ident})
        self.assertEqual(self.db.execute('SELECT deleted FROM personal_index WHERE id=?',(ident,)).fetchone()[0],1)
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox?q=uniquephrase')[2])['total'],0)

    def test_search_includes_archived_images_and_revision(self):
        self.login()
        ident=json.loads(self.request('POST','/api/personal-inbox/add',{'text':'Screenshot','request_id':'archive-search','source':'web'})[2])['id']
        before=json.loads(self.request('GET','/api/personal-inbox/status')[2])['revision']
        self.db.execute("UPDATE personal_index SET ocr_text='199-50',status='ready' WHERE id=?",(ident,))
        self.request('PUT','/api/state',{'version':0,'state':{'boards':[{'key':'project-a','label':'项目A'}],'tasks':[],'types':{}}})
        self.request('POST','/api/personal-inbox/archive',{'id':ident,'archived':True,'project':'project-a'})
        result=json.loads(self.request('GET','/api/personal-inbox?q=199')[2])
        self.assertEqual(result['total'],1);self.assertEqual(result['items'][0]['archived'],1)
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox')[2])['total'],0)
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox?q=199&archived=1')[2])['total'],1)
        self.assertNotEqual(before,json.loads(self.request('GET','/api/personal-inbox/status')[2])['revision'])
        self.request('POST','/api/personal-inbox/archive',{'id':ident,'archived':False})
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox')[2])['total'],1)

    def test_archive_requires_project_and_preserves_project_file(self):
        self.login();token=self.issue()['token']
        self.request('PUT','/api/state',{'version':0,'state':{'boards':[{'key':'project-a','label':'项目A'}],'tasks':[],'types':{}}})
        c=http.client.HTTPConnection('127.0.0.1',self.server.server_port)
        c.request('POST','/api/capture/file',b'archive original',{'Authorization':'Bearer '+token,'X-File-Name':'image.png','X-Request-Id':'archive-file'})
        response=c.getresponse();self.assertEqual(response.status,201);ident=json.loads(response.read())['id'];c.close()
        for payload in ({'id':ident,'archived':True},{'id':ident,'archived':True,'project':'foreign'}):
            self.assertEqual(self.request('POST','/api/personal-inbox/archive',payload)[0],400)
        self.assertEqual(self.db.execute('SELECT archived FROM personal_inbox WHERE id=?',(ident,)).fetchone()[0],0)
        payload={'id':ident,'archived':True,'project':'project-a'}
        self.assertEqual(self.request('POST','/api/personal-inbox/archive',payload)[0],200)
        self.assertEqual(self.request('POST','/api/personal-inbox/archive',payload)[0],200)
        items=json.loads(self.request('GET','/api/inbox?project=project-a')[2])['items'];self.assertEqual(len(items),1)
        entry=items[0]['id'];self.assertEqual(self.request('GET','/api/inbox/file?id='+entry)[2],b'archive original')
        self.request('POST','/api/personal-inbox/delete',{'id':ident})
        self.assertEqual(self.request('GET','/api/inbox/file?id='+entry)[2],b'archive original')

    def test_mobile_capture_shell_and_assets(self):
        status,headers,body=self.request('GET','/capture/')
        self.assertEqual(status,200);self.assertIn('Inbox'.encode(),body)
        status,headers,body=self.request('GET','/capture/manifest.webmanifest')
        self.assertEqual(status,200);manifest=json.loads(body);self.assertEqual(manifest['display'],'standalone');self.assertEqual(manifest['scope'],'./')
        self.assertEqual(self.request('GET','/capture/icon-180.png')[0],200)
        self.assertEqual(self.request('GET','/capture/sw.js')[0],200)
        self.assertEqual(self.request('GET','/capture/../../scripts/kanban_auth.py')[0],404)
        self.assertEqual(self.request('POST','/api/personal-inbox/add',{'text':'unauthenticated','request_id':'mobile-bad'})[0],401)

    def test_cli_end_to_end(self):
        self.login();token=self.issue()['token'];root=Path(self.tmp.name)
        script=Path(__file__).resolve().parents[1]/'skills/kanban-inbox/scripts/inbox.py'
        env=dict(os.environ,KANBAN_INBOX_CONFIG=str(root/'client.json'))
        def run(*args,input=None):
            result=subprocess.run([sys.executable,str(script),*args],input=input,text=True,capture_output=True,env=env)
            self.assertEqual(result.returncode,0,result.stderr);return json.loads(result.stdout)
        cfg=run('configure','--url',f'http://127.0.0.1:{self.server.server_port}/','--token-stdin',input=token)
        self.assertEqual(cfg['username'],'admin')
        self.assertEqual((root/'client.json').stat().st_mode & 0o777,0o600)
        self.assertEqual(run('status')['username'],'admin')
        file=root/'sample.txt';file.write_text('file contents')
        result=run('send','--text','from agent','--file',str(file),'--request-id','batch-one')
        self.assertEqual(len(result['items']),2)
        result=run('send','--text','from agent','--file',str(file),'--request-id','batch-one')
        self.assertTrue(all(item['duplicate'] for item in result['items']))
        self.assertEqual(len(json.loads(self.request('GET','/api/personal-inbox')[2])['items']),2)

if __name__=='__main__':unittest.main()
