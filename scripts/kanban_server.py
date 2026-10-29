#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""工作看板 —— 本地服务

把 workspace/看板.html 从「浏览器 localStorage」升级为「本地 SQLite 落库」：

  - 本机起一个 HTTP 服务（只用 Python 标准库，不新增依赖），托管看板页面
  - 前端所有读写走 /api/state，落到 db/kanban.db
  - 只监听 127.0.0.1，不对外网暴露
  - 每次写入前自动留快照（kanban_revision + db/backups/ 每日一份）

启动：
    start-kanban.bat
    或  venv\\Scripts\\python.exe scripts\\kanban_server.py [--port 8765] [--db db/kanban.db] [--no-browser]

API：
    GET  /api/state    -> {version, state}   state 为 null 表示库还没初始化
    PUT  /api/state    <- {version, state}   version 传 null 表示强制覆盖（导入用）
                          版本不一致返回 409 + 服务端最新 state
    GET  /api/export   -> 下载完整 JSON 备份
    GET  /api/health   -> {ok, db, version}
"""

from __future__ import annotations

import argparse
import configparser
import json
import re
import sqlite3
import sys
import threading
import traceback
import webbrowser
from contextlib import contextmanager
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit, parse_qs
from uuid import uuid4
from kanban_auth import AuthMixin, setup_auth
from kanban_hosts import HostMixin, HOST_GET
from kanban_extensions import ExtensionMixin, GET_ROUTES
from kanban_capture import CaptureMixin, SESSION_GET
from kanban_numbering import migrate as migrate_numbering, allocate, metadata as numbering_metadata

BASE_DIR = Path(__file__).resolve().parent.parent
HTML_FILE = BASE_DIR / "workspace" / "看板.html"
DDL_FILE = BASE_DIR / "migrations" / "kanban_ddl.sql"
DEFAULT_DB = BASE_DIR / "db" / "kanban.db"
DEFAULT_PORT = 8765

SCHEMA_VERSION = 6
DEFAULT_BOARDS = (("product", "产品管理"), ("provider", "服务商管理"), ("agent", "代理商管理"))
UNCATEGORIZED_KEY = "_uncategorized"
UI_BOARD_ALL = "all"
STATUS_KEYS = ("todo", "doing", "done")
BRANCH_STATUS_KEYS = ("todo", "doing", "done", "drop")
PRIORITIES = ("", "高", "中", "低")
DUE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CHAIN_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")
MAX_REVISIONS = 50
BACKUP_KEEP = 30


# ══════════════════════════════════════════════
# 数据库
# ══════════════════════════════════════════════

def connect(db_path: Path) -> sqlite3.Connection:
    """打开连接。check_same_thread=False + 外部加锁（看板写入量极小，单连接足够）。"""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=15, check_same_thread=False, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA synchronous = NORMAL")
    return conn


@contextmanager
def tx(conn: sqlite3.Connection):
    nested = conn.in_transaction
    conn.execute('SAVEPOINT state_write' if nested else 'BEGIN IMMEDIATE')
    try:
        yield conn
    except Exception:
        if nested:
            conn.execute('ROLLBACK TO state_write')
            conn.execute('RELEASE state_write')
        else:
            conn.execute('ROLLBACK')
        raise
    else:
        conn.execute('RELEASE state_write' if nested else 'COMMIT')


def ensure_hidden_board(conn: sqlite3.Connection) -> None:
    """「未分类」板块是内部落点，不在界面页签里显示。"""
    conn.execute(
        "INSERT OR IGNORE INTO kanban_board (key, label, sort_order) VALUES (?, ?, ?)",
        (UNCATEGORIZED_KEY, "未分类", 999999),
    )


def ensure_labels(conn):
    columns={r[1] for r in conn.execute('PRAGMA table_info(kanban_task)')}
    if 'labels_json' in columns:return
    with tx(conn):
        conn.execute("ALTER TABLE kanban_task ADD COLUMN labels_json TEXT NOT NULL DEFAULT '[]'")
        for row in conn.execute('SELECT t.id,ty.name FROM kanban_task t JOIN kanban_type ty ON ty.id=t.type_id').fetchall():
            conn.execute('UPDATE kanban_task SET labels_json=? WHERE id=?',(json.dumps([row[1]],ensure_ascii=False),row[0]))


def ensure_task_host(conn):
    """Add the dispatch target column on databases created before it existed."""
    columns = {row[1] for row in conn.execute('PRAGMA table_info(kanban_task)')}
    if 'host' in columns:
        conn.execute('CREATE INDEX IF NOT EXISTS idx_kanban_task_host ON kanban_task (host)')
        return
    with tx(conn):
        conn.execute("ALTER TABLE kanban_task ADD COLUMN host TEXT NOT NULL DEFAULT ''")
        conn.execute('CREATE INDEX IF NOT EXISTS idx_kanban_task_host ON kanban_task (host)')


def ensure_project_links(conn):
    columns={r[1] for r in conn.execute('PRAGMA table_info(kanban_board)')}
    for name in ('local_path','github_url'):
        if name not in columns:conn.execute("ALTER TABLE kanban_board ADD COLUMN "+name+" TEXT NOT NULL DEFAULT ''")


def init_db(conn: sqlite3.Connection, db_path: Path, seed_defaults=True) -> None:
    ver = conn.execute("PRAGMA user_version").fetchone()[0]
    if ver >= SCHEMA_VERSION:
        ensure_labels(conn)
        ensure_project_links(conn)
        ensure_task_host(conn)
        return
    if not DDL_FILE.exists():
        sys.exit(f"[ERROR] 缺少建表脚本：{DDL_FILE}")

    # v3 -> v4：已有库要补 task_no 列（CREATE TABLE IF NOT EXISTS 不会改已存在的表）。
    has_task_table = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kanban_task'"
    ).fetchone()
    if has_task_table:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(kanban_task)")}
        if "task_no" not in columns:
            conn.execute(
                "ALTER TABLE kanban_task ADD COLUMN task_no INTEGER NOT NULL DEFAULT 0"
            )

    conn.executescript(DDL_FILE.read_text(encoding="utf-8"))

    # v5：板块改为可增删。首次初始化才灌三个默认板块；之后用户删光也不再补回。
    if _meta_get(conn, "boards_seeded", "0") != "1":
        visible = conn.execute(
            "SELECT COUNT(*) FROM kanban_board WHERE key <> ?",
            (UNCATEGORIZED_KEY,),
        ).fetchone()[0]
        if visible == 0 and seed_defaults:
            for order, (key, label) in enumerate(DEFAULT_BOARDS):
                conn.execute(
                    "INSERT OR IGNORE INTO kanban_board (key, label, sort_order) "
                    "VALUES (?, ?, ?)",
                    (key, label, order),
                )
        _meta_set(conn, "boards_seeded", "1")
    ensure_hidden_board(conn)

    # 给没有编号的旧任务按看板顺序补 1..N；编号只增不减。
    todo = conn.execute(
        "SELECT id FROM kanban_task WHERE task_no IS NULL OR task_no <= 0 "
        "ORDER BY sort_order, created_at, id"
    ).fetchall()
    seq = int(conn.execute(
        "SELECT COALESCE(MAX(task_no), 0) FROM kanban_task"
    ).fetchone()[0] or 0)
    if todo:
        with tx(conn):
            for row in todo:
                seq += 1
                conn.execute("UPDATE kanban_task SET task_no = ? WHERE id = ?",
                             (seq, row["id"]))
            _meta_set(conn, "task_seq", seq)
    else:
        current = int(_meta_get(conn, "task_seq", "0") or 0)
        if seq > current:
            _meta_set(conn, "task_seq", seq)

    ensure_labels(conn)
    ensure_project_links(conn)
    ensure_task_host(conn)
    migrate_numbering(conn)
    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    print(f"[init] 数据库结构已初始化 v{SCHEMA_VERSION} -> {db_path}")


def daily_backup(db_path: Path) -> None:
    """每天首次启动留一份完整备份（用 sqlite backup API，WAL 下也安全）。"""
    backup_dir = db_path.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    dest = backup_dir / f"kanban-{datetime.now():%Y%m%d}.db"
    if dest.exists():
        return
    try:
        src = sqlite3.connect(str(db_path))
        dst = sqlite3.connect(str(dest))
        with dst:
            src.backup(dst)
        dst.close()
        src.close()
        print(f"[backup] 已备份 -> {dest}")
    except Exception as e:  # 备份失败不该挡住启动
        print(f"[backup] 跳过：{e}")
        return
    for old in sorted(backup_dir.glob("kanban-*.db"))[:-BACKUP_KEEP]:
        try:
            old.unlink()
        except OSError:
            pass


def _meta_get(conn, key, default=None):
    row = conn.execute("SELECT value FROM kanban_meta WHERE key = ?", (key,)).fetchone()
    return row[0] if row else default


def _meta_set(conn, key, value) -> None:
    conn.execute(
        "INSERT INTO kanban_meta (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value)),
    )


def _unique(items) -> list[str]:
    out, seen = [], set()
    for item in items or []:
        s = str(item if item is not None else "").strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


# A dispatch target is a managed_host id (uuid hex) or an empty string. Anything
# else would silently address a machine that cannot exist.
HOST_REF_RE = re.compile(r"^[A-Za-z0-9_-]{0,80}$")


def _host_ref(value) -> str:
    """Validate the task's dispatch target; only a trimmed string can name a host."""
    if not isinstance(value, str):
        return ""
    text = value.strip()
    return text if HOST_REF_RE.match(text) else ""


