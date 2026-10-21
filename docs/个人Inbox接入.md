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

## 检索索引

Inbox 是独立的完整页面（`#inbox`），条目默认紧凑单行，展开查看正文。支持关键词与语义检索、归档和删除。关键词覆盖标题、正文、链接、文件名和 OCR 文字。

后台每5秒轮询待处理项，失败退避重试。文字和文档进入 Windows WeKnora 中的专用 `kanban-inbox-<工作区>` 知识库。图片由现有摄像头服务内的 EmbeddingGemma 2 生成768维向量，复用其模型和推理锁；不另加载模型。图片同时使用 CPU RapidOCR 提取文字，聊天截图中的文字按原识别结果进入 WeKnora。纯文字聊天记录直接入库。只用于检索，不生成摘要或任务。

图片向量与原条目ID关联，保存在对应账号数据库；WeKnora 检索只查询该账号的专用知识库，候选ID还会与当前账号的 Inbox 交集校验。删除后立即从本地搜索消失，后台清理外部索引；外部服务离线时保留清理任务。Windows 离线不影响收件或关键词搜索。

### 运维

- 看板服务读取 `/var/lib/kanban/inbox-index.json`（600权限，服务账号可读），包含私有隧道地址和适配器令牌，不入库版本控制。
- Windows `integrations/windows_inbox.py` 部署到摄像头服务 `archive/windows_inbox.py`，在根静态路由前 `app.include_router(kanban_router(encode))`。使用 `config/kanban-inbox.json` 和专用 WeKnora 凭据，均仅 Admin/SYSTEM 可读。
- 接口 `/internal/kanban/process` 强制私有令牌鉴权，通过原有 SSH 隧道调用。支持 index/query/status/delete；浏览器和 Skill 不持有此凭据。
- WeKnora 依赖 Docker 与其原有 bge-m3/Ollama。需要先启动原有服务，再重试队列；`processing` 表示已提交、等待解析完成，`ready` 表示可检索，`retry` 表示等待重试。上传不是解析完成的证明。
- 使用腾讯官方 [WeKnora API 文档](https://github.com/Tencent/WeKnora/blob/main/website-docs/04-api/02-api-knowledge.md) 核对知识库与文件接口。

搜索框有内容时，默认同时检索未归档和已归档条目；勾选「仅已归档」可缩小范围。空搜索框时默认仍只显示未归档。索引未完成时显示进度，页面每8秒检查变更并自动刷新结果，保留展开的条目。

归档必须选择当前账号拥有的有效项目，前后端均校验。内容会写入目标项目知识库，附件保存独立副本；重复归档复用关联条目，不重复创建。恢复到个人 Inbox 会保留项目知识库已有资料，删除个人 Inbox 原件也不影响项目副本。历史无项目归档保留原状态，显示「未指定项目」并提供补选入口。
