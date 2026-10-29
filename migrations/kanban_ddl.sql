-- 工作看板（本地）数据库结构
-- 目标库：db/kanban.db —— 独立于生产分析库 product_flow.db
--   （product_flow.db 会被 sync-db.bat 整库覆盖，看板数据不能放里面）
--
-- 应用方式：scripts/kanban_server.py 启动时按 PRAGMA user_version 自动应用。
-- 手工应用（如需）：sqlite3 db/kanban.db ".read migrations/kanban_ddl.sql"
--
-- 库表说明：
--   kanban_board     板块（可在界面增删；_uncategorized 为内部「未分类」板块，不显示为页签）
--   kanban_type      任务类型（挂在板块下，removed=1 表示用户删掉的默认类型墓碑）
--   kanban_task      具体任务（板块被删除后，任务转到 _uncategorized，仍保留）
--   kanban_chain     复杂任务的任务链（一条任务链挂在一条 kanban_task 下）
--   kanban_chain_branch  任务链的支线（待验证 / 验证中 / 已验证 / 已放弃）
--   kanban_chain_node    支线下的节点（一个节点可放一条或多条任务）
--   kanban_chain_task    节点下的任务（名称必填，其余可空）
--   kanban_revision  每次写入的状态快照（回滚 / 审计用，保留最近若干份）
--   kanban_meta      键值元信息（版本号、上次所在板块、是否初始化）

CREATE TABLE IF NOT EXISTS kanban_board (
  key        TEXT PRIMARY KEY,
  label      TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS kanban_type (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  board_key  TEXT    NOT NULL REFERENCES kanban_board(key) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  -- 1 = 用户主动删掉的默认类型，下次打开不再自动补回来
  removed    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  UNIQUE (board_key, name)
);

CREATE TABLE IF NOT EXISTS kanban_task (
  id         TEXT PRIMARY KEY,
  -- 主体任务编号（1,2,3…，只增不减，不随删除回收）
  task_no    INTEGER NOT NULL DEFAULT 0,
  board_key  TEXT    NOT NULL REFERENCES kanban_board(key) ON DELETE CASCADE,
  title      TEXT    NOT NULL,
  descr      TEXT    NOT NULL DEFAULT '',
  type_id    INTEGER REFERENCES kanban_type(id) ON DELETE SET NULL,
  assignee   TEXT    NOT NULL DEFAULT '',
  priority   TEXT    NOT NULL DEFAULT '' CHECK (priority IN ('', '高', '中', '低')),
  due        TEXT    NOT NULL DEFAULT '',
  status     TEXT    NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done')),
  -- 指派到的主机（managed_host.id）；空串表示未派单
  host       TEXT    NOT NULL DEFAULT '',
  sort_order REAL    NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  -- 首次进入「已完成」的时间；退回未完成时清空
  done_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_kanban_task_board ON kanban_task (board_key, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_kanban_task_type  ON kanban_task (type_id);
CREATE INDEX IF NOT EXISTS idx_kanban_task_due   ON kanban_task (due);
CREATE INDEX IF NOT EXISTS idx_kanban_task_done  ON kanban_task (done_at);
CREATE INDEX IF NOT EXISTS idx_kanban_task_host  ON kanban_task (host);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kanban_task_no ON kanban_task (task_no) WHERE task_no > 0;

CREATE TABLE IF NOT EXISTS kanban_chain (
  task_id    TEXT PRIMARY KEY REFERENCES kanban_task(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS kanban_chain_branch (
  id         TEXT PRIMARY KEY,
  task_id    TEXT    NOT NULL REFERENCES kanban_chain(task_id) ON DELETE CASCADE,
  title      TEXT    NOT NULL DEFAULT '',
  -- todo=待验证 doing=验证中 done=已验证 drop=已放弃
  status     TEXT    NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done', 'drop')),
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_kanban_chain_branch ON kanban_chain_branch (task_id, sort_order);

CREATE TABLE IF NOT EXISTS kanban_chain_node (
  id         TEXT PRIMARY KEY,
  branch_id  TEXT    NOT NULL REFERENCES kanban_chain_branch(id) ON DELETE CASCADE,
  title      TEXT    NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_kanban_chain_node ON kanban_chain_node (branch_id, sort_order);

CREATE TABLE IF NOT EXISTS kanban_chain_task (
  id         TEXT PRIMARY KEY,
  node_id    TEXT    NOT NULL REFERENCES kanban_chain_node(id) ON DELETE CASCADE,
  title      TEXT    NOT NULL,
  due        TEXT    NOT NULL DEFAULT '',
  content    TEXT    NOT NULL DEFAULT '',
  owner      TEXT    NOT NULL DEFAULT '',
  expected   TEXT    NOT NULL DEFAULT '',
  status     TEXT    NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done')),
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_kanban_chain_task ON kanban_chain_task (node_id, sort_order);

CREATE TABLE IF NOT EXISTS kanban_revision (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  version    INTEGER NOT NULL,
  snapshot   TEXT    NOT NULL,
  created_at TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS kanban_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
