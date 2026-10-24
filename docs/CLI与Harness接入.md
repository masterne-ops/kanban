# Kanban CLI 与 DeepSeek Harness 接入

CLI 版本：1.0.0。仅依赖 Python 3.10+ 标准库，无需 npm、SDK 或模型服务。

## 安装与鉴权

```bash
python3 cli/install.py
~/.local/bin/kanban schema
~/.local/bin/kanban auth login --username admin
```

安装到 `~/.local/bin/kanban`，代码位于 `~/.local/share/kanban-cli`。若 bin 目录不在 PATH 中，请使用绝对路径。也可免安装运行 `python3 cli/kanban_cli.py ...`，适合 Windows 或容器插件。

服务器默认 `https://47.96.225.65/kanban/`。登录交互读取密码，不回显、不保存密码，仅保存服务器会话。默认凭据文件 `~/.config/kanban/config.json`，POSIX 权限600。Windows 使用个人用户目录的访问权限，请勿放进共享目录。

全局参数必须放在一级命令前：

```bash
kanban --config /private/kanban.json --url https://your-host/kanban/ auth login --username alice
kanban --config /private/kanban.json auth status
kanban auth logout
```

非交互登录通过 `--password-stdin` 从进程输入读取，禁止把密码放进命令行、模型提示词或日志。登录有效期沿用服务器会话，目前30天；过期返回 AUTH_REQUIRED，需要重新登录。账号被停用或重置密码后会话失效。

环境变量：`KANBAN_CONFIG` 指定配置；`KANBAN_URL` 指定服务器；`KANBAN_SESSION_TOKEN` 和可选的 `KANBAN_USERNAME` 用于凭据管理器注入会话。保存的凭据绑定原服务器，改变地址不会把旧令牌发送到新服务器。环境变量会话由调用方管理。

原有 `kanban-inbox` Skill 的令牌只有投递权限，不能用来管理项目任务；它与本 CLI 的登录配置相互独立。

## 主要命令

所有操作都限制在鉴权账号的工作区内。项目可用 key、精确名称或 `#编号`；任务可用 ID、精确标题或 `#编号`。编号查找任务时建议附 `--project`，重名或跨项目重复编号会返回 AMBIGUOUS。插件应优先使用返回的稳定 ID。

```bash
kanban project list
kanban project create --name "新项目" --id plugin-project-001
kanban project get plugin-project-001
kanban project update plugin-project-001 --name "项目新名称"
kanban project delete plugin-project-001 --yes

kanban task list --project '#0' --status doing
kanban task list --priority high --label 研发 --query 搜索词 --sort time
kanban task create --project PROJECT_KEY --title "联系客户" --id plugin-task-001 --priority high --due 2026-11-01 --label 跟进 --label 重点
kanban task get TASK_ID
kanban task update TASK_ID --status doing --assignee 张三
kanban task update TASK_ID --desc-stdin
kanban task update TASK_ID --label 新标签 --label 第二标签
kanban task update TASK_ID --clear-labels --due '' --priority none
kanban task update TASK_ID --move-to OTHER_PROJECT
kanban task delete TASK_ID --yes

kanban label list --project PROJECT_KEY
kanban label add --project PROJECT_KEY --name 跟进
kanban label rename --project PROJECT_KEY --name 跟进 --new-name 待跟进
kanban label delete --project PROJECT_KEY --name 待跟进 --yes
```

任务状态为 todo/doing/done；优先级为 high/medium/low/none，也接受高/中/低。`--label` 在创建或更新任务时可重复，更新会替换整个标签列表。标签重命名和删除同步更新关联任务。删除项目保留任务并将其放入未分类，编号不会回收；删除主任务会同时删除其支线结构。

支线、节点和子任务：

```bash
kanban branch list --task TASK_ID
kanban branch create --task TASK_ID --title "验证方向" --id branch-001
kanban branch update BRANCH_ID --task TASK_ID --status doing
kanban node create --task TASK_ID --branch BRANCH_ID --title "第一节点" --id node-001
kanban subtask create --task TASK_ID --branch BRANCH_ID --node NODE_ID --title "执行事项" --id subtask-001 --owner 张三 --content "详细内容" --expected "预期结果"
kanban subtask update SUBTASK_ID --task TASK_ID --branch BRANCH_ID --node NODE_ID --status done
```

这三组均支持 list/get/create/update/delete，删除须 `--yes`。支线还支持 drop 状态。命令 schema 或 `--help` 可列出全部参数。

Inbox、知识库与 README：

