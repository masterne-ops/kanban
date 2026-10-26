import json
import unittest
from urllib.parse import urlencode
import test_server as fixture


class SearchTest(unittest.TestCase):
    setUp=fixture.ServerTest.setUp
    tearDown=fixture.ServerTest.tearDown
    request=fixture.ServerTest.request
    login=fixture.ServerTest.login
    login_user=fixture.ServerTest.login_user

    def prepare(self):
        self.login()
        state={'boards':[{'key':'p','label':'Project Searchable'},{'key':'q','label':'Other'}], 'types':{},'tasks':[
            {'id':'a','board':'p','title':'Alpha','desc':'Literal 199 and 50% off','labels':['keyword-label'],'status':'done'},
            {'id':'b','board':'q','title':'Beta'}], 'chains':[{'taskId':'a','branches':[{'id':'br','title':'Branch direction','nodes':[{'id':'nd','title':'Node checkpoint','tasks':[{'id':'sub','title':'Child title','content':'Body-only detail','expected':'Expected outcome','owner':'Alice'}]}]}]}]}
        self.assertEqual(self.request('PUT','/api/state',{'version':0,'state':state})[0],200)
        self.assertEqual(self.request('POST','/api/project/readme',{'project':'p','content':'README unique document','version':0})[0],200)
        self.assertEqual(self.request('POST','/api/inbox/add',{'context':{'project':'p'},'kind':'note','title':'Knowledge material','content':'Reference unique text'})[0],200)
        self.assertEqual(self.request('POST','/api/personal-inbox/add',{'text':'Inbox unique body','title':'Personal note','request_id':'search-test'})[0],201)
        self.personal=self.db.execute('SELECT id FROM personal_inbox').fetchone()[0]
        self.db.execute('UPDATE personal_index SET ocr_text=?,status=? WHERE id=?',('Image OCR 199 STRASSE','ready',self.personal))
        self.knowledge=self.db.execute('SELECT id FROM project_inbox').fetchone()[0]

    def search(self,q,**kwargs):
        status,_,raw=self.request('GET','/api/search?'+urlencode({'q':q,**kwargs}))
        self.assertEqual(status,200,raw);return json.loads(raw)

    def test_all_entity_types_and_deep_locations(self):
        self.prepare()
        cases={'Searchable':'project','199':'task','Branch direction':'branch','checkpoint':'node','Body-only':'subtask','unique document':'readme','Reference unique':'knowledge','Inbox unique':'inbox','keyword-label':'task','Image OCR':'inbox','straße':'inbox'}
        for query,kind in cases.items():
            result=self.search(query)
            self.assertIn(kind,[item['kind'] for item in result['items']],query)
        child=self.search('Expected outcome')['items'][0]
        self.assertEqual((child['project'],child['task'],child['branch'],child['node'],child['id']),('p','a','br','nd','sub'))
        self.assertEqual(self.search('%')['total'],1)
        self.assertEqual(self.search('no-such-text')['total'],0)
        before=json.loads(self.request('GET','/api/state')[2])
        self.search('199');self.assertEqual(json.loads(self.request('GET','/api/state')[2]),before)

    def test_account_isolation_and_targeted_inbox_reads(self):
        self.prepare();admin=self.cookie
        # Exact item reads support navigation without relying on the first page.
        result=json.loads(self.request('GET','/api/personal-inbox?'+urlencode({'id':self.personal}))[2]);self.assertEqual(result['items'][0]['id'],self.personal)
        result=json.loads(self.request('GET','/api/inbox?'+urlencode({'project':'p','id':self.knowledge}))[2]);self.assertEqual(result['items'][0]['id'],self.knowledge)
        self.assertEqual(json.loads(self.request('GET','/api/inbox?project=q&id='+self.knowledge)[2])['items'],[])
        self.request('POST','/api/accounts',{'action':'create','username':'other','password':'other-test-pass'})
        self.login_user('other','other-test-pass')
        self.assertEqual(self.search('unique')['total'],0)
        self.assertEqual(self.search('199')['total'],0)
        self.assertEqual(self.search('Searchable',username='admin')['total'],0)
        self.assertEqual(json.loads(self.request('GET','/api/personal-inbox?id='+self.personal)[2])['items'],[])
        self.cookie=admin;self.username='admin'
        self.assertEqual(self.search('199')['total'],2)
        self.cookie='';self.assertEqual(self.request('GET','/api/search?q=199')[0],401)

    def test_archived_content_ocr_and_payload_privacy(self):
        self.prepare()
        self.request('POST','/api/personal-inbox/archive',{'id':self.personal,'archived':True,'project':'p'})
        self.request('POST','/api/inbox/archive',{'id':self.knowledge,'archived':True})
        item=next(i for i in self.search('Image OCR')['items'] if i['kind']=='inbox')
        self.assertTrue(item['archived']);self.assertIn('199',item['snippet'])
        self.assertTrue(self.search('Reference unique')['items'][0]['archived'])
        payload=json.dumps(self.search('unique'))
        for private in ('token','vector','password_hash','fingerprint','request_id'):
            self.assertNotIn(private,payload)

    def test_pagination_filters_and_invalid_parameters(self):
        self.login();state={'boards':[{'key':'p','label':'P'}],'tasks':[{'id':str(i),'title':'Needle '+str(i),'board':'p'} for i in range(45)],'types':{}}
        self.request('PUT','/api/state',{'version':0,'state':state})
        first=self.search('needle');second=self.search('needle',offset=40)
        self.assertEqual(first['total'],45);self.assertEqual(len(first['items']),40);self.assertTrue(first['more'])
        self.assertEqual(len(second['items']),5);self.assertFalse(second['more'])
        self.assertFalse({i['id'] for i in first['items']}&{i['id'] for i in second['items']})
        empty=self.search('needle',kind='branch');self.assertEqual(empty['total'],0);self.assertEqual(empty['counts']['task'],45)
        for params in ({'q':''},{'q':'x'*201},{'q':'x','offset':'bad'},{'q':'x','offset':-1},{'q':'x','kind':'secret'}):
            self.assertEqual(self.request('GET','/api/search?'+urlencode(params))[0],400)


if __name__=='__main__':unittest.main()
