# 个人 Inbox 与 Agent 接入

个人 Inbox 位于侧栏，属于当前登录账号，与项目知识库相互独立。支持文字、链接、图片与文件原件，查看、下载和归档。附件单个最多25MB，每个用户附件总计1GB。

## 安装 Skill

将 `skills/kanban-inbox` 复制到 Agent 的技能目录。Codex 默认使用 `~/.codex/skills/kanban-inbox`。首次在本机终端执行：

```sh
python3 ~/.codex/skills/kanban-inbox/scripts/inbox.py configure --username admin
```

输入自己的账号密码，密码不回显且不保存。也可在网页「我的 Inbox → Agent / Skill 接入」创建专用令牌，再通过 `configure --token-stdin` 配置。配置完成后，让 Agent 使用 `$kanban-inbox` 保存用户指定内容。

## 鉴权与接口

专用令牌有效90天，服务器仅保存摘要，可在本人 Inbox 停用。账号停用或重置密码时会撤销旧令牌。令牌只能验证自身身份及投递，不能读取 Inbox、任务或账号。服务器按鉴权账号选择工作区，拒绝指定 owner、username、workspace。

- `GET /api/capture/identity`：Bearer 鉴权，返回绑定账号与权限。
- `POST /api/capture`：Bearer 鉴权，JSON 包含 request_id、text、url、title、source、source_url。
- `POST /api/capture/file`：Bearer 鉴权，原始文件请求体；X-File-Name 为百分号编码文件名，X-Request-Id 必填，可附 X-Capture-Source、X-Source-Url。

外部地址在 `/kanban` 前缀下。同账号同请求编号及相同内容返回原回执；内容不同返回409。每令牌每分钟最多60次请求。CLI 自动有限重试，批量投递部分失败后可使用原批次编号重试。

聊天平台机器人尚未接入；后续可复用此写入接口及每用户专用令牌，无需开放看板管理权限。收件内容不自动运行，也不自动写入项目任务。
