import json,os,subprocess,sys,unittest
from pathlib import Path
from unittest.mock import patch
import test_server as fixture

SCRIPT=Path(__file__).resolve().parents[1]/'cli/kanban_cli.py'
sys.path.insert(0,str(SCRIPT.parent))
import kanban_cli as cli

class CLITest(unittest.TestCase):
    setUp=fixture.ServerTest.setUp
    tearDown=fixture.ServerTest.tearDown
    request=fixture.ServerTest.request
    def call(self,*args,input=None,code=0):
        env={k:v for k,v in os.environ.items() if k not in ('KANBAN_SESSION_TOKEN','KANBAN_USERNAME','KANBAN_URL','KANBAN_CONFIG')}
        result=subprocess.run([sys.executable,str(SCRIPT),'--config',self.tmp.name+'/cli.json',*args],input=input,text=True,capture_output=True,env=env)
        self.assertEqual(result.returncode,code,result.stdout+' '+result.stderr)
        self.assertEqual(result.stderr,'');return json.loads(result.stdout)
    def sign_in(self):
        result=self.call('--url',f'http://127.0.0.1:{self.server.server_port}/','auth','login','--username','admin','--password-stdin',input='test-password-only\n')
        self.assertEqual(result['meta']['username'],'admin');self.assertEqual((Path(self.tmp.name)/'cli.json').stat().st_mode & 0o777,0o600)
    def test_full_project_task_hierarchy_and_numbering(self):
        self.sign_in();project=self.call('project','create','--name','CLI Project','--id','plugin-project')['data'];self.assertGreaterEqual(project['no'],0)
        task=self.call('task','create','--project',project['key'],'--title','First','--label','A','--label','B','--priority','high','--id','plugin-task')['data'];self.assertEqual(task['no'],0)
        branch=self.call('branch','create','--task',task['id'],'--title','Research')['data']
        node=self.call('node','create','--task',task['id'],'--branch',branch['id'],'--title','Validate')['data']
        sub=self.call('subtask','create','--task',task['id'],'--branch',branch['id'],'--node',node['id'],'--title','Experiment','--due','2026-12-01')['data']
        self.call('subtask','update',sub['id'],'--task',task['id'],'--branch',branch['id'],'--node',node['id'],'--status','done')
        self.call('label','rename','--project',project['key'],'--name','A','--new-name','C')
        changed=self.call('task','update',task['id'],'--status','done')['data'];self.assertEqual(changed['labels'],['C','B']);self.assertTrue(changed['doneAt'])
        self.call('task','delete',task['id'],code=2)
        self.call('task','delete',task['id'],'--yes')
        task2=self.call('task','create','--project','#'+str(project['no']),'--title','Next')['data'];self.assertEqual(task2['no'],1)
        self.call('project','delete',project['key'],'--yes');self.assertEqual(self.call('task','get',task2['id'])['data']['board'],'')
    def test_inbox_knowledge_readme_and_download(self):
        self.sign_in();project=self.call('project','create','--name','P')['data']['key']
        self.call('readme','set','--project',project,'--stdin',input='Project readme\n')
        self.assertEqual(self.call('readme','get','--project',project)['data']['content'],'Project readme\n')
        item=self.call('inbox','send','--text','Searchable idea','--request-id','fixture-note')['data']
        self.assertTrue(self.call('inbox','send','--text','Searchable idea','--request-id','fixture-note')['data']['duplicate'])
        self.call('inbox','archive',item['id'],'--project',project)
        self.assertEqual(len(self.call('kb','list','--project',project)['data']['items']),1)
        self.assertEqual(len(self.call('inbox','search','Searchable')['data']['items']),1)
        file=Path(self.tmp.name)/'sample.txt';file.write_text('Original contents')
        ident=self.call('inbox','send','--file',str(file))['data']['id'];out=Path(self.tmp.name)/'download.txt'
        self.call('inbox','download',ident,'--output',str(out));self.assertEqual(out.read_text(),'Original contents')
        self.call('inbox','download',ident,'--output',str(out),code=6)
        self.call('inbox','delete',ident,'--yes')
    def test_discovery_errors_and_stale_writes(self):
        self.assertTrue(self.call('schema')['data']['discovery']['commands']['task'])
        self.call('task','unknown',code=2)
        self.call('project','list',code=3)
        self.sign_in();self.call('project','create','--name','P','--id','fixed')
        self.assertEqual(self.call('project','create','--name','P','--id','fixed',code=4)['error']['code'],'ALREADY_EXISTS')
        self.assertEqual(self.call('--if-version','0','project','update','fixed','--name','Wrong',code=4)['error']['code'],'CONFLICT')
        self.assertEqual(self.call('project','get','fixed')['data']['label'],'P')
        self.call('task','create','--project','fixed','--title','Bad date','--due','2026-02-30',code=2)
        self.call('task','create','--project','fixed','--title','Bad compact date','--due','20261024',code=2)
        self.call('readme','set','--project','fixed',code=2)
        invalid=Path(self.tmp.name)/'invalid.json';invalid.write_text('[1,2]')
        self.assertEqual(self.call('state','import','--file',str(invalid),'--yes',code=2)['error']['code'],'INVALID_STATE')
        self.call('auth','logout');self.call('project','list',code=3)
    def test_accounts_isolation_and_server_bound_credentials(self):
        self.sign_in();self.call('project','create','--name','Private admin project')
        self.call('account','create','--username','cli-alice','--password-stdin',input='alice-fixture-pass')
        other=self.tmp.name+'/alice.json'
        self.call('--config',other,'--url',f'http://127.0.0.1:{self.server.server_port}/','auth','login','--username','cli-alice','--password-stdin',input='alice-fixture-pass')
        self.assertEqual(self.call('--config',other,'project','list')['data'],[])
        self.call('--config',other,'account','list',code=3)
        self.assertEqual(self.call('--url','https://example.invalid/','project','list',code=3)['error']['code'],'SERVER_MISMATCH')
        self.call('account','disable','--username','cli-alice','--yes')
        self.call('--config',other,'project','list',code=3)

    def test_project_paths_and_legacy_client_preservation(self):
        self.sign_in()
        project=self.call('project','create','--name','Paths','--local-path','/Users/demo/My Project','--github-url','https://github.com/example/project')['data']
        self.assertEqual(self.call('project','get',project['key'])['data']['localPath'],'/Users/demo/My Project')
        self.call('project','update',project['key'],'--local-path',r'C:\work\project')
        args=cli.build_parser().parse_args(['--config',self.tmp.name+'/cli.json','project','list']);client=cli.Client(args);state=client.state()
        board=next(b for b in state['boards'] if b['key']==project['key']);board.pop('localPath');board.pop('githubUrl');board['label']='Legacy rename'
        client.commit(state)
        result=self.call('project','get',project['key'])['data'];self.assertEqual(result['localPath'],r'C:\work\project');self.assertEqual(result['githubUrl'],'https://github.com/example/project')
        self.call('project','update',project['key'],'--github-url','')
        self.assertEqual(self.call('project','get',project['key'])['data']['githubUrl'],'')

    def test_actual_commit_conflict_does_not_overwrite(self):
        self.sign_in()
        args=cli.build_parser().parse_args(['--config',self.tmp.name+'/cli.json','project','list']);client=cli.Client(args);state=client.state()
        self.call('project','create','--name','Concurrent','--id','concurrent')
        state['boards'].append({'key':'stale','label':'Stale'})
        with self.assertRaises(cli.Failure) as error:client.commit(state)
        self.assertEqual(error.exception.code,'CONFLICT')
        self.assertEqual([b['key'] for b in self.call('project','list')['data']],['concurrent'])