def normalize_task(raw):
    """把前端传来的一条任务规整成可入库的 dict；标题为空则丢弃。"""
    if not isinstance(raw, dict):
        return None
    title = str(raw.get("title") or "").strip()
    if not title:
        return None
    due = str(raw.get("due") or "")
    board = str(raw.get("board") or "").strip()
    if board == UNCATEGORIZED_KEY or (board and not CHAIN_ID_RE.match(board)):
        board = ""
    try:
        no = int(raw.get("no"))
    except (TypeError, ValueError):
        no = 0
    if no < 0:
        no = 0
    return {
        "id": str(raw.get("id") or "").strip(),
        "no": no,
        "board": board,
        "title": title,
        "descr": str(raw.get("desc") or ""),
        "type": str(raw.get("type") or "").strip(),
        "labels": _unique(raw["labels"] if isinstance(raw.get("labels"),list) else [raw.get("type", "")]),
        "assignee": str(raw.get("assignee") or "").strip(),
        "priority": raw.get("priority") if raw.get("priority") in PRIORITIES else "",
        "due": due if DUE_RE.match(due) else "",
        "status": raw.get("status") if raw.get("status") in STATUS_KEYS else "todo",
        "host": _host_ref(raw.get("host")),
    }


def _chain_id(raw, prefix: str, used: set[str]) -> str:
    s = str(raw or "").strip()
    if not CHAIN_ID_RE.match(s) or s in used:
        s = f"{prefix}-{uuid4().hex[:12]}"
    used.add(s)
    return s


