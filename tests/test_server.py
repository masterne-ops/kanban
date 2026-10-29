import copy
import http.client
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import kanban_server as app
from kanban_auth import setup_auth

class ServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        path = Path(self.tmp.name) / 'kanban.db'
        self.db = app.connect(path)
        app.init_db(self.db, path)
        os.environ['KANBAN_INITIAL_PASSWORD'] = 'test-password-only'
        setup_auth(self.db)
        self.server = app.ThreadingHTTPServer(('127.0.0.1', 0), app.KanbanHandler)
        self.server.db_conn = self.db
        self.server.db_lock = threading.RLock()
        self.server.db_path = path
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.cookie = ''

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        for conn in getattr(self.server, 'workspace_conns', {}).values():
            conn.close()
        self.db.close()
        self.tmp.cleanup()

    def request(self, method, path, body=None, headers=None):
        c = http.client.HTTPConnection('127.0.0.1', self.server.server_port)
        h = {'X-Kanban-User': getattr(self, 'username', 'admin'), 'Cookie': self.cookie, 'Content-Type': 'application/json'}
        h.update(headers or {})
        c.request(method, path, json.dumps(body) if body is not None else None, h)
        r = c.getresponse()
        status, hdr, data = r.status, dict(r.getheaders()), r.read()
        c.close()
        return status, hdr, data

    def login(self):
        status, headers, _ = self.request('POST', '/api/login', {'username':'admin', 'password':'test-password-only'})
        self.assertEqual(status, 200)
        self.cookie = headers['Set-Cookie'].split(';')[0]

    def test_auth_and_persistence(self):
        for path in ('/api/state', '/api/export', '/api/health'):
            self.assertEqual(self.request('GET', path)[0], 401)
        self.assertEqual(self.request('GET', '/')[0], 303)
        self.assertEqual(self.request('PUT', '/api/state', {})[0], 401)
        self.assertEqual(self.request('POST', '/api/login', {'username':'admin','password':'wrong'})[0], 401)
        self.login()
        self.assertEqual(self.request('GET', '/')[0], 200)
        os.environ.pop('KANBAN_INITIAL_PASSWORD')
        setup_auth(self.db)
        # Reopen the actual database to verify credentials and session survive a restart.
        self.db.close()
        self.db = app.connect(self.server.db_path)
        self.server.db_conn = self.db
        self.assertEqual(self.request('GET', '/api/state')[0], 200)
        self.assertEqual(self.request('POST', '/api/logout', {})[0], 200)
        self.assertEqual(self.request('GET', '/api/state')[0], 401)

    def test_state_conflict_and_validation(self):
        self.login()
        state = {'tasks':[{'id':'one', 'title':'任务', 'board':'product', 'status':'todo'}], 'types':{}, 'boards':[{'key':'product','label':'产品管理'}]}
        self.assertEqual(self.request('PUT','/api/state',{'version':0,'state':state})[0], 200)
        self.assertEqual(self.request('PUT','/api/state',{'version':0,'state':state})[0], 409)
        self.assertEqual(self.request('PUT','/api/state',{'version':'invalid','state':state})[0], 400)
        self.assertEqual(self.request('PUT','/api/state',[])[0], 400)
        self.assertEqual(self.request('PUT','/api/state',{}, {'Origin':'https://evil.example'})[0], 403)
        status, _, body = self.request('GET','/api/export')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['tasks'][0]['title'], '任务')

    def test_task_dispatch_target_roundtrip(self):
        self.login()
        host = '36265d2755a141a2a0676784d2cf2bfc'
        state = {
            'boards': [{'key': 'product', 'label': '产品管理'}],
            'types': {},
            'tasks': [
                {'id': 'assigned', 'title': '跑 rea 回归', 'board': 'product', 'status': 'doing', 'host': host},
                {'id': 'plain', 'title': '没人接', 'board': 'product', 'status': 'todo'},
            ],
        }
        self.assertEqual(self.request('PUT', '/api/state', {'version': 0, 'state': state})[0], 200)
        tasks = {t['id']: t for t in json.loads(self.request('GET', '/api/state')[2])['state']['tasks']}
        self.assertEqual(tasks['assigned']['host'], host)
        self.assertEqual(tasks['plain']['host'], '')
        # A value that cannot name a host is dropped instead of stored.
        for bogus in ('unknown host!', '../../etc', 'x' * 200, 42):
            state['tasks'][0]['host'] = bogus
            version = json.loads(self.request('GET', '/api/state')[2])['version']
            self.assertEqual(self.request('PUT', '/api/state', {'version': version, 'state': state})[0], 200)
            tasks = {t['id']: t for t in json.loads(self.request('GET', '/api/state')[2])['state']['tasks']}
            self.assertEqual(tasks['assigned']['host'], '', bogus)

    def test_login_throttled(self):
        for _ in range(10):
            self.assertEqual(self.request('POST','/api/login',{'username':'admin','password':'bad'})[0],401)
        self.assertEqual(self.request('POST','/api/login',{'username':'admin','password':'bad'})[0],429)

    def login_user(self, username, password):
        self.username = username
        self.cookie = ''
        status, headers, _ = self.request('POST','/api/login',{'username':username,'password':password})
        self.assertEqual(status, 200)
        self.cookie = headers['Set-Cookie'].split(';')[0]

    def test_accounts_and_isolation(self):
        self.login()
        admin_cookie = self.cookie
        admin_state = {'boards':[{'key':'private','label':'管理员项目'}], 'tasks':[{'id':'secret','title':'管理员私有任务','board':'private','status':'todo'}], 'types':{}, 'chains':[]}
        self.assertEqual(self.request('PUT','/api/state',{'version':0,'state':admin_state})[0],200)
        for name in ('alice','bob'):
            self.assertEqual(self.request('POST','/api/accounts',{'action':'create','username':name,'password':'strong-test-pass'})[0],200)
        self.assertEqual(self.request('POST','/api/accounts',{'action':'create','username':'alice','password':'strong-test-pass'})[0],409)
        self.login_user('alice','strong-test-pass')
        alice_cookie = self.cookie
        state = json.loads(self.request('GET','/api/state')[2])
        self.assertEqual(state['state']['boards'],[])
        self.assertEqual(state['state']['tasks'],[])
        self.assertEqual(self.request('GET','/api/accounts')[0],403)
        self.assertEqual(self.request('POST','/api/accounts',{'action':'create','username':'evil','password':'password'})[0],403)
        own = {'boards':[{'key':'private','label':'Alice项目'}],'tasks':[{'id':'secret','title':'Alice任务','board':'private','status':'todo'}],'types':{},'chains':[]}
        self.assertEqual(self.request('PUT','/api/state',{'version':state['version'],'state':own})[0],200)
        self.assertEqual(self.request('PUT','/api/state',{'version':None,'state':admin_state},{'X-Kanban-User':'admin'})[0],401)
        exported = json.loads(self.request('GET','/api/export?username=admin')[2])
        self.assertEqual(exported['tasks'][0]['title'],'Alice任务')
        self.login_user('bob','strong-test-pass')
        self.assertEqual(json.loads(self.request('GET','/api/state')[2])['state']['tasks'],[])
        self.username='admin'; self.cookie=admin_cookie
        self.assertEqual(json.loads(self.request('GET','/api/state')[2])['state']['tasks'][0]['title'],'管理员私有任务')
        self.assertEqual(self.request('POST','/api/accounts',{'action':'disable','username':'admin'})[0],400)
        self.assertEqual(self.request('POST','/api/accounts',{'action':'disable','username':'alice'})[0],200)
        self.username='alice'; self.cookie=alice_cookie
        self.assertEqual(self.request('GET','/api/state')[0],401)
        self.assertEqual(self.request('POST','/api/login',{'username':'alice','password':'strong-test-pass'})[0],401)
        self.username='admin'; self.cookie=admin_cookie
        self.assertEqual(self.request('POST','/api/accounts',{'action':'enable','username':'alice'})[0],200)
        self.login_user('alice','strong-test-pass')
        self.assertEqual(json.loads(self.request('GET','/api/state')[2])['state']['tasks'][0]['title'],'Alice任务')
        alice_cookie=self.cookie
        self.username='admin'; self.cookie=admin_cookie
        self.assertEqual(self.request('POST','/api/accounts',{'action':'reset','username':'alice','password':'new-strong-pass'})[0],200)
        self.username='alice'; self.cookie=alice_cookie
        self.assertEqual(self.request('GET','/api/state')[0],401)
        self.login_user('alice','new-strong-pass')
        # Closing and reopening a workspace preserves its data.
        for conn in self.server.workspace_conns.values(): conn.close()
        self.server.workspace_conns={}
        self.assertEqual(json.loads(self.request('GET','/api/export')[2])['tasks'][0]['title'],'Alice任务')

    def test_project_scoped_numbering(self):
        # Fresh blank workspace, matching a newly allocated user.
        path = Path(self.tmp.name) / 'blank.db'
        conn = app.connect(path)
        app.init_db(conn, path, seed_defaults=False)
        state = {'boards':[{'key':'a','label':'A'},{'key':'b','label':'B'}], 'tasks':[], 'types':{}, 'chains':[]}
        app.write_state(conn,state)
        state=app.read_state(conn)[1]
        self.assertEqual([b['no'] for b in state['boards']],[0,1])
        for ident,board in [('a0','a'),('a1','a'),('b0','b')]:
            state['tasks'].append({'id':ident,'title':ident,'board':board,'status':'todo'})
        app.write_state(conn,state)
        state=app.read_state(conn)[1]
        self.assertEqual({t['id']:t['no'] for t in state['tasks']},{'a0':0,'a1':1,'b0':0})
        state['tasks']=[t for t in state['tasks'] if t['id']!='a1']
        app.write_state(conn,state)
        state['tasks'].append({'id':'a2','title':'a2','board':'a','status':'todo'})
        app.write_state(conn,state)
        state=app.read_state(conn)[1]
        self.assertEqual(next(t['no'] for t in state['tasks'] if t['id']=='a2'),2)
        state['boards']=[b for b in state['boards'] if b['key']!='b']
        app.write_state(conn,state)
        state=app.read_state(conn)[1]
        state['boards'].append({'key':'c','label':'C'})
        app.write_state(conn,state)
        state=app.read_state(conn)[1]
        self.assertEqual(next(b['no'] for b in state['boards'] if b['key']=='c'),2)
        conn.close();conn=app.connect(path);app.init_db(conn,path)
        state=app.read_state(conn)[1]
        state['tasks'].append({'id':'a3','title':'a3','board':'a','status':'todo'})
        app.write_state(conn,state)
        state=app.read_state(conn)[1]
        self.assertEqual(next(t['no'] for t in state['tasks'] if t['id']=='a3'),3)
        # Changing projects allocates in the target project's sequence.
        task=next(t for t in state['tasks'] if t['id']=='a3');task['board']='c'
        app.write_state(conn,state)
        self.assertEqual(next(t['no'] for t in app.read_state(conn)[1]['tasks'] if t['id']=='a3'),0)
        conn.close()

    def test_multiple_labels(self):
        self.login()
        state={'boards':[{'key':'p','label':'Project'}],'types':{'p':['alpha','beta']},'deletedTypes':{},'tasks':[{'id':'one','title':'Task','board':'p','status':'todo','labels':['alpha','beta','alpha']}],'chains':[]}
        self.assertEqual(self.request('PUT','/api/state',{'version':0,'state':state})[0],200)
        result=json.loads(self.request('GET','/api/state')[2])
        self.assertEqual(result['state']['tasks'][0]['labels'],['alpha','beta'])
        self.assertEqual(json.loads(self.request('GET','/api/export')[2])['tasks'][0]['labels'],['alpha','beta'])
        # A stale single-label client cannot silently strip the other labels.
        legacy=json.loads(json.dumps(result['state']));del legacy['tasks'][0]['labels']
        self.assertEqual(self.request('PUT','/api/state',{'version':result['version'],'state':legacy})[0],200)
        result=json.loads(self.request('GET','/api/state')[2])
        self.assertEqual(result['state']['tasks'][0]['labels'],['alpha','beta'])
        result['state']['types']['p']=['beta'];result['state']['deletedTypes']={'p':['alpha']}
        self.assertEqual(self.request('PUT','/api/state',{'version':result['version'],'state':result['state']})[0],200)
        task=json.loads(self.request('GET','/api/state')[2])['state']['tasks'][0]
        self.assertEqual(task['labels'],['beta'])
        self.assertEqual(task['type'],'beta')
        result=json.loads(self.request('GET','/api/state')[2]);result['state']['tasks'][0]['labels']=[]
        self.assertEqual(self.request('PUT','/api/state',{'version':result['version'],'state':result['state']})[0],200)
        self.assertEqual(json.loads(self.request('GET','/api/state')[2])['state']['tasks'][0]['labels'],[])

    def test_legacy_label_migration(self):
        import sqlite3
        conn=sqlite3.connect(':memory:',isolation_level=None)
        conn.executescript("CREATE TABLE kanban_task(id TEXT,type_id INTEGER); CREATE TABLE kanban_type(id INTEGER,name TEXT); INSERT INTO kanban_type VALUES(1,'old'); INSERT INTO kanban_task VALUES('one',1);")
        app.ensure_labels(conn)
        self.assertEqual(json.loads(conn.execute('SELECT labels_json FROM kanban_task').fetchone()[0]),['old'])
        app.ensure_labels(conn)
        conn.close()

if __name__ == '__main__':
    unittest.main()
