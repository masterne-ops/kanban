# @local/host-console — 主机控制台

入口是**会话头部右上角的红绿灯**（点击灯条打开控制台页面），不再占左侧导航一行：
在那里把机器挂入集群、按能力分工、探活、把任务指派到该去的机器上。
看板仍然是数据源（主机 + 任务），控制台只做两件事：**读**看板、**写**看板上的两个字段。

## 为什么不从浏览器直连

- 看板在另一个源、没有 CORS，会话在 Host 的 cookie 里；
- SSH 只能从 Host 这台机器发起（`~/.ssh` 在本地）。

所以浏览器只调同源路由，凭据、cookies、ssh 全留在 Host：

```
GET  /host-console/api/overview   主机 + 指派 + 待派队列 + 难度（读模型）
POST /host-console/api/host       cluster / capabilities / control / shell
POST /host-console/api/probe      只读 SSH 探测，把结果写回 agents
POST /host-console/api/assign     写 task.host（派单 / 取消）
POST /host-console/api/tag        给任务加/删能力标签（从 labels 里）
```

两道守卫：必须带 `x-kanban-console: 1`，带 `Origin` 时 host 必须与请求 Host 相同。

## 三条产品规则（由用户定）

1. **默认一台都不挂**：`managed_host.cluster` 默认 0，只有你点了「挂入集群」才参与派单。
2. **分工由你指定**：能力词表固定 10 个（`rea embedded cuda draw video build test deploy data edge`），
   点 chip 即写回看板；任务用 `labels` 里的同名标签表达需求。
3. **指派即落库**：`task.host = <managed_host.id>`，看板任务卡上立刻可见；取消指派就清空。

## 匹配与打分（`lib/plan.js`，纯函数）

- 硬过滤：`cluster` ∧ 在线（`last_seen ≤ 180s`）∧ 能力覆盖任务标签；
- 打分：`需求数 × 10 − 多余能力 × 2 − 平均负载 / 10`（专用机优先，忙机器靠后）；
- 没有能力标签的任务不算「可派单」——控制台会列出来并给「+能力」按钮，打上标签后立刻出现建议。

## 注册

- `main` keyed 槽（`key: hosts`）→ 控制台页面，入口只有红绿灯；
- `conversation.session.header.utilities`（list 槽）→ 红绿灯组件。

## 头部红绿灯

会话头部的 `conversation.session.header.utilities`（list 槽，右上角）挂一个小灯条：

五种状态（健康优先于工作：失联的机器不会显示成「忙」）：

| 灯 | 状态 | 含义 |
|---|---|---|
| 🟢 绿（常亮） | `standby` | 已挂入、在线、手上没有进行中的任务 —— **待命** |
| 🔵 蓝（呼吸） | `busy` | 已挂入、在线，且有指派给它且状态为「进行中」的任务 |
| 🟡 黄 | `pending` | 已挂入，但还没上报过遥测 |
| 🔴 红 | `offline` | 已挂入但失联（`last_seen > 180s`） |
| ⚪ 空环（灰） | `idle` | 未挂入集群——**默认全是空环**，点了「挂入集群」才亮 |

判定顺序：未挂入 → 未上报 → 失联 → 有任务 → 待命。灯的 `data-host-state` 属性带同一份状态，
tooltip 里带「运行中 N」。

**全部主机都显示**（不只已挂入的）：排序是「红 → 黄 → 蓝 → 绿 → 灰环」（`severity()`），
最多 12 个灯，超出 `+N`；灯后计数是 `已挂入/总数`（全部挂入时只显示总数）。

- 一行最多 6 个灯，超出显示 `+N`；灯后跟一个已挂入数量；
- 灯按主机名排序，悬停显示每台的名称/状态/负载；
- 点灯条 → 打开「主机」面板；
- 20 秒轮询一次（同一个 `overview` 路由，Host 侧有 15s 缓存）。

放在会话头部而不是窗口边缘，是因为 `shell.leading` 只在侧栏收起时的 macOS 窗口栏出现，
而 `conversation.session.header` 是单槽（替换它要重画整个头部）。