def normalize_chain_task(raw):
    if not isinstance(raw, dict):
        return None
    title = str(raw.get("title") or "").strip()
    if not title:
        return None
    due = str(raw.get("due") or "")
    return {
        "title": title,
        "due": due if DUE_RE.match(due) else "",
        "content": str(raw.get("content") or ""),
        "owner": str(raw.get("owner") or "").strip(),
        "expected": str(raw.get("expected") or ""),
        "status": raw.get("status") if raw.get("status") in STATUS_KEYS else "todo",
    }


def normalize_chain(raw):
    """把前端传来的一条任务链规整成可入库结构；无效任务链返回 None。"""
    if not isinstance(raw, dict):
        return None
    task_id = str(raw.get("taskId") or "").strip()
    if not task_id or not CHAIN_ID_RE.match(task_id):
        return None

    used_branch, used_node, used_task = set(), set(), set()
    branches = []
    for raw_branch in raw.get("branches") or []:
        if not isinstance(raw_branch, dict):
            continue
        branch = {
            "id": _chain_id(raw_branch.get("id"), "b", used_branch),
            "title": str(raw_branch.get("title") or "").strip(),
            "status": raw_branch.get("status") if raw_branch.get("status") in BRANCH_STATUS_KEYS else "todo",
            "nodes": [],
        }
        for raw_node in raw_branch.get("nodes") or []:
            if not isinstance(raw_node, dict):
                continue
            node = {
                "id": _chain_id(raw_node.get("id"), "n", used_node),
                "title": str(raw_node.get("title") or "").strip(),
                "tasks": [],
            }
            for raw_task in raw_node.get("tasks") or []:
                t = normalize_chain_task(raw_task)
                if not t:
                    continue
                t["id"] = _chain_id(raw_task.get("id"), "ct", used_task)
                node["tasks"].append(t)
            branch["nodes"].append(node)
        branches.append(branch)
    return {"taskId": task_id, "branches": branches}


