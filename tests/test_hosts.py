import hashlib
import json
import time
import unittest
from unittest.mock import patch
import test_server as fixture
from kanban_hosts import clean_report
import kanban_host_agent as agent


class HostsTest(unittest.TestCase):
    setUp = fixture.ServerTest.setUp
    tearDown = fixture.ServerTest.tearDown
    request = fixture.ServerTest.request
    login = fixture.ServerTest.login
    login_user = fixture.ServerTest.login_user

    def create(self, name='Test Mac'):
        status, _, raw = self.request('POST', '/api/hosts/manage', {'action':'create','name':name,'kind':'mac'})
        self.assertEqual(status, 200, raw)
        return json.loads(raw)

    def report(self, token, data=None):
        return self.request('POST', '/api/hosts/report', data or {'schema':1,'hostname':'sample','os':'Darwin','cpuPercent':12,'services':[{'name':'python','address':'127.0.0.1','port':8765,'pid':15}]}, {'Authorization':'Bearer '+token,'Cookie':''})

    def test_report_auth_and_persistence(self):
        self.assertEqual(self.request('GET','/api/hosts')[0],401)
        self.login();host=self.create()
        pending=json.loads(self.request('GET','/api/hosts')[2])['hosts'][0]
        self.assertEqual(pending['status'],'pending')
        self.assertEqual(self.report('bad')[0],401)
        self.assertEqual(self.report(host['token'])[0],200)
        self.assertEqual(self.request('GET','/api/hosts',headers={'Cookie':'','Authorization':'Bearer '+host['token']})[0],401)
        result=self.request('GET','/api/hosts')[2]
        self.assertNotIn(host['token'].encode(), result)
        live=json.loads(result)['hosts'][0]
        self.assertEqual(live['status'],'online');self.assertEqual(live['report']['services'][0]['port'],8765)
        row=self.db.execute('SELECT token_hash FROM managed_host').fetchone()
        self.assertEqual(row[0],hashlib.sha256(host['token'].encode()).hexdigest())
        from kanban_server import connect
        self.db.close();self.db=connect(self.server.db_path);self.server.db_conn=self.db
        self.assertEqual(json.loads(self.request('GET','/api/hosts')[2])['hosts'][0]['id'],host['id'])
        self.db.execute('UPDATE managed_host SET last_seen=?',(int(time.time())-181,))
        self.assertEqual(json.loads(self.request('GET','/api/hosts')[2])['hosts'][0]['status'],'offline')

    def test_owner_isolation_and_credential_rotation(self):
        self.login();host=self.create();admin=self.cookie
        self.request('POST','/api/accounts',{'action':'create','username':'other','password':'test-other-pass'})
        self.login_user('other','test-other-pass')
        self.assertEqual(json.loads(self.request('GET','/api/hosts')[2])['hosts'],[])
        for action in ('update','rotate','archive'):
            self.assertEqual(self.request('POST','/api/hosts/manage',{'action':action,'id':host['id'],'name':'oops'})[0],404)
        self.cookie=admin;self.username='admin'
        rotated=json.loads(self.request('POST','/api/hosts/manage',{'action':'rotate','id':host['id']})[2])
        self.assertEqual(self.report(host['token'])[0],401)
        self.assertEqual(self.report(rotated['token'])[0],200)
        self.assertEqual(self.request('POST','/api/hosts/manage',{'action':'archive','id':host['id']})[0],200)
        self.assertEqual(self.report(rotated['token'])[0],401)

    def test_cluster_membership_and_capability_assignment(self):
        self.login()
        host = self.create()
        live = json.loads(self.request('GET', '/api/hosts')[2])['hosts'][0]
        # Defaults: no machine joins the cluster on its own, nothing is granted.
        self.assertFalse(live['cluster'])
        self.assertEqual(live['capabilities'], [])
        self.assertEqual(live['control'], [])
        self.assertEqual(live['shell'], 'posix')
        self.assertEqual(live['agents'], {})

        status, _, raw = self.request('POST', '/api/hosts/manage', {
            'action': 'update', 'id': host['id'], 'cluster': True,
            'capabilities': ['rea', 'embedded'], 'control': ['probe'], 'shell': 'posix',
            'agents': {'dsh': '0.1.5-rc.3', 'gpu': 'Intel Iris'},
        })
        self.assertEqual(status, 200, raw)
        live = json.loads(self.request('GET', '/api/hosts')[2])['hosts'][0]
        self.assertTrue(live['cluster'])
        self.assertEqual(live['capabilities'], ['rea', 'embedded'])
        self.assertEqual(live['control'], ['probe'])
        self.assertEqual(live['agents']['gpu'], 'Intel Iris')
        self.assertGreater(live['lastProbe'], 0)

        # Leaving the cluster keeps the capability record for the next time.
        self.request('POST', '/api/hosts/manage', {'action': 'update', 'id': host['id'], 'cluster': False})
        live = json.loads(self.request('GET', '/api/hosts')[2])['hosts'][0]
        self.assertFalse(live['cluster'])
        self.assertEqual(live['capabilities'], ['rea', 'embedded'])

        for bad in ({'capabilities': ['gpu']}, {'control': ['rm-rf']}, {'agents': 'nope'}):
            payload = {'action': 'update', 'id': host['id']}
            payload.update(bad)
            self.assertEqual(self.request('POST', '/api/hosts/manage', payload)[0], 400, bad)

    def test_agent_host_carries_its_own_transport_and_quota(self):
        self.login()
        status, _, raw = self.request('POST', '/api/hosts/manage', {
            'action': 'create', 'name': 'Gemini · antigravity', 'kind': 'agent',
        })
        self.assertEqual(status, 200, raw)
        host = json.loads(raw)
        live = json.loads(self.request('GET', '/api/hosts')[2])['hosts'][0]
        # A cloud agent defaults to plain ssh transport until it is configured.
        self.assertEqual(live['transport'], 'ssh')
        self.assertEqual(live['agentId'], '')
        self.assertEqual(live['quota'], {})

        status, _, raw = self.request('POST', '/api/hosts/manage', {
            'action': 'update', 'id': host['id'], 'transport': 'http',
            'agentId': 'antigravity-preview-09-2026', 'quota': {'dailyRuns': 10, 'maxTokens': 50000},
        })
        self.assertEqual(status, 200, raw)
        live = json.loads(self.request('GET', '/api/hosts')[2])['hosts'][0]
        self.assertEqual(live['kind'], 'agent')
        self.assertEqual(live['transport'], 'http')
        self.assertEqual(live['agentId'], 'antigravity-preview-09-2026')
        self.assertEqual(live['quota']['dailyRuns'], 10)

        for bad in ({'transport': 'carrier-pigeon'}, {'agentId': 'bad id'}, {'agentId': 'a"b'}, {'quota': 'nope'}):
            payload = {'action': 'update', 'id': host['id']}
            payload.update(bad)
            self.assertEqual(self.request('POST', '/api/hosts/manage', payload)[0], 400, bad)

    def test_input_limits_and_untrusted_report(self):
        self.login();host=self.create()
        self.assertEqual(self.report(host['token'],{'schema':1,'cpuPercent':101})[0],400)
        self.assertEqual(self.report(host['token'],{'schema':1,'services':[{'name':'bad','port':70000}]})[0],400)
        self.assertEqual(self.report(host['token'],{'schema':1,'services':[{'pid':float('nan')}]})[0],400)
        self.assertEqual(self.report(host['token'],{'schema':1,'services':[{}]*1001})[0],400)
        self.assertEqual(self.report(host['token'],{'schema':1,'hostname':'x'*300000})[0],413)
        report=clean_report({'schema':1,'secret':'must not be stored','services':[{'name':'test','cmdline':'secret'}]})
        self.assertNotIn('secret',json.dumps(report));self.assertNotIn('cmdline',json.dumps(report))
        self.assertEqual(self.request('POST','/api/hosts/manage',{'action':'create','name':'','kind':'mac'})[0],400)
        self.assertEqual(self.request('POST','/api/hosts/manage',{'action':'create','name':'x','kind':'bad'})[0],400)
        self.assertEqual(self.request('POST','/api/hosts/manage',{'action':'create','name':'x'},headers={'X-Kanban-User':'other'})[0],401)
        self.assertEqual(self.request('POST','/api/hosts/manage',{'action':'create','name':'x'},headers={'Origin':'https://evil.example'})[0],403)

    def test_disabled_account_blocks_telemetry(self):
        self.login();admin=self.cookie
        self.request('POST','/api/accounts',{'action':'create','username':'other','password':'test-other-pass'})
        self.login_user('other','test-other-pass');host=self.create()
        self.cookie=admin;self.username='admin'
        self.request('POST','/api/accounts',{'action':'disable','username':'other'})
        self.assertEqual(self.report(host['token'])[0],401)

    def test_public_address_persists_across_reports_and_old_clients(self):
        self.login();host=self.create()
        path='/api/hosts/manage'
        self.assertEqual(self.request('POST',path,{'action':'update','id':host['id'],'publicAddress':'47.96.225.65'})[0],200)
        self.assertEqual(self.report(host['token'])[0],200)
        self.assertEqual(self.request('POST',path,{'action':'update','id':host['id'],'name':'Renamed'})[0],200)
        current=json.loads(self.request('GET','/api/hosts')[2])['hosts'][0]
        self.assertEqual(current['publicAddress'],'47.96.225.65')
        for invalid in ('192.168.1.2','not-an-ip','127.0.0.1'):
            self.assertEqual(self.request('POST',path,{'action':'update','id':host['id'],'publicAddress':invalid})[0],400)
        self.assertEqual(self.request('POST',path,{'action':'update','id':host['id'],'publicAddress':''})[0],200)

    def test_ssh_instructions_are_owned_and_not_overwritten_by_telemetry(self):
        self.login();host=self.create();path='/api/hosts/manage'
        command='ssh -J root@47.96.225.65 -p 2202 a123@127.0.0.1'
        self.assertEqual(self.request('POST',path,{'action':'update','id':host['id'],'sshCommand':command,'sshNotes':'需要当前 Mac 的密钥'})[0],200)
        self.assertEqual(self.report(host['token'],{'schema':1,'sshCommand':'untrusted'})[0],200)
        self.assertEqual(self.request('POST',path,{'action':'update','id':host['id'],'name':'Rename'})[0],200)
        saved=json.loads(self.request('GET','/api/hosts')[2])['hosts'][0]
        self.assertEqual(saved['sshCommand'],command)
        self.assertEqual(saved['sshNotes'],'需要当前 Mac 的密钥')
        self.assertEqual(self.request('POST',path,{'action':'update','id':host['id'],'sshCommand':'x'*2001})[0],400)

    def test_linux_collection_and_partial_failure(self):
        def command(args, **kwargs):
            if args[0]=='ip':return '[]'
            if args[0]=='ss':return 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=123,fd=3))\nLISTEN 0 128 [::]:443 [::]:*'
            if args[0]=='systemctl':return 'nginx.service loaded active running Nginx'
            return ''
        original=agent.Path.read_text
        def read(path,*args,**kwargs):
            if str(path)=='/proc/meminfo':return 'MemTotal: 1000 kB\nMemAvailable: 500 kB'
            if str(path)=='/proc/uptime':return '500.0 100.0'
            if str(path)=='/proc/stat':return 'cpu 10 0 0 30 0 0 0 0'
            return original(path,*args,**kwargs)
        with patch.object(agent.platform,'system',return_value='Linux'),patch.object(agent,'run',side_effect=command),patch.object(agent.shutil,'which',return_value='/bin/tool'),patch.object(agent.Path,'read_text',read),patch.object(agent.time,'sleep'):
            report=agent.collect()
        checked=clean_report(report)
        self.assertEqual(checked['memoryPercent'],50)
        self.assertEqual(checked['services'][0]['name'],'sshd')
        self.assertEqual(checked['services'][1]['port'],443)
        self.assertEqual(checked['services'][2]['name'],'nginx.service')


if __name__=='__main__':unittest.main()
