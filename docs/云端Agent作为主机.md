# 云端 Agent 作为「虚拟主机」

> 目标：Gemini 那边的**云端 agent**（不是 LLM 补全）当成一台没有 SSH 的工作机挂进调度池。
> 主控 DSH 只负责「派活 / 收结果」，执行发生在 Google 那边。

---

## 一、抽象：主机 = 传输 + 能力 + 生命周期

现有模型只认识 `ssh` 一种传输。把 agent 纳进来，就是把「传输」从单一变成可选：

| 维度 | SSH 主机（今天） | 云端 Agent（新增） |
|---|---|---|
| `kind` | mac / windows / linux / box | **agent** |
| `transport` | `ssh`（`sshCommand` + `shell`） | **`http`**（`endpoint` + `authRef`），或 `acp` |
| 探活 | 跑一条只读命令 | **拉 agent card / health**（能连通即在线） |
| 派活 | `run` 白名单命令 | **`submit`**：提交一个任务，拿 `remoteTaskId` |
| 进度 | 命令输出流 | **`poll`**：任务状态（submitted / working / completed） |
| 取消 | kill | **`cancel`**（agent 侧任务） |
| 结果 | stdout / 日志文件 | **`fetch`**：最终消息 + artifacts（链接/文件） |
| 「负载」 | CPU/内存 | **并发占用 + 配额**（每日/每小时调用数、token 预算） |
| 「忙」 | 有进行中任务 | 有未结束的 remote task |
| 失联 | `last_seen > 180s` | 探活失败 / 认证失败 |

红绿灯语义可以完全复用：绿=在线空闲、蓝=有远程任务在跑、黄=从未探活成功、红=探活失败、灰环=未挂入集群。

## 二、已核实：Gemini API Managed Agents（Public Preview）

> 文档经 47.79.34.129 取回（该机实测通 Google）。官方描述：
> 「A single API call provisions a Linux sandbox where the agent reasons, executes code,
> manages files, and browses the web autonomously.」

三个对象，正好对上我们的三层概念：

| 我们的概念 | Managed Agents 资源 | 端点 |
|---|---|---|
| 主机（机器本身） | **environment**（`env_xxx`：文件系统、已装包、网络规则、生命周期） | `GET /v1beta/environments`、`GET /v1beta/environments/{id}`、`DELETE /v1beta/environments/{id}` |
| 主机镜像 / worker 类型 | **agent**：`antigravity-preview-09-2026`（通用：跑代码/管文件/上网）、`deep-research-preview-04-2026`、`deep-research-max-preview-04-2026`，也可用 `agent_config` 自定义（指令/技能/数据） | 创建 interaction 时指定 |
| 一次派活 | **interaction**（`status: in_progress / completed / …`，含 `output_text` 与 `steps[]`） | `POST /v1beta/interactions`、`GET /v1beta/interactions/{id}` |
| 产物 | environment 里的文件 | `GET /v1beta/environments/{id}/files[/{path}]`；`?alt=media` 取原文，目录给 tar |

最小派活（异步 + 轮询）：

```bash
POST https://generativelanguage.googleapis.com/v1beta/interactions
  x-goog-api-key: $GEMINI_API_KEY
  Api-Revision: 2026-05-20
  {
    "agent": "antigravity-preview-09-2026",
    "input": "Clone <repo> and run its tests.",
    "environment": "remote",          # 或 "env_abc123" 复用同一台
    "background": true                 # 需 store=true（默认）
  }
→ { "id": "int_…", "environment_id": "env_…", "status": "in_progress" }

GET /v1beta/interactions/{id}          # 轮询到 completed
GET /v1beta/environments/{env}/files?alt=media   # 取回产物
```

其他已核实的点：
- **续做**：`previous_interaction_id` + `environment` 两个维度独立——可以「清空对话但保留文件」，或「保留对话换新沙箱」；
- **流式**：`stream: true`（长任务实时看步骤）；
- **定时**：**Triggers** 能把「agent + environment + prompt + cron」绑成常驻资源，按计划在**同一个环境**里自动跑（文件跨次保留）；
- **凭据**：`/v1beta/credentials` 管理托管凭据，沙箱内按引用注入，密钥不进沙箱；
- **计费**：按 token + 工具用量，单次 interaction 常见 100k–3M tokens（preview 期算力不计费），有免费额度；
- **限制**：Public Preview，需确认账号是否有权限。

**A2A** 仍然有价值，但降级为「以后接别家 agent / Vertex 上自建 ADK agent」时的通用适配器；
本次不必为它先写代码。

## 三、落点：控制台怎么变

1. `managed_host` 增列：`transport`（`ssh|http`）、`endpoint`、`auth_ref`、`quota`（JSON：并发/日调用/预算）、`agent_card`（缓存的 card JSON）。
2. 动作表按 `kind` 裁剪：agent 主机只有 `probe / submit / poll / cancel / fetch`，没有 `restart / deploy`。
3. 派单记录（`host_dispatch`）增列：`remote_task_id`、`artifacts`、`cost`。
4. 面板：agent 卡片显示「配额条」而不是 CPU/内存条；详情里显示最近一次 artifact 链接。
5. 审计：记录请求 id、耗时、远端任务 id、产物链接——比 SSH 更容易审计（全是 HTTPS）。

## 四、分期