def read_state(conn: sqlite3.Connection):
    """读库 -> (version, state)。库尚未初始化时 state 为 None。"""
    meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM kanban_meta")}
    version = int(meta.get("version", "0") or 0)
    if meta.get("initialized") != "1":
        return version, None

    board_rows = conn.execute(
        "SELECT key, label, local_path, github_url FROM kanban_board WHERE key <> ? "
        "ORDER BY sort_order, key",
        (UNCATEGORIZED_KEY,),
    ).fetchall()
    boards = [r["key"] for r in board_rows]
    project_nos, next_project_no, next_task_nos = numbering_metadata(conn)
    board_list = [{"key": r["key"], "label": r["label"], "no": project_nos[r["key"]], "localPath":r["local_path"], "githubUrl":r["github_url"]} for r in board_rows]
    types = {b: [] for b in boards}
    deleted = {b: [] for b in boards}
    for r in conn.execute(
            "SELECT board_key, name, removed FROM kanban_type "
            "ORDER BY board_key, sort_order, name"):
        target = deleted if r["removed"] else types
        target.setdefault(r["board_key"], []).append(r["name"])

    tasks = []
    rows = conn.execute("""
        SELECT t.id, t.labels_json, t.created_at, t.done_at, t.task_no, t.board_key, t.title, t.descr, ty.name AS type_name,
               t.assignee, t.priority, t.due, t.status, t.host, t.updated_at
          FROM kanban_task t
          LEFT JOIN kanban_type ty ON ty.id = t.type_id
         ORDER BY t.sort_order, t.created_at, t.id
    """)
    for r in rows:
        tasks.append({
            "id": r["id"],
            "no": r["task_no"],
            "board": "" if r["board_key"] == UNCATEGORIZED_KEY else r["board_key"],
            "title": r["title"],
            "desc": r["descr"],
            "type": r["type_name"] or "",
            "labels": json.loads(r["labels_json"]),
            "assignee": r["assignee"],
            "priority": r["priority"],
            "due": r["due"],
            "status": r["status"],
            "host": r["host"],
            "updated": r["updated_at"],
            "createdAt": r["created_at"],
            "doneAt": r["done_at"] or "",
        })

    chains = []
    chain_map: dict[str, dict] = {}
    for r in conn.execute("SELECT task_id FROM kanban_chain ORDER BY task_id"):
        c = {"taskId": r["task_id"], "branches": []}
        chains.append(c)
        chain_map[r["task_id"]] = c

    branch_map: dict[str, dict] = {}
    for r in conn.execute(
            "SELECT id, task_id, title, status FROM kanban_chain_branch "
            "ORDER BY task_id, sort_order, id"):
        chain = chain_map.get(r["task_id"])
        if chain is None:
            continue
        b = {"id": r["id"], "title": r["title"], "status": r["status"], "nodes": []}
        chain["branches"].append(b)
        branch_map[r["id"]] = b

    node_map: dict[str, dict] = {}
    for r in conn.execute(
            "SELECT id, branch_id, title FROM kanban_chain_node "
            "ORDER BY branch_id, sort_order, id"):
        branch = branch_map.get(r["branch_id"])
        if branch is None:
            continue
        n = {"id": r["id"], "title": r["title"], "tasks": []}
        branch["nodes"].append(n)
        node_map[r["id"]] = n

    for r in conn.execute(
            "SELECT id, node_id, title, due, content, owner, expected, status "
            "FROM kanban_chain_task ORDER BY node_id, sort_order, id"):
        node = node_map.get(r["node_id"])
        if node is None:
            continue
        node["tasks"].append({
            "id": r["id"],
            "title": r["title"],
            "due": r["due"],
            "content": r["content"],
            "owner": r["owner"],
            "expected": r["expected"],
            "status": r["status"],
        })

    board = meta.get("ui_board")
    if board != UI_BOARD_ALL and board not in boards:
        board = boards[0] if boards else UI_BOARD_ALL
    seq = int(meta.get("task_seq", "0") or 0)
    next_no = max(seq, max((t["no"] for t in tasks), default=0)) + 1
    return version, {
        "tasks": tasks,
        "boards": board_list,
        "types": types,
        "deletedTypes": deleted,
        "chains": chains,
        "nextNo": next_no,
        "nextProjectNo": next_project_no,
        "nextTaskNos": next_task_nos,
        "ui": {"board": board},
    }


def _upsert_type(conn, board: str, name: str, order: int, removed: int, now: str) -> int:
    cur = conn.execute("""
        INSERT INTO kanban_type (board_key, name, sort_order, removed, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(board_key, name) DO UPDATE SET
            sort_order = excluded.sort_order,
            removed    = excluded.removed
        RETURNING id
    """, (board, name, order, removed, now))
    return cur.fetchone()[0]


