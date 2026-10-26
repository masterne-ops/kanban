# DeepSeek Harness 插件：Kanban 服务器 API 接入

核对日期：2026-10-25。本文可以单独交给插件开发 Agent，不需要同时提供 CLI 文档。

## 1. 要做什么

在 DeepSeek Harness 内开发一个插件，通过 HTTPS 直接管理现有看板。**看板、数据库、文件和检索索引继续运行在现有服务器；插件不安装、不启动、不调用本地 Kanban CLI，也不直接访问 SQLite 或 Windows 索引服务。**

- 看板地址：`https://47.96.225.65/kanban/`
- API 根地址：`https://47.96.225.65/kanban/api/`
- 下文接口表的 `/api/...` 均相对于站点前缀 `/kanban`。例如 `/api/me` 的完整地址为 `https://47.96.225.65/kanban/api/me`。
- HTTP API 是服务现有接口；不是 OpenAI 接口，不需要 DeepSeek Key，也不返回 CLI 的统一 JSON 包装。
- 插件必须根据真实 Harness 的插件规范实现注册和工具定义，本文不假设其目录结构或 SDK。

建议插件提供：项目、任务、标签、支线、节点、子任务的查询和增改删；README；Inbox 投递、搜索、归档；项目知识库；导出。账号管理为管理员可用的可选能力。

## 2. 鉴权：完整管理使用登录会话

插件配置保存服务器地址及账号，通过 Harness 的凭据管理保存密码或服务器会话。账号示例可用 `admin`，密码由用户配置，**本文不包含真实密码或令牌**。

登录：

```http
POST https://47.96.225.65/kanban/api/login
Content-Type: application/json

{"username":"admin","password":"用户在凭据设置中填写的密码"}
```

成功 HTTP 200，响应 `{"ok":true}`，响应头 `Set-Cookie` 设置 `kanban_session`。使用 HTTP 客户端 Cookie Jar 保存和发送它，不能只读取 JSON 而丢弃响应头。会话目前有效30天；账号被停用、重置密码或主动退出后可能提前失效。

下一步请求 `GET /api/me`，得到：

```json
{"username":"admin","isAdmin":true}
```

以后所有请求携带会话 Cookie；所有写入请求额外携带 `X-Kanban-User: admin`，该值必须来自刚刚验证的 `/api/me`，不能由工具参数任意指定。实际数据工作区由服务器鉴权决定。

其他鉴权接口：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/me` | 当前账号和管理员标志 |
| POST | `/api/logout` | JSON `{}`；撤销当前会话 |
| GET | `/api/health` | 已鉴权的看板状态，返回 ok/version/initialized |

不要把密码或 Cookie 放入模型提示词、工具结果、URL 或日志。HTTPS 校验证书，不跟随携带凭据的跨站重定向。401 时让用户重新连接账号，不要不断重试密码。插件应在 Harness 后端发请求；浏览器前端如需调用，通过插件后端代理，现有服务不提供任意跨域 CORS。

### 仅投递令牌不是管理令牌

`kbi_...` 令牌只允许 Inbox 写入，不能查询或修改项目、任务或 Inbox。不要将它误用为完整管理的 Bearer Token。

如果插件只做投递，可以选择：

- `GET /api/capture/identity`，Header `Authorization: Bearer kbi_...`。
- `POST /api/capture`，同一 Bearer，正文见第5节文字投递。
- `POST /api/capture/file`，同一 Bearer，原始文件上传头见第5节。

这三条之外的管理接口使用登录会话。投递令牌有效90天、每分钟最多60次，仅用于兼容已有 Inbox Skill；不必为完整管理插件额外创建它。

## 3. 项目、任务、标签和拆解：整体状态接口

**当前没有 `POST /api/tasks`、`PATCH /api/projects/:id` 之类的逐实体路由。** 插件需要在自身工具层封装这些操作，底层复用两个接口：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/state` | 获取完整状态及版本 |
| PUT | `/api/state` | 完整状态比较并写入 |
| GET | `/api/export` | 下载看板 JSON 导出；其他附件另行导出 |