| 阶段 | 内容 | 前置 |
|---|---|---|
| P0 ✅ | 注册 agent（`kind=agent` + `agentId` + 配额），面板探活、显示在线/忙 | 已完成 2026-10-29 |
| P1 ✅ | `submit / poll / artifacts / download / drop`，产物落盘并记录 usage | 已完成 2026-10-29 |
| P2 | 把 agent 纳入自动派单（能力匹配 + 配额），和 SSH 主机同池竞争 | P1 |
| P3 | 流式进度（SSE/WebSocket）显示在面板；artifacts 就地预览 | 对方支持流式 |

## 五、硬约束（已实测）

- **出口**：从 47.96.225.65（中转）、mac-79、mac-111、ThinkPad 访问 `ai.google.dev` / `google.com` 全部 TCP 超时
  （DNS 正常，443 不通）；**47.79.34.129 实测可通**（`google.com` 200、`ai.google.dev` 200）。
  所以出口走 47.79.34.129：在那台开一个 HTTP CONNECT/SOCKS 代理，或在控制端用 `ssh -L`/`-D` 隧道；
  DSH 认 `https_proxy` / `HTTP_PROXY`（由启动环境注入，全局生效）。
- **认证**：凭据走 `~/.dsh/.credentials.yaml` 的 refs（`apiKeyEnv`/`authRef` 引用），密钥不进仓库、不进看板。
- **配额**：云端 agent 按调用/时长计费，**配额必须成为「负载」维度**，否则自动派单会烧钱。

## 五之二、出口通道（已实现，2026-10-29）

**方案：SSH 执行通道，不是代理。** 理由：代理要在中转机上开监听端口，一旦绑定错地址或忘了鉴权，
就是一台对公网开放的正向代理；而 Google 调用是低频、异步的，没必要为此常驻一个服务。

```
控制端（Mac）
  │  ssh -T -i ~/.ssh/id_ed25519_gagent  root@47.79.34.129   ← 强制命令，只能跑 gagent
  │  stdin: {"key": "<GEMINI_API_KEY>", "op": "create", "body": {...}}
  ▼
47.79.34.129  /usr/local/bin/gagent（python3 标准库，112 行）
  │  固定 base URL + 固定 method/path（op 决定），只有 id / 相对路径来自输入且正则校验
  ▼
generativelanguage.googleapis.com
```

安全设计（逐条对应攻击面）：

| 措施 | 挡住什么 |
|---|---|
| `authorized_keys` 里 `command="/usr/local/bin/gagent"` + `no-port-forwarding,no-agent-forwarding,no-pty,no-user-rc` | 这把钥匙**只能跑 gagent**，拿不到 shell、不能建隧道、不能转发 agent |
| 密钥只走 **stdin** 的 JSON 一次一传 | 不进 argv（`ps` 看不到）、不进环境变量、不进日志、不落盘 |
| 程序里 base URL / method / path 全固定，`op` 白名单 | 没有「让中转机去请求任意地址」的入口，做不了 SSRF |
| `id` 只接受 `^[A-Za-z0-9_-]{1,120}$`，文件路径只接受普通相对路径 | 路径穿越（实测 `../../v1beta/models` 被拒） |
| 请求体上限 256 KiB，超时 120s | 打到别人家 API 时不会把内存/带宽打爆 |
| `/var/log/gagent.log`（0600）只记 `时间 op 结果 字节数` | 有审计，但日志里没有密钥、没有任务正文 |

客户端入口：`scripts/gagent-call.sh`（读 `$GEMINI_API_KEY` 或凭据库的 `refs.GEMINI_API_KEY`，
合并成一次请求后走上面那条 SSH）。

已验证：
- **可达**：`{"op":"ping"}` 无 key 时返回 Google 的 403（说明请求真的到了 Google）；
- **鉴权**：假 key 返回 `400 API key not valid`；
- **越界**：`{"op":"exec"}` 被 `BAD_OP` 拒；`{"op":"get","id":"../../v1beta/models"}` 被 `BAD_ID` 拒；
- **受限钥匙**：`ssh -i ~/.ssh/id_ed25519_gagent host 'id; ls /'` 无法执行命令（强制命令只跑 gagent）；
- **审计**：`/var/log/gagent.log` 出现 `envs HTTP_400` 这样的行。

## 五之三、端到端实测（2026-10-29）

一条真实任务走完整条链路：

```
看板建任务（标签 research）
  → 控制台 submit           8.5s 内返回 interaction id
  → poll                    约 2 分 40 秒后 completed
  → artifacts               workspace/trend.png + generate_trend.py
  → download                159,596 字节 → ~/.dsh/host-console/artifacts/<taskId>/
  → drop                    沙箱回收，产物保留
```

- **用量**：81,929 tokens（比首次试跑的 23,657 高，因为画图 + 中文字体配置更重）；
- **配额**：面板显示「今日 1/10」，`load()` 直接吃这个比值；
- **在线判定**：agent 的 `status` 由 `last_probe` 推导（`AGENT_OFFLINE_AFTER = 1800s`），不走遥测；
- **审计**：中转机 `/var/log/gagent.log` 依次出现 `files / download / delete-env`，没有密钥与正文。

## 六、要定的三件事

1. **账号**：有没有 `GEMINI_API_KEY`，以及账号是否已开通 Managed Agents（Public Preview）——这决定能不能动手。
2. **先接哪个 agent**：`antigravity-preview-09-2026`（通用干活，最像主机）还是 `deep-research-*`（调研报告）。
3. **预算闸门**：单次常见 100k–3M tokens，每台 agent 每天允许多少次/多少 token，超了排队还是拒绝。