def write_state(conn: sqlite3.Connection, state: dict) -> int:
    """把前端传来的整份 state 对账进库（按 id upsert + 删除本次未出现的），返回新版本号。

    前端每次改动都提交整份状态，后端做增量对账 —— 表结构保持规范，
    直接 SQL 就能查（比如「本月完成了多少任务」）。
    """
    boards = [r["key"] for r in conn.execute(
        "SELECT key FROM kanban_board WHERE key <> ? ORDER BY sort_order, key",
        (UNCATEGORIZED_KEY,))]

    in_types = state.get("types") or {}
    in_deleted = state.get("deletedTypes") or {}

    # 板块对账：新客户端会带 boards；旧客户端 / 旧导出没带就保留现有板块。
    raw_boards = state.get("boards")
    reconcile_boards = isinstance(raw_boards, list)
    incoming_boards: list[tuple[str, str]] = []
    project_links = {}
    if reconcile_boards:
        seen_boards: set[str] = set()
        for raw_board in raw_boards:
            if not isinstance(raw_board, dict):
                continue
            key = str(raw_board.get("key") or "").strip()
            label = str(raw_board.get("label") or "").strip() or key
            if (not key or key == UNCATEGORIZED_KEY
                    or not CHAIN_ID_RE.match(key) or key in seen_boards):
                continue
            seen_boards.add(key)
            incoming_boards.append((key, label[:80]))
            project_links[key]={}
            for field,column,limit in (('localPath','local_path',4096),('githubUrl','github_url',2048)):
                if field in raw_board:
                    value=raw_board[field]
                    if not isinstance(value,str) or len(value)>limit or any(ord(c)<32 for c in value):raise ValueError('项目路径或地址格式不正确')
                    project_links[key][column]=value.strip()

    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    # 先规整任务（去重、丢空标题），下面判断「类型是否还被引用」要用到
    tasks: list[dict] = []
    seen: set[str] = set()
    for raw in state.get("tasks") or []:
        t = normalize_task(raw)
        if t and 'labels' not in raw:
            old=conn.execute('SELECT labels_json FROM kanban_task WHERE id=?',(t['id'],)).fetchone()
            if old:
                previous=json.loads(old[0])
                if len(previous)>1:t['labels']=_unique(([t['type']] if t['type'] else [])+previous[1:])
        if not t or not t["id"] or t["id"] in seen:
            continue
        seen.add(t["id"])
        tasks.append(t)

    with tx(conn):
        ensure_hidden_board(conn)

        # 0) 板块对账。被删板块下的任务转到「未分类」，任务和任务链保留，类型清空。
        if reconcile_boards:
            existing_boards = boards[:]
            incoming_keys = {k for k, _ in incoming_boards}
            for key in existing_boards:
                if key in incoming_keys:
                    continue
                conn.execute(
                    "UPDATE kanban_task SET board_key = ?, type_id = NULL "
                    "WHERE board_key = ?",
                    (UNCATEGORIZED_KEY, key),
                )
                conn.execute("DELETE FROM kanban_board WHERE key = ?", (key,))
            for order, (key, label) in enumerate(incoming_boards):
                conn.execute(
                    "INSERT INTO kanban_board (key, label, sort_order) "
                    "VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET "
                    "label = excluded.label, sort_order = excluded.sort_order",
                    (key, label, order),
                )
                # Omitted fields from old clients must never clear maintained addresses.
                for column,value in project_links[key].items():
                    conn.execute('UPDATE kanban_board SET '+column+'=? WHERE key=?',(value,key))
            boards = [k for k, _ in incoming_boards]

        # 任务上的板块如果已经不存在，就落到「未分类」（board 为空），类型清空。
        board_set = set(boards)
        for t in tasks:
            if t["board"] == UNCATEGORIZED_KEY:
                t["board"] = ""
            if t["board"] and t["board"] not in board_set:
                t["board"] = ""
            if not t["board"]:
                t["type"] = ""
                t["labels"] = []

        # 已被用户删除的默认类型，即使还有任务引用，也以「删除」为准：
        # 先把这些任务上的标签清掉，避免下面的「被引用类型自动复活」逻辑把它加回来。
        for board in boards:
            gone_names = set(_unique(in_deleted.get(board)))
            if not gone_names:
                continue
            for t in tasks:
                if t['board']==board:t['labels']=[label for label in t['labels'] if label not in gone_names]
        for t in tasks:t['type']=t['labels'][0] if t['labels'] else ''


        if seen:
            marks = ','.join('?' for _ in seen)
            conn.execute(f'DELETE FROM kanban_task WHERE id NOT IN ({marks})', tuple(seen))
        else:
            conn.execute('DELETE FROM kanban_task')
        # Persistent ledgers retain numbers even after deletion or undo/import.
        for key in boards:
            allocate(conn, 'project', key)
        for t in tasks:
            t['no'] = allocate(conn, 'task', t['id'], t['board'] or UNCATEGORIZED_KEY)

        # 2) 类型先落地，任务才能引用到。
        #    被任务引用着的类型不算「已删除」—— 和界面上的规则保持一致
        #    （类型下还有任务就不让删），否则任务会丢类型、数据库也会自相矛盾。
        type_id: dict[tuple[str, str], int] = {}
        keep_ids: set[int] = set()
        for board in boards:
            live = _unique(in_types.get(board))
            referenced = {label for t in tasks if t["board"] == board for label in t["labels"]}
            live.extend(sorted(referenced - set(live)))
            live_set = set(live)
            gone = [n for n in _unique(in_deleted.get(board)) if n not in live_set]
            for order, name in enumerate(live):
                tid = _upsert_type(conn, board, name, order, 0, now)
                type_id[(board, name)] = tid
                keep_ids.add(tid)
            for order, name in enumerate(gone):
                keep_ids.add(_upsert_type(conn, board, name, order, 1, now))

        # 3) 任务按 id 对账
        for order, t in enumerate(tasks):
            tid = None
            if t["type"] and t["board"]:
                tid = type_id.get((t["board"], t["type"]))
                if tid is None:  # 前端直接输入的新类型
                    tid = _upsert_type(conn, t["board"], t["type"], 9999, 0, now)
                    type_id[(t["board"], t["type"])] = tid
                    keep_ids.add(tid)

            board_key = t["board"] or UNCATEGORIZED_KEY
            conn.execute("""
                INSERT INTO kanban_task
                    (id, task_no, board_key, title, descr, type_id, assignee, priority,
                     due, status, host, sort_order, created_at, updated_at, done_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    task_no    = excluded.task_no,
                    board_key  = excluded.board_key,
                    title      = excluded.title,
                    descr      = excluded.descr,
                    type_id    = excluded.type_id,
                    assignee   = excluded.assignee,
                    priority   = excluded.priority,
                    due        = excluded.due,
                    status     = excluded.status,
                    host       = excluded.host,
                    sort_order = excluded.sort_order,
                    updated_at = excluded.updated_at,
                    done_at    = CASE WHEN excluded.status = 'done'
                                      THEN COALESCE(kanban_task.done_at, excluded.done_at)
                                      ELSE NULL END
            """, (
                t["id"], t["no"], board_key, t["title"], t["descr"], tid, t["assignee"],
                t["priority"], t["due"], t["status"], t["host"], order, now, now,
                now if t["status"] == "done" else None,
            ))

            conn.execute('UPDATE kanban_task SET labels_json=? WHERE id=?',(json.dumps(t['labels'],ensure_ascii=False),t['id']))

        # 3.5) 任务链：整链重建（数据量小，比逐级 diff 简单可靠）。
        #      没带 chains 字段的旧客户端 / 旧导出文件不碰任务链，避免误删。
        raw_chains = state.get("chains")
        if isinstance(raw_chains, list):
            chain_task_ids: set[str] = set()
            for raw_chain in raw_chains:
                chain = normalize_chain(raw_chain)
                if not chain or chain["taskId"] not in seen:
                    continue
                chain_task_ids.add(chain["taskId"])
                conn.execute(
                    "INSERT INTO kanban_chain (task_id, created_at, updated_at) "
                    "VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET "
                    "updated_at = excluded.updated_at",
                    (chain["taskId"], now, now),
                )
                conn.execute("DELETE FROM kanban_chain_branch WHERE task_id = ?",
                             (chain["taskId"],))
                for branch_order, branch in enumerate(chain["branches"]):
                    conn.execute(
                        "INSERT INTO kanban_chain_branch "
                        "(id, task_id, title, status, sort_order) VALUES (?, ?, ?, ?, ?)",
                        (branch["id"], chain["taskId"], branch["title"],
                         branch["status"], branch_order),
                    )
                    for node_order, node in enumerate(branch["nodes"]):
                        conn.execute(
                            "INSERT INTO kanban_chain_node "
                            "(id, branch_id, title, sort_order) VALUES (?, ?, ?, ?)",
                            (node["id"], branch["id"], node["title"], node_order),
                        )
                        for task_order, ct in enumerate(node["tasks"]):
                            conn.execute(
                                "INSERT INTO kanban_chain_task "
                                "(id, node_id, title, due, content, owner, expected, "
                                " status, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                (ct["id"], node["id"], ct["title"], ct["due"],
                                 ct["content"], ct["owner"], ct["expected"],
                                 ct["status"], task_order),
                            )
            if chain_task_ids:
                marks = ",".join("?" * len(chain_task_ids))
                conn.execute(f"DELETE FROM kanban_chain WHERE task_id NOT IN ({marks})",
                             tuple(chain_task_ids))
            else:
                conn.execute("DELETE FROM kanban_chain")

        # 4) 清掉两边都不认、也没任务引用的类型残留
        if keep_ids:
            marks = ",".join("?" * len(keep_ids))
            conn.execute(
                f"DELETE FROM kanban_type WHERE id NOT IN ({marks}) "
                "AND NOT EXISTS (SELECT 1 FROM kanban_task t WHERE t.type_id = kanban_type.id)",
                tuple(keep_ids),
            )
        else:
            conn.execute(
                "DELETE FROM kanban_type "
                "WHERE NOT EXISTS (SELECT 1 FROM kanban_task t WHERE t.type_id = kanban_type.id)"
            )

        # 5) 版本号 / 元信息 / 快照
        ui_board = (state.get("ui") or {}).get("board")
        if ui_board != UI_BOARD_ALL and ui_board not in boards:
            ui_board = boards[0] if boards else UI_BOARD_ALL
        version = int(_meta_get(conn, "version", "0") or 0) + 1
        _meta_set(conn, "version", version)
        _meta_set(conn, "initialized", "1")
        _meta_set(conn, "ui_board", ui_board)
        _meta_set(conn, "updated_at", now)
        conn.execute(
            "INSERT INTO kanban_revision (version, snapshot) VALUES (?, ?)",
            (version, json.dumps(state, ensure_ascii=False)),
        )
        conn.execute(
            "DELETE FROM kanban_revision WHERE id NOT IN "
            "(SELECT id FROM kanban_revision ORDER BY id DESC LIMIT ?)",
            (MAX_REVISIONS,),
        )

    return version