```bash
kanban inbox send --text "随手记" --request-id thought-001
kanban inbox send --stdin --title "聊天摘录" --request-id chat-001
kanban inbox send --link https://example.com --request-id link-001
kanban inbox send --file /absolute/path/image.png --request-id image-001
kanban inbox list
kanban inbox search "199"
kanban inbox search "聊天中的价格信息" --mode semantic
kanban inbox archive ITEM_ID --project PROJECT_KEY
kanban inbox restore ITEM_ID
kanban inbox download ITEM_ID --output /absolute/path/image.png
kanban inbox delete ITEM_ID --yes

kanban kb list --project PROJECT_KEY
kanban kb add --project PROJECT_KEY --text "项目备注" --title "备注标题"
kanban kb add --project PROJECT_KEY --link https://example.com
kanban kb upload --project PROJECT_KEY --file /absolute/path/document.pdf
kanban kb download ITEM_ID --output /absolute/path/document.pdf
kanban kb export --project PROJECT_KEY --output /absolute/path/project.zip
kanban kb archive ITEM_ID
kanban kb restore ITEM_ID

kanban readme get --project PROJECT_KEY
kanban readme set --project PROJECT_KEY --stdin
kanban readme set --project PROJECT_KEY --text-file /absolute/path/README.md
```

Inbox 搜索默认涵盖已归档项，`--archived` 表示仅已归档。list/search 和知识库列表按100条分页，返回 more，可递增 `--offset`。Inbox 文件/文字/链接分次投递；相同 request-id 与相同内容重试去重，不同内容冲突。知识库目前支持归档/恢复，没有永久删除接口。旧知识库写入接口只返回成功状态，新增ID可通过列表获取。

文件下载、导出默认拒绝覆盖已有文件，明确需要时加 `--overwrite`。README 支持用空 `--text ''` 清空。日期无效直接拒绝，不会静默清空。

账号与备份：

```bash
kanban account list
kanban account create --username alice --password-stdin
kanban account reset --username alice --password-stdin --yes
kanban account disable --username alice --yes
kanban account enable --username alice
kanban state get
kanban state export --output /absolute/path/backup.json
kanban state import --file /absolute/path/backup.json --yes
```

账号操作由服务器独立校验管理员权限。state 导入覆盖看板结构（项目、标签、任务及拆解），不包含附件、Inbox、README或账号；导入前先 export 保存备份。

## 插件返回约定

stdout 始终是一个 UTF-8 JSON 对象，stderr 不输出凭据或过程日志；只有显式 `--help` 输出帮助文本。

```json
{"ok":true,"data":{"id":"t-...","no":0,"title":"任务"},"meta":{"cli_version":"1.0.0","username":"admin","version":42}}
```

```json
{"ok":false,"error":{"code":"CONFLICT","message":"版本冲突","details":{"http_status":409,"version":43}}}
```

退出码：0成功，2参数不正确/缺少显式确认，3鉴权或权限，4冲突/ID已存在，5目标不存在，6网络/服务器/本地文件错误。schema 命令不需登录，返回机器可读命令树、参数、枚举值和输出约定。

修改看板结构会先读取版本，再使用服务器的比较并写入机制提交；CLI不会自动覆盖冲突。插件可在查询后使用 `kanban --if-version 42 task update ...`，拒绝基于过期版本作出的操作。README使用自身版本比较并写入。

网络超时不代表写入失败。创建项目、任务及拆解实体时建议提供稳定 `--id`，发生超时后先按ID查询再决定重试；ID已存在返回ALREADY_EXISTS而不覆盖。Inbox则使用稳定 `--request-id`。知识库老接口不支持请求去重，不应盲目重放新增/上传。

## Harness 适配方式

将 CLI 安装在 Harness 所在机器上，并由该机器独立登录。通过结构化参数数组启动进程，禁止拼接 shell 命令。长文本用标准输入传递，读取 stdout 的 JSON 作为工具结果。

仓库 `cli/plugin_example.py` 提供可复用的 subprocess 适配函数。例如：

```python
result = call_kanban(["task", "list", "--project", project_id])
result = call_kanban(["task", "update", task_id, "--status", "done"])
result = call_kanban(["inbox", "send", "--stdin", "--request-id", request_id], stdin_text=selected_text)
```

Windows 或免安装调用时，可向适配函数传入 `command=[sys.executable, "/absolute/path/kanban_cli.py"]`。

配置和会话保存在 Harness 的凭据存储或个人配置目录，不应打进插件包或提供给模型。插件可以把 `kanban schema` 返回的命令树转成自己的工具定义；本次交付的是统一CLI及适配示例，不假设特定 Harness 的插件目录结构。

项目支持 `localPath` 和 `githubUrl` 字段：`kanban project update PROJECT_KEY --local-path "/path/to/project" --github-url "https://github.com/org/repo"`。两者也可在 create 时提供；update 可仅更新地址，空字符串清空。
