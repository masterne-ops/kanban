import os
import http.client
import io
import zipfile
import json
import unittest
from unittest.mock import patch
import test_server as fixture
import kanban_server as app
from kanban_extensions import validate_plan, InputError

class ExtensionsTest(unittest.TestCase):
    def setUp(self):
        self.ai_enabled=patch.dict(os.environ,{"KANBAN_AI_ENABLED":"1"});self.ai_enabled.start()
        self.addCleanup(self.ai_enabled.stop)
        fixture.ServerTest.setUp(self)
    tearDown=fixture.ServerTest.tearDown
    request=fixture.ServerTest.request
    login=fixture.ServerTest.login
    login_user=fixture.ServerTest.login_user

    def prepare(self):
        self.login()
        state={'boards':[{'key':'p','label':'Project'},{'key':'q','label':'Other'}],'tasks':[{'id':'t','title':'Parent','board':'p','status':'todo'}],'types':{},'chains':[{'taskId':'t','branches':[{'id':'b','title':'Branch','status':'todo','nodes':[{'id':'n','title':'Node','tasks':[]}]}]}]}
        self.assertEqual(self.request('PUT','/api/state',{'version':0,'state':state})[0],200)
        self.assertEqual(self.request('POST','/api/ai/config',{'key':'test-key-not-real','model':'deepseek-flash'})[0],200)

    def generate(self,actions,context=None):
        class Provider:
            def __enter__(self):return self
            def __exit__(self,*args):pass
            def read(self,*args):return json.dumps({'choices':[{'finish_reason':'stop','message':{'content':json.dumps({'summary':'整理完成','actions':actions})}}]}).encode()
        with patch('kanban_extensions.urlopen',return_value=Provider()):
            status,_,body=self.request('POST','/api/ai/plan',{'context':context or {'project':'p'},'text':'请整理这个想法'})
        self.assertEqual(status,200,body)
        return json.loads(body)['id']

    def test_plan_apply_and_rollback(self):
        self.prepare()
        actions=[{'kind':'task','title':'New task','content':'detail','branches':[{'title':'New branch','content':'branch detail','nodes':[{'title':'New node','content':'node detail','tasks':[{'title':'Subtask','content':'do it'}]}]}]},{'kind':'note','title':'Decision','content':'Keep this fact'}]
        ident=self.generate(actions)
        before=json.loads(self.request('GET','/api/state')[2])
        original=app.write_state
        def fail_after_write(conn,state):
            original(conn,state)
            raise RuntimeError('test failure')
        with patch('kanban_server.write_state',side_effect=fail_after_write):
            self.assertEqual(self.request('POST','/api/ai/apply',{'id':ident})[0],500)
        self.assertEqual(json.loads(self.request('GET','/api/state')[2]),before)
        self.assertEqual(json.loads(self.request('GET','/api/inbox?project=p')[2])['items'],[])
        self.assertEqual(self.request('POST','/api/ai/apply',{'id':ident})[0],200)
        state=json.loads(self.request('GET','/api/state')[2])['state']
        self.assertEqual(len(state['tasks']),2)
        self.assertEqual(len(json.loads(self.request('GET','/api/inbox?project=p')[2])['items']),3)
        self.assertEqual(self.request('POST','/api/ai/apply',{'id':ident})[0],200)
        self.assertEqual(len(json.loads(self.request('GET','/api/state')[2])['state']['tasks']),2)
        pending=self.generate([{'kind':'note','title':'Later','content':'Fact'}])
        now=json.loads(self.request('GET','/api/state')[2])
        self.request('PUT','/api/state',{'version':now['version'],'state':now['state']})
        self.assertEqual(self.request('POST','/api/ai/apply',{'id':pending})[0],409)

    def test_hierarchy(self):
        self.prepare()
        ident=self.generate([{'kind':'subtask','title':'Specific work','content':'Detail'}],{'project':'p','task':'t','branch':'b','node':'n'})
        self.assertEqual(self.request('POST','/api/ai/apply',{'id':ident})[0],200)
        state=json.loads(self.request('GET','/api/state')[2])['state']
        self.assertEqual(state['chains'][0]['branches'][0]['nodes'][0]['tasks'][0]['title'],'Specific work')
        with self.assertRaises(InputError):validate_plan({'actions':[{'kind':'subtask','title':'bad'}]},{'task':'','branch':'','node':''})
        self.assertEqual(self.request('POST','/api/ai/plan',{'context':{'project':'q','task':'t'},'text':'bad'})[0],400)

    def test_inbox_and_account_isolation(self):
        self.prepare();admin_cookie=self.cookie
        self.assertEqual(self.request('POST','/api/inbox/add',{'context':{'project':'p'},'kind':'link','content':'javascript:alert(1)'})[0],400)
        self.assertEqual(self.request('POST','/api/inbox/add',{'context':{'project':'p'},'kind':'link','content':'https://example.com/file','title':'Reference'})[0],200)
        c=http.client.HTTPConnection('127.0.0.1',self.server.server_port)
        c.request('POST','/api/inbox/upload',b'private bytes',{'Cookie':self.cookie,'X-Kanban-User':'admin','X-Project':'p','X-File-Name':'image.png','Content-Type':'application/octet-stream'})
        response=c.getresponse();self.assertEqual(response.status,200,response.read());response.read();c.close()
        items=json.loads(self.request('GET','/api/inbox?project=p')[2])['items'];file=next(i for i in items if i['kind']=='file')
        self.assertEqual(self.request('GET','/api/inbox/file?id='+file['id'])[2],b'private bytes')
        exported=self.request('GET','/api/inbox/export?project=p')
        self.assertEqual(exported[0],200)
        with zipfile.ZipFile(io.BytesIO(exported[2])) as z:
            manifest=json.loads(z.read('manifest.json'));self.assertEqual(len(manifest['items']),2)
            self.assertEqual(z.read('files/'+file['id']+'_image.png'),b'private bytes')
        self.assertEqual(json.loads(self.request('GET','/api/inbox?project=q')[2])['items'],[])
        self.assertEqual(self.request('POST','/api/inbox/archive',{'id':file['id'],'archived':True})[0],200)
        self.assertEqual(len(json.loads(self.request('GET','/api/inbox?project=p&archived=1')[2])['items']),1)
        ident=self.generate([{'kind':'note','title':'Admin note'}])
        self.request('POST','/api/accounts',{'action':'create','username':'other','password':'strong-test-pass'})
        self.login_user('other','strong-test-pass')
        self.request('GET','/api/state')
        self.assertEqual(self.request('GET','/api/inbox/file?id='+file['id'])[0],404)
        self.assertEqual(self.request('POST','/api/ai/apply',{'id':ident})[0],404)
        self.assertEqual(self.request('POST','/api/ai/config',{'key':'test-key-not-real'})[0],403)
        config=json.loads(self.request('GET','/api/ai/config')[2])
        self.assertNotIn('key',config)
        self.assertNotIn('test-key',json.dumps(config))

    def test_project_readme(self):
        self.prepare()
        path='/api/project/readme'
        self.assertEqual(json.loads(self.request('GET',path+'?project=p')[2]),{'content':'','version':0})
        content='# Project\n  Indented note\n'
        self.assertEqual(self.request('POST',path,{'project':'p','content':content,'version':0})[0],200)
        self.assertEqual(json.loads(self.request('GET',path+'?project=p')[2])['content'],content)
        self.assertEqual(self.request('POST',path,{'project':'p','content':'overwrite','version':0})[0],409)
        self.assertEqual(json.loads(self.request('GET',path+'?project=q')[2])['content'],'')
        self.assertEqual(self.request('GET',path+'?project=missing')[0],400)
        with patch.dict(os.environ,{'KANBAN_AI_ENABLED':'0'}):
            self.assertEqual(self.request('POST','/api/ai/plan',{'text':'test'})[0],410)

if __name__=='__main__':unittest.main()
