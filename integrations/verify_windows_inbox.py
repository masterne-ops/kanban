import json,urllib.request,base64,io,secrets,time
from pathlib import Path
from PIL import Image,ImageDraw,ImageFont
c=json.loads(Path(r'C:\camera-ai-gateway\config\kanban-inbox.json').read_text());owner='qa-'+secrets.token_hex(5)
def call(body):
 req=urllib.request.Request('http://192.168.110.23:18767/internal/kanban/process',data=json.dumps(body).encode(),headers={'Content-Type':'application/json','X-Kanban-Index-Token':c['token']})
 try:
  with urllib.request.urlopen(req,timeout=150) as r:return json.load(r)
 except urllib.error.HTTPError as e:raise RuntimeError(e.read().decode())
image=Image.new('RGB',(1100,300),'white');d=ImageDraw.Draw(image);font=ImageFont.truetype(r'C:\Windows\Fonts\arial.ttf',40)
d.text((30,30),'Chat record: Alice and Bob',fill='black',font=font);d.text((30,100),'Launch the project next Tuesday.',fill='black',font=font)
buf=io.BytesIO();image.save(buf,format='PNG');result=None
try:
 result=call({'owner':owner,'id':secrets.token_hex(16),'file':base64.b64encode(buf.getvalue()).decode(),'filename':'chat.png','title':'Synthetic chat screenshot','text':''})
 print(json.dumps({'vector_dims':len(result.get('vector') or []),'ocr_contains_launch':'launch' in result.get('ocr_text','').lower(),'weknora_created':bool(result.get('external_id')),'parse_status':result.get('parse_status')}))
 assert len(result.get('vector') or [])==768 and 'launch' in result.get('ocr_text','').lower() and result.get('external_id')
 for attempt in range(24):
  status=call({'owner':owner,'action':'status','external_id':result['external_id']})['parse_status']
  if status=='completed':break
  assert status!='failed','WeKnora parse failed'
  time.sleep(3)
 assert status=='completed','WeKnora not complete before timeout'
 query=call({'owner':owner,'action':'query','query':'launch the project next Tuesday'})
 assert any(h.get('knowledge_id')==result['external_id'] for h in query.get('hits',[])), 'WeKnora did not retrieve the test document'
 call({'owner':owner,'action':'delete','external_id':result['external_id']})
 print('PASS: screenshot embedding + OCR + WeKnora parsing + search recall + deletion')
finally:
 key=Path(c['weknora_key_file']).read_text().strip()
 def wk(path,method='GET'):
  req=urllib.request.Request('http://127.0.0.1:8080/api/v1'+path,headers={'X-API-Key':key},method=method)
  with urllib.request.urlopen(req,timeout=20) as r:return json.load(r)
 for kb in wk('/knowledge-bases')['data']:
  if kb['name']=='kanban-inbox-'+owner:wk('/knowledge-bases/'+kb['id'],'DELETE')
