---
name: kanban-inbox
description: 将用户指定的文字、链接、图片或文件投递到本人 Kanban Inbox。适用于“收进我的 Inbox”“发送到看板收件箱”及保存指定聊天摘录；不用于修改项目任务或上传未选中的整段会话。
---

# Kanban Inbox

使用本技能目录下的 `scripts/inbox.py`。脚本只依赖 Python 3.10+ 标准库，负责鉴权、原件上传、重试和去重，不调用LLM。

## 账号与配置

先运行 `python3 <skill-dir>/scripts/inbox.py status`，输出的是当前凭据绑定的账号。收件人由服务器鉴权确定，不能传用户名改投别人的Inbox。

未配置、401或令牌过期时，让用户在自己的终端执行：

```sh
python3 <skill-dir>/scripts/inbox.py configure --username admin
```

将 `admin` 换成用户自己的账号；脚本交互式读取密码、不回显、不保存密码。登录后创建90天有效、只允许 `inbox:write` 的专用令牌，并退出临时登录会话。

也可由用户在网页「我的 Inbox → Agent / Skill 接入」创建令牌，再运行 `configure --token-stdin` 从标准输入配置。不要把密码或令牌放进命令行参数、聊天回复、日志或仓库，也不要读取配置文件向模型展示令牌。配置默认位于 `~/.config/kanban-inbox/config.json`，权限600；可用 `KANBAN_INBOX_CONFIG` 指定独立配置路径。

服务器默认 `https://47.96.225.65/kanban/`；配置其他安装时使用 `configure --url https://your-host/kanban/`。不关闭证书校验。

## 投递

只发送用户明确选择或要求保存的内容。用户要求摘录时保留关键原文及已知来源，不擅自上传整个聊天记录、上下文、凭据或其他文件。

```sh
python3 <skill-dir>/scripts/inbox.py send --text '待收集的想法' --source skill
python3 <skill-dir>/scripts/inbox.py send --url 'https://example.com/article' --title '资料标题'
python3 <skill-dir>/scripts/inbox.py send --file '/absolute/path/image.png' --file '/absolute/path/document.pdf'
python3 <skill-dir>/scripts/inbox.py send --stdin --source skill --source-url 'https://example.com/source'
```

长文本用 `--stdin`，通过安全的文件或进程输入传递；避免把任意用户文本拼入shell命令。图片作为文件原件发送，不要转写成描述替代原图。单文件1字节至25MB；多文件会生成各自收件项，可与文字同批发送。

脚本先验证文件，执行时将批次 `request_id` 写到stderr，成功后stdout返回JSON，包含实际收件账号及各项ID。网络不稳定时自动有限重试。失败或只完成一部分时，使用相同内容和同一个 `--request-id` 重试，已收件项不会重复；若修改了内容或文件顺序，使用新编号。连续失败后停止，报告失败原因和可重试编号，不声称成功。

成功回复收件账号、内容类型/数量即可，不显示令牌。凭据账号与用户指定收件账号不一致时停止投递，先让用户切换配置。此技能不能读取Inbox或项目内容；用户可在网页侧栏「我的 Inbox」查看、下载或归档。