GET 的响应形状：

```json
{
  "version":42,
  "state":{
    "boards":[{"key":"p-demo","label":"项目A","no":0,"localPath":"","githubUrl":""}],
    "tasks":[{
      "id":"t-demo","no":0,"board":"p-demo","title":"任务名称","desc":"描述",
      "labels":["研发","重要"],"type":"研发","assignee":"张三","priority":"高",
      "due":"2026-11-01","status":"todo",
      "updated":"服务器时间","createdAt":"服务器时间","doneAt":""
    }],
    "types":{"p-demo":["研发","重要"]},
    "deletedTypes":{"p-demo":[]},
    "chains":[{
      "taskId":"t-demo",
      "branches":[{
        "id":"b-demo","title":"验证方向","status":"todo",
        "nodes":[{"id":"n-demo","title":"第一节点","tasks":[{
          "id":"ct-demo","title":"子任务","due":"","content":"详细内容",
          "owner":"张三","expected":"预期结果","status":"todo"
        }]}]
      }]
    }],
    "nextNo":1,"nextProjectNo":1,"nextTaskNos":{"p-demo":1},
    "ui":{"board":"p-demo"}
  }
}
```

首次未初始化时 `state` 可能是 null。初始化空状态至少提供 `boards:[]`、`tasks:[]`、`types:{}`、`deletedTypes:{}`、`chains:[]`、`ui:{"board":"all"}`。

### 必须保留完整快照和版本

每次修改执行：

1. GET 最新 `/api/state`。
2. 深拷贝完整 `state`，只修改目标内容，保留其他字段及其他项目、任务、标签和拆解。
3. PUT `{"version":42,"state":修改后的完整state}`，并携带会话及 `X-Kanban-User`。
4. HTTP 200 表示成功。响应包含新 version 及编号信息，**没有完整 state**；必要时重新 GET。
5. HTTP 409 表示网页或其他客户端先修改了数据，响应包含 error/version/state。不能直接用新 version 重发旧快照；应重新读取、检查用户意图并重新合并。

禁止省略 version 或传 null，尽管旧服务兼容该写法；也禁止只 PUT 一条任务或一个项目。整体写入会删除快照中未包含的实体，错误的局部快照可能丢数据。

PUT 成功响应示意：

```json
{"version":43,"numbering":{"boards":{"p-demo":0},"tasks":{"t-demo":0},"times":{"t-demo":{"createdAt":"服务器时间","doneAt":""}},"nextProjectNo":1,"nextTaskNos":{"p-demo":1}}}
```

### 工具操作的状态变换

| 插件操作 | 状态变换 |
|---|---|
| 创建项目 | boards 追加 `{key,label}`；types[key] 初始化为空数组 |
| 改项目名 | 仅修改 boards 中对应 key 的 label |
| 删除项目 | 删除对应 board/types/deletedTypes；保留其任务但将 board 改为 `""`；若 ui.board 指向被删项目则设为 all |
| 创建任务 | tasks 追加新 id、board、title 和默认字段；status 默认 todo |
| 修改任务 | 按 id 修改字段，保留其他任务属性和 chains |
| 删除任务 | 移除任务，同时移除 chains 中 taskId 对应的拆解 |
| 标签增改删 | 修改 types[project]、deletedTypes[project]；重命名/删除须同步修改该项目任务的 labels，并将 type 设为 labels 第一项或空字符串 |
| 支线操作 | chains[taskId].branches 内增改删；删除支线包含其节点和子任务 |
| 节点操作 | 指定支线的 nodes 内增改删；删除节点包含其子任务 |
| 子任务操作 | 指定节点的 tasks 内增改删 |

字段规则：

