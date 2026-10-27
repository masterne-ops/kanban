# 工作看板插件（DeepSeek Harness）

Host 插件，通过 HTTPS 直接管理现有看板服务器。不安装、不启动、不调用本地 Kanban CLI，也不访问 SQLite 或 Windows 索引服务。

- 看板：`https://47.96.225.65/kanban/`
- API 根：`https://47.96.225.65/kanban/api/`
- 包名：`@local/kanban`（bundle `@local/kanban`，插件行 id `kanban`）

## 工具

| 工具 | 作用 |
|---|---|
| `kanban_status` | 连接状态、当前账号、看板统计，可选按项目统计 |
| `kanban_projects` | 项目列表 / 新建 / 改名 / 删除 |
| `kanban_tasks` | 任务筛选、读取、新建、修改、移动、删除（标签、优先级、截止、负责人、状态） |
| `kanban_labels` | 项目标签列表 / 新增 / 改名 / 删除，同步任务标签与 `type` |
| `kanban_chains` | 读取拆解树；支线增改删 |
| `kanban_nodes` | 节点增改删 |
| `kanban_subtasks` | 子任务增改删 |
| `kanban_readme` | 读取 / 替换项目 README（使用 README 自身版本号） |
| `kanban_inbox` | 个人 Inbox：列表、搜索（关键词/语义）、投递文字或链接、上传/下载、归档、恢复、删除、索引状态 |
| `kanban_knowledge` | 项目知识库：列表、备注、链接、上传、下载、归档、恢复、ZIP 导出 |
| `kanban_export` | 把看板 JSON 导出保存到工作区 |
| `kanban_accounts` | 仅管理员：账号列表、启用 / 停用（密码不进模型上下文） |

所有破坏性操作（删除项目、任务、支线、节点、子任务、Inbox 条目）都必须传 `confirm: true`。查询结果是一行一条的紧凑摘要加结构化 `data`，模型只看到摘要文本。

## 安装状态

已装入 `desktop` profile：

- `~/.dsh/profiles/desktop/package.json` 增加依赖
  `"@local/kanban": "link:/Users/cory/Documents/aitool/kanban/v0/integrations/harness-plugin"`，并把 `@local/kanban` 加入 `dsh.profile.bundles`
- Desktop 版关闭了配置热重载，所以需要**重启一次 Harness** 才会加载插件；之后修改本目录也要重启

## 凭据

账号密码保存在 Harness 凭据库，默认引用名 `KANBAN_PASSWORD`。用脚本设置，值不会显示在对话或日志里：

```sh
node /Users/cory/Documents/aitool/kanban/v0/integrations/harness-plugin/scripts/set-password.mjs
```

脚本会隐藏输入并二次确认，原子写入 `~/.dsh/.credentials.yaml`（权限 600），只打印引用名。`--ref NAME` 换引用名，`--delete` 删除，`--file PATH` 指定其他文件（测试用）。脚本只依赖 `node`，不需要安装依赖。

手动方式：在 `~/.dsh/.credentials.yaml` 的 `refs:` 下加一行：

```yaml
refs:
  KANBAN_PASSWORD: "账号密码"
```

## 配置

默认值来自本目录的 `cordis.patch.yml`。在 profile 的 `~/.dsh/profiles/desktop/cordis.patch.yml` 里按 id 覆盖：

```yaml
- id: kanban
  config:
    baseUrl: https://47.96.225.65/kanban
    username: admin
    passwordRef: KANBAN_PASSWORD
    timeoutMs: 45000
    maxRetries: 3
```

`password` 只用于本机临时测试服务器，连真实看板时不要写进 profile patch。

## 使用示例

- “看一下看板里进行中的任务，按项目列出来”
- “给项目「项目A」加一个任务：修复登录失败，标签 后端/紧急，周五截止”
- “把任务 t-… 拆解成支线，再补两个节点和子任务”
- “把这段内容投递到 Inbox，并归档到项目「项目A」”
- “导出看板 JSON 备份”

## 行为与安全

- 读走 `GET /api/state`；每次写都重新读取完整快照、只改目标内容、带上读到的版本 `PUT /api/state`。遇到 `409` 重新读取并重放“意图”（按 id 幂等），不会用旧快照覆盖（`maxRetries` 默认 3）。
- 写请求超时报 `WRITE_UNKNOWN`；插件会先查询目标实体是否已存在，再告诉模型能否重试，不盲目重放。
- 写请求的 `X-Kanban-User` 来自 `/api/me` 验证过的账号，模型不能指定账号或工作区。
- 密码和会话 Cookie 不会出现在工具参数、工具结果、URL 或错误信息里；客户端拒绝跟随携带凭据的跨域重定向。
- 字段先本地校验（非法日期、未知状态/优先级、非法 id、空标题），避免服务端静默丢字段。
- 不提供整库导入覆盖，避免误操作清空看板。
- 账号创建与重置密码留在看板网页完成，密码不会进入会话日志。

## 开发与测试

```sh
node test/integration.mjs
```

测试会启动真实看板服务（Python 标准库）在随机端口、临时数据库上，用假的工具注册表挂载插件，覆盖：项目/任务/标签增删改查、拆解树、README 版本、知识库、Inbox 幂等投递与上传下载、导出、管理员列表、参数校验失败、`confirm` 保护、409 冲突。

看板仓库不在默认路径时设 `KANBAN_ROOT`；需要固定端口时设 `KANBAN_TEST_PORT`。

## 目录结构

```
index.js                 plugin entry: config, credential resolution, tool registration
cordis.patch.yml         bundle patch (row id `kanban`)
lib/http.js              KanbanClient: login, cookie session, errors, upload/download
lib/state.js             version-safe snapshot mutations and entity helpers
lib/format.js            validation, views, result formatting
lib/tool-def.js          self-contained defineTool (schema DSL → JSON Schema + arg validation)
lib/files.js             workspace file read/write for attachments and exports
lib/tools/core.js        status, projects, tasks, labels
lib/tools/breakdown.js   chains, nodes, subtasks
lib/tools/content.js     README, Inbox, knowledge base, export
lib/tools/admin.js       account administration
scripts/set-password.mjs credential store helper
test/integration.mjs     end-to-end test
```

插件只 import Node 内置模块，因此从 profile 外部以链接方式安装也能正常加载。