# ══════════════════════════════════════════════
# HTTP 服务
# ══════════════════════════════════════════════

class KanbanHandler(HostMixin, CaptureMixin, ExtensionMixin, AuthMixin, BaseHTTPRequestHandler):
    server_version = "KanbanLocal/1.0"
    protocol_version = "HTTP/1.1"

    # —— 响应工具 ——

    def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code: int, obj, extra: dict | None = None) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send(code, body, "application/json; charset=utf-8", extra)

    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {fmt % args}")

    # —— 路由 ——

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/capture':
            return self._send(302,b'','text/plain',{'Location':'capture/'})
        if path.startswith('/capture/'):
            name=path[len('/capture/'):] or 'index.html'
            types={'index.html':'text/html; charset=utf-8','app.js':'text/javascript; charset=utf-8','sw.js':'text/javascript; charset=utf-8','app.css':'text/css; charset=utf-8','manifest.webmanifest':'application/manifest+json','icon.svg':'image/svg+xml','icon-180.png':'image/png','icon-192.png':'image/png','icon-512.png':'image/png'}
            if name not in types:return self._json(404,{'error':'页面不存在'})
            return self._send(200,(BASE_DIR/'workspace'/'capture'/name).read_bytes(),types[name])
        if path == "/downloads/kanban_host_agent.py":
            return self._send(200, (BASE_DIR / "scripts" / "kanban_host_agent.py").read_bytes(), "text/plain; charset=utf-8")
        if path == "/login":
            return self._send(200, (BASE_DIR / "workspace" / "login.html").read_bytes(), "text/html; charset=utf-8")
        if path in ('/assets/ai.js', '/assets/ai.css', '/assets/ui.js', '/assets/ui.css', '/assets/readme.js', '/assets/inbox.js', '/assets/hosts.js', '/assets/hosts.css', '/assets/calendar.js', '/assets/calendar-model.js', '/assets/calendar.css', '/assets/search.js', '/assets/search.css'):
            file = BASE_DIR / 'workspace' / 'assets' / path.rsplit('/', 1)[1]
            return self._send(200, file.read_bytes(), 'text/javascript; charset=utf-8' if path.endswith('.js') else 'text/css; charset=utf-8')
        if path == '/api/capture/identity':
            if self._capture_auth():return self._json(200,{'username':self.current_user['username'],'scope':'inbox:write'})
            return
        if not self._require_auth():
            return
        if path == '/api/search':
            from kanban_search import search_workspace, KINDS
            query = parse_qs(urlsplit(self.path).query)
            q = query.get('q', [''])[0].strip()
            kind = query.get('kind', ['all'])[0]
            try:
                offset = int(query.get('offset', ['0'])[0])
                if not 1 <= len(q) <= 200 or kind not in ('all',)+KINDS or not 0 <= offset <= 100000:
                    raise ValueError()
            except ValueError:
                return self._json(400, {'error': '请填写1–200字的关键词，或检查筛选与页码'})
            with self.server.db_lock:
                conn = self._workspace_conn()
                version, state = read_state(conn)
                result = search_workspace(conn, state, q, kind, offset)
            return self._json(200, {**result, 'version': version})
        if path == HOST_GET:
            return self._hosts_get()
        if path in SESSION_GET:
            return self._capture_get(path)
        if path in GET_ROUTES:
            return self._extension_get(path)
        if path == "/api/me":
            return self._json(200, {"username": self.current_user['username'], "isAdmin": bool(self.current_user['is_admin'])})
        if path == "/api/accounts":
            return self._accounts_get()
        if path in ("/", "/index.html", "/%E7%9C%8B%E6%9D%BF.html"):
            return self._serve_html()
        if path == "/api/state":
            with self.server.db_lock:
                version, state = read_state(self._workspace_conn())
            return self._json(200, {"version": version, "state": state})
        if path == "/api/health":
            with self.server.db_lock:
                version, state = read_state(self._workspace_conn())
            return self._json(200, {
                "ok": True,
                "version": version,
                "initialized": state is not None,
            })
        if path == "/api/export":
            with self.server.db_lock:
                _, state = read_state(self._workspace_conn())
            body = json.dumps(state, ensure_ascii=False, indent=2).encode("utf-8")
            name = f"看板备份-{datetime.now():%Y%m%d}.json"
            return self._send(200, body, "application/json; charset=utf-8", {
                "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}",
            })
        if path == "/favicon.ico":
            return self._send(204, b"", "image/x-icon")
        self._json(404, {"error": "not found", "path": path})

    do_HEAD = do_GET

    def do_PUT(self):
        path = urlsplit(self.path).path
        if path != "/api/state":
            return self._json(404, {"error": "not found", "path": path})

        if not self._require_auth():
            self.close_connection = True
            return
        if self.headers.get('X-Kanban-User') != self.current_user['username']:
            self.close_connection = True
            return self._json(401, {'error': '登录账号已改变，请刷新页面'})
        payload = self._read_json()
        if payload is None:
            return

        state = payload.get("state")
        if not isinstance(state, dict) or not isinstance(state.get("tasks"), list):
            return self._json(400, {"error": "state.tasks 必须是数组"})

        base = payload.get("version")
        try:
            with self.server.db_lock:
                if base is not None:
                    current, latest = read_state(self._workspace_conn())
                    if int(base) != current:
                        # 别的窗口先写过 —— 把服务端最新状态回给前端去同步
                        return self._json(409, {
                            "error": "版本冲突", "version": current, "state": latest,
                        })
                version = write_state(self._workspace_conn(), state)
        except (ValueError, TypeError, KeyError, sqlite3.IntegrityError):
            return self._json(400, {"error": "数据格式不正确，请检查导入文件"})
        except Exception as e:
            traceback.print_exc()
            return self._json(500, {"error": "保存失败，请稍后重试"})

        with self.server.db_lock:
            _, canonical = read_state(self._workspace_conn())
        return self._json(200, {"version": version, "numbering": {
            "boards": {b['key']: b['no'] for b in canonical['boards']},
            "tasks": {t['id']: t['no'] for t in canonical['tasks']},
            "times": {t['id']: {"createdAt":t["createdAt"],"doneAt":t["doneAt"]} for t in canonical["tasks"]},
            "nextProjectNo": canonical['nextProjectNo'], "nextTaskNos": canonical['nextTaskNos'],
        }})

    def _serve_html(self):
        if not HTML_FILE.exists():
            return self._send(500, f"找不到看板页面：{HTML_FILE}".encode("utf-8"),
                              "text/plain; charset=utf-8")
        self._send(200, HTML_FILE.read_bytes(), "text/html; charset=utf-8")


