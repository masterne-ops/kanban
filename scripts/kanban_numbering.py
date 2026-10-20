"""Permanent numbering ledgers. Deleted entities never release their numbers."""
def allocate(conn, table, identity, scope=None, hint=None):
    if scope is None:
        row = conn.execute('SELECT no FROM number_project WHERE identity=?', (identity,)).fetchone()
        if row: return row[0]
        next_no = conn.execute('SELECT COALESCE(MAX(no),-1)+1 FROM number_project').fetchone()[0]
        no = max(next_no, hint if isinstance(hint,int) and hint >= 0 else 0)
        conn.execute('INSERT INTO number_project VALUES (?,?)', (identity,no))
    else:
        row = conn.execute('SELECT no FROM number_task WHERE identity=? AND scope=?', (identity,scope)).fetchone()
        if row: return row[0]
        next_no = conn.execute('SELECT COALESCE(MAX(no),-1)+1 FROM number_task WHERE scope=?', (scope,)).fetchone()[0]
        no = max(next_no, hint if isinstance(hint,int) and hint >= 0 else 0)
        conn.execute('INSERT INTO number_task VALUES (?,?,?)', (identity,scope,no))
    return no


def migrate(conn):
    conn.executescript('''
      DROP INDEX IF EXISTS idx_kanban_task_no;
      CREATE TABLE IF NOT EXISTS number_project(identity TEXT PRIMARY KEY, no INTEGER NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS number_task(identity TEXT NOT NULL, scope TEXT NOT NULL, no INTEGER NOT NULL,
        PRIMARY KEY(identity,scope), UNIQUE(scope,no));
    ''')
    for row in conn.execute("SELECT key FROM kanban_board WHERE key<>'_uncategorized' ORDER BY sort_order,key").fetchall():
        allocate(conn,'project',row[0])
    for row in conn.execute('SELECT id,board_key FROM kanban_task ORDER BY sort_order,created_at,id').fetchall():
        no = allocate(conn,'task',row[0],row[1])
        conn.execute('UPDATE kanban_task SET task_no=? WHERE id=?',(no,row[0]))


def metadata(conn):
    project_nos = {r[0]:r[1] for r in conn.execute('SELECT identity,no FROM number_project')}
    next_tasks = {r[0]:r[1] for r in conn.execute('SELECT scope,MAX(no)+1 FROM number_task GROUP BY scope')}
    return project_nos, max(project_nos.values(),default=-1)+1, next_tasks