- 项目 key、任务/支线/节点/子任务 id 使用插件生成的稳定唯一ID，例如 `p-`/`t-`/`b-`/`n-`/`ct-` 加 UUID。限制1–80位，字符为 `[A-Za-z0-9._:-]`；各实体类型内全局唯一。不要把展示编号当ID。
- 项目名称最多80字。任务、子任务标题不能为空。
- 项目编号从0起，每个项目的任务编号独立从0起；由服务器分配、删除不回收，不要自己递增或重新编号。
- 主任务：`status` 为 todo/doing/done，`priority` 为 `"高"`/`"中"`/`"低"`/`""`，due 为 YYYY-MM-DD 或空字符串。插件须校验真实日期，避免服务端将非法值静默清空。
- 一个任务多个标签使用 labels 数组；type 是兼容字段，设为第一个标签或空字符串。新增使用的标签同时登记在目标项目的 types 数组，并从 deletedTypes 中移除。
- 主任务描述字段为 desc，负责人为 assignee；子任务正文为 content、负责人为 owner。不要混用。
- 支线 status 还支持 drop。节点没有独立状态字段。
- createdAt、updated、doneAt 和编号由服务器维护；编辑快照时保留现有值，不伪造完成时间。
- 工具查询可以基于 GET 快照在插件内筛选项目、状态、优先级、标签和关键词。时间排序沿用 `doneAt || createdAt` 降序。

创建时使用稳定ID，发生网络超时后先 GET 检查该ID是否存在，不能盲目再次创建。HTTP请求超时并不保证服务器没有提交。

## 4. 项目 README

| 方法 | 路径/正文 | 响应 |
|---|---|---|
| GET | `/api/project/readme?project=PROJECT_KEY` | `{"content":"...","version":0}` |
| POST | `/api/project/readme`，`{"project":"PROJECT_KEY","content":"完整新内容","version":0}` | `{"version":1}` |

使用 README 自身版本，不是看板状态版本；冲突返回409，需重读。空 content 表示明确清空，插件不能将“未提供内容”当成清空。

## 5. 个人 Inbox

### 列表与检索

`GET /api/personal-inbox?q=199&mode=keyword&archived=0&offset=0`

- q 可省略，最多500字。mode 为 keyword 或 semantic。
- 空 q 且 archived=0：只显示未归档；有 q 且 archived=0：同时搜索未归档和已归档。
- archived=1：只显示已归档。
- 每页100条，按 more 判断是否还有下一页，offset 递增100。
- 返回 `{"items":[...],"more":false,"total":1,"username":"admin","warning":"","pending":0}`。
- 条目包含 id/kind/title/content/url/filename/size/source/source_url/created/archived/archive_project/project_entry，以及 ocr_text、index_status。created 为 Unix 秒。
- keyword 覆盖标题、正文、文件名、链接和 OCR。semantic 复用后台检索；服务不可用时回退关键词并返回 warning。
- pending 是后台索引未完成或待重试的条目数，不代表投递失败。`GET /api/personal-inbox/status` 返回 revision，可每8秒检查变更后刷新搜索。

### 文字或链接投递

`POST /api/personal-inbox/add`：

```json
{"request_id":"harness-event-001","text":"用户指定的文字","url":"https://example.com","title":"可选标题","source":"deepseek-harness","source_url":"https://example.com/source"}
```

text 和 url 至少有一个；text 最多100000字、title 最多200字，链接必须完整 http/https。source 最多40位可打印英文字符。不要发送 username、owner、workspace 字段，收件人由鉴权确定。

首次成功 HTTP 201：`{"ok":true,"id":"条目ID","username":"admin","scope":"inbox:write"}`。同账号、同 request_id、同内容重试 HTTP 200 且 duplicate=true；相同编号用于不同内容返回409。插件须为同一次投递保留稳定 request_id，改内容则换新编号。

### 文件和图片

`POST /api/personal-inbox/upload`，请求体是原始文件二进制，**不是 multipart/form-data**。

除会话和 X-Kanban-User 外，设置：