# ══════════════════════════════════════════════
# 启动
# ══════════════════════════════════════════════

def _config_defaults():
    """可选的 config.ini [kanban] 段，用来覆盖端口和数据库路径。"""
    cfg = BASE_DIR / "config.ini"
    if not cfg.exists():
        return None, None
    try:
        cp = configparser.ConfigParser()
        cp.read(cfg, encoding="utf-8")
        port = cp.getint("kanban", "port", fallback=None)
        db = cp.get("kanban", "db", fallback="").strip() or None
        return port, db
    except Exception:
        return None, None


def main() -> int:
    ap = argparse.ArgumentParser(description="工作看板本地服务")
    ap.add_argument("--host", default="127.0.0.1", help="监听地址（默认只本机 127.0.0.1）")
    ap.add_argument("--port", type=int, default=None, help=f"端口（默认 {DEFAULT_PORT}）")
    ap.add_argument("--db", default=None, help="数据库路径（默认 db/kanban.db）")
    ap.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    args = ap.parse_args()

    cfg_port, cfg_db = _config_defaults()
    port = args.port or cfg_port or DEFAULT_PORT
    if args.db:
        db_path = Path(args.db).expanduser()
    elif cfg_db:
        db_path = BASE_DIR / cfg_db
    else:
        db_path = DEFAULT_DB
    db_path = db_path.resolve()

    if not HTML_FILE.exists():
        sys.exit(f"[ERROR] 找不到看板页面：{HTML_FILE}")

    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = connect(db_path)
    init_db(conn, db_path)
    ensure_hidden_board(conn)
    setup_auth(conn)
    daily_backup(db_path)

    try:
        httpd = ThreadingHTTPServer((args.host, port), KanbanHandler)
    except OSError as e:
        sys.exit(f"[ERROR] 端口 {port} 起不来：{e}\n"
                 f"    换个端口：venv\\Scripts\\python.exe scripts\\kanban_server.py --port 8766")

    httpd.daemon_threads = True
    httpd.db_conn = conn
    httpd.db_path = db_path
    httpd.db_lock = threading.RLock()

    def backup_loop():
        while not backup_stop.wait(3600):
            with httpd.db_lock:
                daily_backup(db_path)
                for user_db in (db_path.parent / 'workspaces').glob('*/kanban.db'):
                    daily_backup(user_db)
    backup_stop = threading.Event()
    backup_thread = threading.Thread(target=backup_loop, daemon=True)
    backup_thread.start()
    from kanban_index import start as start_inbox_index
    start_inbox_index(httpd,backup_stop)
    version, state = read_state(conn)
    url = f"http://{args.host}:{port}/"
    print("=" * 46)
    print("  工作看板 —— 本地服务")
    print("=" * 46)
    print(f"  地址   ：{url}")
    print(f"  数据库 ：{db_path}")
    print(f"  版本   ：v{version}" + ("" if state else "（空库，首次打开会写入默认类型）"))
    print("  停止   ：Ctrl+C")
    print("=" * 46)

    if not args.no_browser:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        backup_stop.set()
        backup_thread.join(timeout=5)
        httpd.server_close()
        for workspace_conn in getattr(httpd, 'workspace_conns', {}).values():
            workspace_conn.close()
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
