"""Durable, per-workspace retrieval indexes. Originals never leave the account boundary."""
import base64,json,os,sqlite3,threading,time
from pathlib import Path
from urllib.request import Request,urlopen

def setup(conn):
    conn.executescript('''CREATE TABLE IF NOT EXISTS personal_index(
      id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,ocr_text TEXT NOT NULL DEFAULT '',vector TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL DEFAULT '',deleted INTEGER NOT NULL DEFAULT 0,error TEXT NOT NULL DEFAULT '');
      INSERT OR IGNORE INTO personal_index(id) SELECT id FROM personal_inbox;''')

def call(payload,timeout=100):
    config=Path(os.environ.get('KANBAN_INDEX_CONFIG','/var/lib/kanban/inbox-index.json'))
    c=json.loads(config.read_text())
    req=Request(c['url'].rstrip('/')+'/internal/kanban/process',data=json.dumps(payload).encode(),headers={'Content-Type':'application/json','X-Kanban-Index-Token':c['token']})
    with urlopen(req,timeout=timeout) as r:return json.load(r)

def search(conn,q,archived):
    q=q.strip()[:500];rows=conn.execute('''SELECT p.*,i.status AS index_status,i.ocr_text,i.vector,i.external_id FROM personal_inbox p
      LEFT JOIN personal_index i ON i.id=p.id WHERE (? IS NULL OR p.archived=?) ORDER BY p.created DESC,p.id DESC''',(archived,archived)).fetchall()
    matches=[];needle=q.casefold()
    for row in rows:
        r=dict(row);r['_keyword']=needle in '\n'.join(str(r.get(k,'')) for k in ('title','content','filename','url','ocr_text')).casefold()
        matches.append(r)
    return matches

def ranked(rows,result):
    scores={}
    for hit in result.get('hits',[]):
        if isinstance(hit,dict):
            ident=str(hit.get('knowledge_id'));scores[ident]=max(scores.get(ident,0),float(hit.get('score') or 0))
    vector=result.get('vector') or []
    out=[]
    for row in rows:
        score=scores.get(row['external_id'],0)
        if row['vector'] and vector:
            other=json.loads(row['vector'])
            if len(other)==len(vector):score=max(score,sum(a*b for a,b in zip(vector,other)))
        if row['_keyword'] or score>=.25:out.append((max(score,.8 if row['_keyword'] else 0),row))
    return [r for _,r in sorted(out,key=lambda pair:pair[0],reverse=True)]

def start(server,stop):
    def loop():
        while not stop.wait(5):
            try:
                with server.db_lock:
                    users=server.db_conn.execute('SELECT username,workspace FROM auth_user WHERE enabled=1').fetchall()
                for user in users:
                    path=server.db_path if user['username']=='admin' else server.db_path.parent/'workspaces'/str(user['workspace'])/'kanban.db'
                    if not path.exists():continue
                    conn=sqlite3.connect(path,isolation_level=None);conn.row_factory=sqlite3.Row
                    try:
                        if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='personal_inbox'").fetchone():continue
                        with server.db_lock:
                            setup(conn)
                            job=conn.execute('SELECT * FROM personal_index WHERE status IN ("pending","retry","processing") AND retry_at<=? ORDER BY retry_at LIMIT 1',(int(time.time()),)).fetchone()
                            if not job:continue
                            item=conn.execute('SELECT * FROM personal_inbox WHERE id=?',(job['id'],)).fetchone()
                        owner='admin' if user['username']=='admin' else user['workspace']
                        try:
                            if job['deleted'] or not item:
                                call({'action':'delete','owner':owner,'external_id':job['external_id']})
                                with server.db_lock:conn.execute('DELETE FROM personal_index WHERE id=?',(job['id'],))
                                continue
                            if job['external_id']:
                                status=call({'action':'status','owner':owner,'external_id':job['external_id']})['parse_status']
                                with server.db_lock:
                                    if status=='failed':conn.execute('UPDATE personal_index SET external_id="",status="retry",retry_at=? WHERE id=?',(int(time.time())+30,job['id']))
                                    else:conn.execute('UPDATE personal_index SET status=?,retry_at=? WHERE id=?',('ready' if status=='completed' else 'processing',int(time.time())+15,job['id']))
                                continue
                            payload=dict(item);payload.update(owner=owner,text=item['content'])
                            if item['kind']=='file':payload['file']=base64.b64encode((path.parent/'personal-uploads'/item['id']).read_bytes()).decode()
                            result=call(payload)
                            with server.db_lock:
                                # Deletion during inference schedules external cleanup rather than resurrecting content.
                                alive=conn.execute('SELECT 1 FROM personal_inbox WHERE id=?',(job['id'],)).fetchone()
                                conn.execute('UPDATE personal_index SET status=?,ocr_text=?,vector=?,external_id=?,error="",retry_at=0 WHERE id=?',(('processing' if result.get('external_id') and result.get('parse_status')!='completed' else 'ready') if alive else 'pending',result.get('ocr_text','') if alive else '',json.dumps(result['vector']) if alive and result.get('vector') else '',result.get('external_id',''),job['id']))
                        except Exception as error:
                            with server.db_lock:conn.execute('UPDATE personal_index SET status="retry",attempts=attempts+1,retry_at=?,error=? WHERE id=?',(int(time.time())+min(900,15*2**min(job['attempts'],6)),type(error).__name__,job['id']))
                    finally:conn.close()
            except Exception:pass
    thread=threading.Thread(target=loop,daemon=True,name='inbox-index');thread.start();return thread