**主页（hero）也有灯**：`conversation.session.header.utilities` 是 session 作用域，
没有会话时整条头部 seat 不挂载，所以在 `shell.overlay` 里放了一个「停靠版」——
固定右上角的同款灯条；一旦会话头部的灯挂载，停靠版自动隐藏（`headerMounts` 计数），
不会出现两条重复的灯。

## 云端 agent 主机（`kind=agent` / `transport=http`）

一台没有 SSH 的「虚拟主机」：工作发生在 Google 的托管沙箱里，我们只发请求、收产物。
出口经中转机 `47.79.34.129` 上的一段固定小程序（`gagent`），**不开监听端口、不做代理**，
密钥走 SSH 的 stdin 一次一传（见 `docs/云端Agent作为主机.md`）。

| 能力 | 路由 `POST /host-console/api/agent` |
|---|---|
| 探活 | `{action:'probe'}` → `op:ping`，成功即记 `last_probe`（agent 的在线判定靠它，不靠 `last_seen`） |
| 派单 | `{action:'submit', taskId}` → `op:create`（`background:true`），把 `interactionId` 记进作业库，并把 `task.host` 写成这台 agent |
| 状态 | `{action:'poll', taskId}` → `op:get`，完成时把 `output_text` 与 usage 写回作业库 |
| 产物 | `{action:'artifacts', taskId}` → `op:files`；`{action:'download', taskId, path}` → `op:download`，落盘到 `~/.dsh/host-console/artifacts/<taskId>/` |
| 回收 | `{action:'drop', taskId}` → `op:delete-env` |

- **配额**：`managed_host.quota`（`{dailyRuns}`）→ 面板上「今日 n/N」，超了 `submit` 返回 429；
- **匹配**：agent 主机参与同一套能力匹配（新增固定能力 `research`），`load()` 用「今日已跑次数 / 日配额」代替 CPU；
- **作业库**：`~/.dsh/host-console/agent-jobs.json`（任务 → interaction、状态、usage、产物路径），原子写、保留最近 200 条完成记录；
- **面板**：agent 卡片用「配额 + 云端作业列表」代替 CPU/MEM 条，作业行上有刷新/列产物/取回/回收。

## 探测（`lib/probe.js`）

一条固定命令，不是用户输入：

- posix：`uname / hostname / uname -r / dsh --version / node -v / python3 -V / docker / gpu（nvidia-smi 或 system_profiler）/ cores / uptime`；
- Windows：同一组事实，通过 `powershell -EncodedCommand`（UTF-16LE base64）发送——
  Windows 的 `ssh` 落在 `cmd.exe`，普通 `-Command` 参数会被 cmd 吃掉引号和分号（实测踩过）；
- shell 家族由 `kind` 推断（`windows` → powershell），探测到 Windows 时把 `shell` 写回看板；
- 连接前缀来自看板的 `sshCommand`，**执行前校验**：必须以 `ssh ` 开头且不含 `;&|`$><\n*?(){}[]\` 等字符，
  一条被改坏的记录会被拒绝而不是执行；
- 一律 `-o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new`，不会卡在交互提示上。

## 测试

```bash
node test/console.mjs      # 16 项：匹配/打分/探测校验/路由守卫/三处写入/bundle 注册
node test/browser-check.mjs --gui <端口> --cdp 9337 --shot /tmp/host.png
```

`browser-check.mjs` 与看板面板同款：用 profile 的 `browser-session` secret 现签 `v1` cookie，
CDP 驱动无头 Chrome，断言左侧有「主机」行、9 张卡、每卡 10 个能力 chip、「挂入集群」按钮 9 个、
队列/无主机区存在。

## 已知边界

- 只实现了 **probe** 这一个执行动作；`run/restart/deploy/headless` 尚未接入（下一步）。
- 派单只写 `task.host`，**还没有后台自动排单循环**：现在靠「按建议一键派单」或逐个指派。
- 控制台不直接读 SSH 私钥，也不把命令发到浏览器；所有执行都发生在 Host 进程里。