```http
Content-Type: application/octet-stream
Content-Length: 实际字节数
X-File-Name: UTF-8文件名的百分号编码
X-Request-Id: 稳定的本次投递编号
X-Capture-Source: deepseek-harness
X-Source-Url: 可选的百分号编码完整来源URL
```

单文件1字节至25MB，每账号个人附件总额1GB。多文件分次请求，使用不同且稳定的 request_id。文字与文件可分别投递。图片的 OCR、向量、WeKnora 写入由服务器后台处理；插件不直接调用这些内部服务。

下载：`GET /api/personal-inbox/file?id=ITEM_ID`，响应为二进制附件。

### 归档、恢复、删除

| 方法 | 路径 | JSON 正文 |
|---|---|---|
| POST | `/api/personal-inbox/archive` | `{"id":"ITEM_ID","archived":true,"project":"PROJECT_KEY"}` |
| POST | `/api/personal-inbox/archive` | `{"id":"ITEM_ID","archived":false}` |
| POST | `/api/personal-inbox/delete` | `{"id":"ITEM_ID"}` |

归档必须显式指定当前账号拥有的有效项目。内容写入目标项目知识库，附件保留独立副本；重复归档复用关联项。恢复个人条目会保留项目知识库副本。删除个人条目及原附件是永久操作，项目副本保留；搜索立即排除该条目，外部索引后台清理。

## 6. 项目知识库

项目知识库沿用旧 `/api/inbox` 路径，与个人 `/api/personal-inbox` 不同。

| 方法 | 路径/正文 | 说明 |
|---|---|---|
| GET | `/api/inbox?project=PROJECT_KEY&archived=0&offset=0` | items/more，每页100条 |
| POST | `/api/inbox/add`，`{"context":{"project":"PROJECT_KEY"},"kind":"note","title":"标题","content":"正文"}` | 新增备注 |
| POST | `/api/inbox/add`，`{"context":{"project":"PROJECT_KEY"},"kind":"link","title":"标题","content":"https://example.com"}` | 新增链接 |
| POST | `/api/inbox/upload` | 原始文件体；Content-Type/Content-Length/X-File-Name 同上，额外 `X-Project: PROJECT_KEY` |
| GET | `/api/inbox/file?id=ITEM_ID` | 下载文件二进制 |
| GET | `/api/inbox/export?project=PROJECT_KEY` | ZIP 下载，含条目及附件 |
| POST | `/api/inbox/archive`，`{"id":"ITEM_ID","archived":true}` | 归档该知识库条目 |
| POST | `/api/inbox/archive`，`{"id":"ITEM_ID","archived":false}` | 恢复 |

新增和上传成功仅返回 `{"ok":true}`，不保证返回新ID，可随后查询列表确认。旧接口没有 request_id 去重，超时不能盲目重放。暂无知识库永久删除接口。备注/链接 content 必填且最多20000字，文件同样最多25MB，项目知识库附件合计1GB。

## 7. 账号管理（可选，仅管理员）

`GET /api/accounts` 返回账号列表。`POST /api/accounts` 支持：

```json
{"action":"create","username":"alice","password":"用户单独配置的新密码"}
```

action 还可为 reset（同样带 password）、disable、enable（不带 password）。用户名3–40位，首位字母数字，其余可用字母数字、点、下划线、短横线；密码8–200字符。服务器拒绝普通用户调用，也不允许从此接口修改主管理员账号。密码重置和停用会撤销该用户现有会话与投递令牌。

## 8. 返回、错误和插件工具约定

服务器成功响应随接口不同而不同，没有统一 `data/meta` 包装。错误通常为 `{"error":"可读错误信息"}`。插件可自行包装为 `{"ok":true,"data":...}` 或 `{"ok":false,"error":...}`，但不能假定服务器已经包装。

