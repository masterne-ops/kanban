"""Read-only keyword search over one authenticated workspace, including saved OCR."""
from collections import Counter

KINDS = ('project', 'task', 'branch', 'node', 'subtask', 'inbox', 'knowledge', 'readme')


def search_workspace(conn, state, query, kind='all', offset=0, limit=40):
    state = state or {'boards': [], 'tasks': [], 'chains': []}
    needle = query.casefold()
    projects = {b['key']: b['label'] for b in state.get('boards', [])}
    tasks = {t['id']: t for t in state.get('tasks', [])}
    results = []

    def add(category, ident, title, fields=(), **location):
        title = str(title or '未命名')
        texts = [title]+[str(v or '') for v in fields]
        matches = [value for value in texts if needle in value.casefold()]
        if not matches:
            return
        # Return a bounded excerpt, never attachment bytes, vectors or credentials.
        body = next((value for value in texts[1:] if needle in value.casefold()), '')
        if not body:
            body = next((value for value in texts[1:] if value), '')
        index = body.casefold().find(needle)
        start = max(0, index-45)
        snippet = ('…' if start else '')+body[start:start+180]+('…' if len(body)>start+180 else '')
        results.append({'kind':category, 'id':str(ident), 'title':title, 'snippet':snippet,
                        'rank':0 if title.casefold()==needle else 1 if needle in title.casefold() else 2, **location})

    for board in state.get('boards', []):
        add('project', board['key'], board['label'], (board.get('localPath'),board.get('githubUrl')), project=board['key'], path=board['label'])
    for task in tasks.values():
        project=task.get('board') or ''
        path=projects.get(project,'未分类')
        add('task',task['id'],task.get('title'),(task.get('desc'),task.get('assignee'), ' '.join(task.get('labels') or [task.get('type') or ''])),project=project,task=task['id'],path=path,status=task.get('status','todo'))
    for chain in state.get('chains', []):
        parent=tasks.get(chain.get('taskId'))
        if not parent:continue
        project=parent.get('board') or ''
        base=[projects.get(project,'未分类'),parent['title']]
        for branch in chain.get('branches', []):
            loc={'project':project,'task':parent['id'],'branch':branch['id']}
            add('branch',branch['id'],branch.get('title'),(branch.get('content'),),path=' / '.join(base),**loc)
            for node in branch.get('nodes', []):
                node_loc={**loc,'node':node['id']}
                add('node',node['id'],node.get('title'),(node.get('content'),),path=' / '.join(base+[branch.get('title') or '未命名支线']),**node_loc)
                for child in node.get('tasks', []):
                    add('subtask',child['id'],child.get('title'),(child.get('content'),child.get('expected'),child.get('owner')),path=' / '.join(base+[branch.get('title') or '未命名支线',node.get('title') or '未命名节点']),status=child.get('status','todo'),**node_loc)
    tables={r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'project_readme' in tables:
        for row in conn.execute('SELECT project,content FROM project_readme'):
            if row['project'] in projects:
                add('readme',row['project'],projects[row['project']]+' · README',(row['content'],),project=row['project'],path=projects[row['project']])
    if 'project_inbox' in tables:
        for row in conn.execute('SELECT id,project,title,content,filename,archived FROM project_inbox ORDER BY created DESC,id DESC'):
            if row['project'] in projects:
                add('knowledge',row['id'],row['title'],(row['content'],row['filename']),project=row['project'],archived=bool(row['archived']),path=projects[row['project']]+' / 知识库')
    if 'personal_inbox' in tables:
        sql='SELECT p.id,p.title,p.content,p.url,p.filename,p.archived'
        sql+=',i.ocr_text FROM personal_inbox p LEFT JOIN personal_index i ON i.id=p.id' if 'personal_index' in tables else ",'' AS ocr_text FROM personal_inbox p"
        for row in conn.execute(sql+' ORDER BY p.created DESC,p.id DESC'):
            add('inbox',row['id'],row['title'],(row['content'],row['filename'],row['url'],row['ocr_text']),archived=bool(row['archived']),path='我的 Inbox')
    results.sort(key=lambda item:(item['rank'],KINDS.index(item['kind'])))
    counts=dict(Counter(item['kind'] for item in results))
    selected=[item for item in results if kind=='all' or item['kind']==kind]
    page=selected[offset:offset+limit]
    for item in page:item.pop('rank',None)
    return {'items':page,'total':len(selected),'counts':counts,'more':offset+limit<len(selected)}
