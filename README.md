# Kanban 工作看板

个人和多人独立使用的轻量看板。Python 标准库 + SQLite，无需安装第三方运行依赖。

## 功能

- 项目侧栏、项目搜索、待办／进行中／已完成任务。
- 标签、优先级、截止日期、负责人、拖拽切换状态。
- 支线 → 节点 → 任务的复杂任务拆解。
- 设置中修改项目和标签名称。
- 管理员创建账号、重置密码、停用和启用账号。
- 每个账号独立数据库，项目、任务、标签和导出互相隔离。
- 项目从0编号；每个项目的任务独立从0编号，删除不回收。
- 每个项目拥有可编辑的 README，自动保存并保留本地未保存草稿。
- AI 功能当前暂停，历史整理记录保留。
- 独立项目 Inbox：收集文件、图片、链接和备注，支持 ZIP 导出。
- JSON 导入导出、每日数据库备份、版本冲突检查和未保存草稿恢复。

## 本地运行

需要 Python 3.10 或更高版本。

```sh
python3 scripts/kanban_server.py
```

首次启动在终端设置 `admin` 密码，之后保存在数据库中。浏览器打开 `http://127.0.0.1:8765/`。

Mac 可双击 `start-kanban.command`；Windows 可双击 `start-kanban.bat`。关闭终端或按 Ctrl+C 停止服务。

无人值守首次初始化时，通过环境变量 `KANBAN_INITIAL_PASSWORD` 提供初始密码；完成初始化后移除该环境变量。不要把真实密码写入源码或提交到仓库。

常用参数：

```sh
python3 scripts/kanban_server.py --port 8766 --no-browser
python3 scripts/kanban_server.py --db /path/to/kanban.db
```

## 数据与账号

管理员数据库默认位于 `db/kanban.db`。普通账号数据库位于同目录的 `workspaces/<随机标识>/kanban.db`。数据库、备份、会话和真实账号密码不随源码分发。

管理员在「项目 → 设置 → 账号管理」分配账号。没有公开注册入口。停用保留数据并撤销会话，重置密码也会撤销旧会话。

## 服务器部署

`deploy/kanban.service` 和 `deploy/nginx-kanban-location.conf` 提供当前 Linux 部署配置：程序仅监听回环地址，由 Nginx 提供 HTTPS，数据与程序目录分离。

部署到其他服务器时按实际环境调整目录、证书和代理配置。更新程序不要覆盖数据目录。

详细运行与验证记录见 [部署与检查](docs/部署与检查.md)。

## 验证

```sh
python3 -m unittest discover -s tests
```

覆盖认证、会话持久化、登录限制、版本冲突、数据校验、多账号隔离、权限、停用／启用、重置密码及编号规则。

AI 配置、Inbox 存储及验收状态见 [AI 与 Inbox 说明](docs/AI改造进度.md)。

## CLI 与 Agent 集成

主要功能可通过统一 `kanban` CLI 操作，默认输出 JSON。运行 `python3 cli/install.py` 安装，`kanban schema` 查看机器可读命令说明。项目、任务、标签、支线、节点、子任务、Inbox、项目知识库、README、账号及导入导出均有对应命令。

完整用法见 [CLI 与 Harness 接入](docs/CLI与Harness接入.md)，`cli/plugin_example.py` 提供 subprocess 适配示例。原有只投递的 Inbox Skill 仍可独立使用。