| HTTP | 处理方式 |
|---|---|
| 200/201 | 根据接口解析 JSON 或二进制；不要将已投递误当成后台索引已完成 |
| 400 | 参数不合法、项目无效等；修正参数，不重放 |
| 401 | 会话无效、过期或账号不匹配；重新连接 |
| 403 | 非管理员或请求来源不允许；不能绕过权限 |
| 404 | 对象或接口不存在 |
| 409 | 快照/README冲突或投递编号冲突；按对应接口处理 |
| 413 | 请求/文件过大或配额已满 |
| 429 | 限流，遵循 Retry-After |
| 5xx/网络超时 | 写入结果可能未知；先查询确认，只有幂等投递可按原编号安全重试 |

JSON 请求显式设置 Content-Type: application/json 和实际请求体长度。服务端 JSON 上限8MB。插件为请求设置超时；语义搜索建议至少30秒。不要发送浏览器的跨站 Origin / Sec-Fetch-Site；后端客户端通常无需这些头。

插件的查询工具与修改工具分开；删除项目/任务/支线/节点/个人Inbox、重置密码、停用账号和整库导入应由 Harness 的用户确认机制控制。整库导入通过 GET 快照备份后再 PUT 完整替换，仅限用户明确要求，不作为普通新增任务的实现。

AI 自动整理接口目前暂停，`/api/ai/*` 不作为本次插件能力。

## 9. 最小 Python HTTP 示例（不依赖 CLI）

仅演示传输和版本提交。`username/password` 应由 Harness 凭据管理传入，不能让模型生成或输出密码。

```python
import copy
import http.cookiejar
import json
from urllib.request import Request, build_opener, HTTPCookieProcessor, HTTPRedirectHandler

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

class KanbanAPI:
    def __init__(self, username, password):
        self.base = "https://47.96.225.65/kanban/api/"
        self.user = username
        self.http = build_opener(NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.call("login", {"username": username, "password": password})
        actual = self.call("me")["username"]
        if actual != username:
            raise RuntimeError("账号不匹配")

    def call(self, path, body=None, method=None):
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        req = Request(self.base + path, data=data, method=method, headers={
            "Content-Type": "application/json", "X-Kanban-User": self.user,
        })
        with self.http.open(req, timeout=45) as response:
            return json.load(response)

    def update_task_status(self, task_id, status):
        if status not in ("todo", "doing", "done"):
            raise ValueError("状态不正确")
        snapshot = self.call("state")
        state = copy.deepcopy(snapshot["state"])
        task = next((t for t in state["tasks"] if t["id"] == task_id), None)
        if task is None:
            raise ValueError("任务不存在")
        task["status"] = status
        # HTTPError(409)必须由插件捕获并提示冲突；不要改用空版本或自动覆盖。
        return self.call("state", {"version": snapshot["version"], "state": state}, method="PUT")
```

最终验收：登录后能列出原有项目；创建并查询一个测试任务；改变状态后网页同步；并发编辑返回409且不丢其他任务；Inbox发送/搜索/归档到指定项目可用；不同账号的数据隔离；插件不依赖本地CLI，不记录或输出凭据。写入验收使用独立测试账号或用户指定的测试项目。

## 10. 项目目录和仓库地址

`state.boards[]` 新增 `localPath`（本地文件夹地址，最多4096字符）和 `githubUrl`（GitHub地址，最多2048字符）。两者默认为空，可由用户维护；只保存字符串，不验证文件夹是否存在，不执行路径、不自动访问仓库。

沿用 GET/PUT `/api/state` 保存。未带字段的旧客户端写入会保留服务器已有地址；显式空字符串用于清空。插件执行其他操作时应完整保留这两个字段。网页入口为「项目页面 → 项目地址」。


## 主机看板

新增主机清单、设备上报和鉴权接口，见 [主机看板与自动采集](主机看板与自动采集.md)。主机数据独立于 `/api/state`，不要通过任务全量状态读写主机。


## 全局搜索

`GET /api/search` 可跨项目、任务层级、Inbox、知识库和 README 进行账号内关键词搜索，参数和返回格式见 [全局搜索](全局搜索.md)。
