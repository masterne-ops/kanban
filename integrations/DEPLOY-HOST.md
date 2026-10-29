# 给一台主机部署看板 + 状态联动

> 实测对象：mac-111（macOS，dsh 0.2.1-rc.2，用户 a1234）
> 目标：这台机器能用同一个看板账号读写任务，能自己上报遥测（灯不误判），并且**只能看到派给它的项目**。

---

## 0. 三个部件，别混在一起

| 部件 | 装在哪 | 干什么 | 本文档对应段 |
|---|---|---|---|
| `@local/kanban` + `@local/kanban-panel` | 目标机 dsh profile | 读写看板任务 / 侧栏面板数据 | §1 |
| `projectScope`（本次新增） | 同上，插件配置 | 只看得见指定项目，越界写入直接拒 | §2 §3 |
| `com.kanban.host-agent` | 目标机 launchd | 每分钟上报 CPU/内存/负载 → 看板 `hosts.last_seen` | §4 |

灯的五态由**本机** `@local/host-console` 决定，目标机上不需要装它（它没有别的机器可派）。

---

## 1. 插件代码就位

```bash
# 源机器（本机）
cd ~/Documents/aitool/kanban/v0/integrations
rsync -az --exclude node_modules --exclude test \
  harness-plugin/  mac-111-relay:~/dsh-plugins/kanban/
rsync -az --exclude node_modules --exclude test \
  kanban-panel/    mac-111-relay:~/dsh-plugins/kanban-panel/

# 目标机
ssh mac-111-relay
mkdir -p ~/.dsh/profiles/web/node_modules/@local ~/.dsh/profiles/headless/node_modules/@local
ln -sfn ~/dsh-plugins/kanban       ~/.dsh/profiles/web/node_modules/@local/kanban
ln -sfn ~/dsh-plugins/kanban-panel ~/.dsh/profiles/web/node_modules/@local/kanban-panel
ln -sfn ~/dsh-plugins/kanban       ~/.dsh/profiles/headless/node_modules/@local/kanban
```

> 为什么要手建符号链接：目标机没有 pnpm，而 dsh 的 profile 解析 bundle 名走的是 `profile/node_modules/<name>`。`link:` 依赖只是声明，真正的解析靠这个目录。

验证解析通不通：

```bash
cd ~/.dsh/profiles/web && /usr/local/bin/node -e \
  "import('@local/kanban/package.json',{with:{type:'json'}}).then(m=>console.log(m.default.name))"
# → @local/kanban
```

## 2. 挂进 profile bundles

编辑 `~/.dsh/profiles/<profile>/package.json`：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-purge",
        "@local/kanban",
        "@local/kanban-panel"
      ]
    }
  },
  "dependencies": {
    "@local/kanban": "link:/Users/a1234/dsh-plugins/kanban",
    "@local/kanban-panel": "link:/Users/a1234/dsh-plugins/kanban-panel"
  }
}
```

- `web` profile：`@local/kanban` + `@local/kanban-panel`
- `headless` profile：只要 `@local/kanban`（没有前端，side panel 用不上）

## 3. profile 覆盖：账号 + 作用域

`~/.dsh/profiles/<profile>/cordis.patch.yml` 追加：

```yaml
- id: kanban
  name: "@local/kanban"
  config:
    baseUrl: https://47.96.225.65/kanban
    username: admin
    password: "看板密码"
    projectScope:
      - board-mvrbdjoc-io5jmg

- id: kanban-panel
  name: "@local/kanban-panel"
  config:
    baseUrl: https://47.96.225.65/kanban
    username: admin
    password: "看板密码"
    projectScope:
      - board-mvrbdjoc-io5jmg
```

三条硬规则，踩过才知道：

1. **`password` 必须是插件认的形态**。dsh `0.2.1` 的 `credentials.resolve('KANBAN_PASSWORD')` 读不到 `~/.dsh/.credentials.yaml` 的 `refs:` 段（`0.1.x` 可以）。所以老机器用 `passwordRef`，新机器直接写 `password`。
2. **`projectScope` 出现在两个插件条目里**。只写 tool 插件，侧栏面板仍会列出全部项目。
3. **文件里不能残留孤立的 `[]`**。`cordis.patch.yml` 顶层是 YAML 数组，`[]` 后面再接 `- id:` 会直接抛
   `YAMLException: end of the stream or a document separator is expected`。

密码里的引号：如果值本身带引号（`KANBAN_PASSWORD: "\"abc\""`），提取时要剥一层，否则写进 YAML 变成 `"\"abc\""`，登录必失败。

## 4. 遥测 agent（灯不误判离线）

目标机上 `~/.kanban-host/`：

```
kanban_host_agent.py     # 标准库实现，每轮采集 CPU/内存/负载/磁盘/运行时长
config.json              # {"url": "https://47.96.225.65/kanban/", "token": "<看板主机令牌>"}
agent.log                # 每轮一行「上报成功」
```

上报端点：

```python
POST {url}/api/hosts/report
Authorization: Bearer {token}
```

launchd 守护（`~/Library/LaunchAgents/com.kanban.host-agent.plist`）：

```xml
<key>ProgramArguments</key>
<array>
  <string>/Library/Developer/CommandLineTools/usr/bin/python3</string>
  <string>/Users/a1234/.kanban-host/kanban_host_agent.py</string>
  <string>--config</string>
  <string>/Users/a1234/.kanban-host/config.json</string>
</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>60</integer>
```

**没有这个 agent，灯会停在黄/红**：`host-console` 的判定是 `last_seen > 180s` 即判失联。

## 5. 重启并验证

目标机 dsh 由 launchd 守护（`/Library/LaunchDaemons/com.cory.dsh-web-mac-1-111.plist`，`KeepAlive=true`），杀掉自动拉起：

```bash
kill $(pgrep -f "dsh --profile web")
sleep 10
curl -s -H 'x-kanban-panel: 1' http://127.0.0.1:3080/kanban-panel/api/overview \
  | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['totals'])"
# → {'projects': 1, 'tasks': 5, ...}   只含 scope 内项目
```

工具侧（headless 一次性验证）：

```bash
export PATH=/usr/local/bin:$PATH
node ~/.local/bin/dsh --profile headless "调用 kanban_status，参数 includeBoards=true"
# → 项目列表只有 scope 内的那一行
```

> 非交互 SSH 的 PATH 不含 `/usr/local/bin`，直接 `dsh` 会报 `env: node: No such file or directory`。派单脚本里必须先 `export PATH=…`。

---

## 6. 状态联动：灯怎么变

判定顺序（`host-console` README）：**未挂入 → 未上报 → 失联 → 有任务 → 待命**

| 灯 | 状态 | 条件 | 由谁触发 |
|---|---|---|---|
| ⚪ 空环 | `idle` | `managed_host.cluster = 0` | 本机控制台点「挂入集群」 |
| 🟡 黄 | `pending` | 已挂入，从没上报遥测 | 缺 §4 的 agent |
| 🔴 红 | `offline` | `last_seen > 180s` | agent 停了 / 网络断 |
| 🔵 蓝（呼吸） | `busy` | 有 `task.host = 本机` 且 `status = doing` | 本机 `POST /host-console/api/assign` |
| 🟢 绿 | `standby` | 已挂入、在线、手上没活 | 任务置 `done` 后自动 |

联动逻辑全部落在**看板文档**上，没有进程间 RPC：

```
task.host  = <managed_host.id>   ← 派单写这个字段
task.status = doing              ← 灯蓝
task.status = done               ← 灯绿
hosts.last_seen                  ← agent 每分钟刷新，决定在不在线
```

派单 API：

```
POST /host-console/api/tag     {taskId, capability, on:true}   能力标签，否则进「未匹配」池派不出
POST /host-console/api/assign  {taskId, hostId}                写 task.host
POST /host-console/api/probe   {}                              只读 SSH 探活，写回 agents 字段
GET  /host-console/api/overview                                主机 + 任务 + 待派队列（15s 缓存）
```

两道守卫：必须带 `x-kanban-console: 1`；带 `Origin` 时 host 必须与请求一致。

---

## 7. 代码改动：projectScope

### 7.1 新增 `harness-plugin/lib/scope.js`

```js
import { invalid } from './format.js';

let allowed = null; // null = 不限制

export function setScope(list) {
  const keys = Array.isArray(list)
    ? list.map((v) => String(v ?? '').trim()).filter((v) => v !== '')
    : [];
  allowed = keys.length === 0 ? null : new Set(keys);
  return allowed;
}

export function scoped() { return allowed !== null; }
export function allowsKey(key) {
  return allowed === null || allowed.has(String(key ?? ''));
}

function describe() { return allowed === null ? '' : [...allowed].join('、'); }

/** 只拦 key 形态的参数；label 在系统里无法寻址，见 §8 */
export function assertArgument(value) {
  if (allowed === null) return;
  if (typeof value !== 'string' || value === '') return;
  const key = value.trim();
  if (!/^(board-|p-)/u.test(key)) return;
  if (allowsKey(key)) return;
  throw invalid(`这台机器只接了 ${describe()} 的工作，不能操作项目 ${key}。`);
}

export function filterBoards(boards) {
  const list = Array.isArray(boards) ? boards : [];
  return allowed === null ? list : list.filter((b) => allowsKey(b?.key));
}

export function filterTasks(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  return allowed === null ? list : list.filter((t) => allowsKey(t?.board));
}
```

### 7.2 `harness-plugin/lib/tools/common.js` —— 写路径统一入口

```js
import { assertArgument } from '../scope.js';

    async execute(args, exec) {
      // Scope guard: a machine that only receives work must not address another
      // project just because it knows its key.
      assertArgument(args?.project);
      assertArgument(args?.board);
      assertArgument(args?.boardKey);
      return run(args, exec);
    },
```

所有工具都经 `defineKanbanTool`，所以这一处覆盖全部写操作。

### 7.3 `harness-plugin/lib/tools/core.js` —— 三处可见性

```js
import { filterBoards, filterTasks } from '../scope.js';

// kanban_status：统计与项目列表
const boardsAll = filterBoards(snapshot.state.boards);
const tasksAll  = filterTasks(snapshot.state.tasks);

// kanban_projects action=list
const rows = filterBoards(state.boards).map((board) => { … });

// kanban_tasks action=list（先裁剪任务池，不带 board 参数也不漏）
let tasks = filterTasks(state.tasks);
```

### 7.4 `harness-plugin/index.js` —— 启动时安装

```js
import { setScope } from './lib/scope.js';

export function apply(ctx, config) {
  setScope(config.projectScope);   // 必须在任何工具注册之前
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  …
}
```

### 7.5 `kanban-panel/index.js` —— 侧栏面板同款裁剪

```js
const scopeKeys = Array.isArray(config.projectScope)
  ? config.projectScope.map((v) => String(v ?? '').trim()).filter((v) => v !== '')
  : [];
const scope = scopeKeys.length === 0 ? null : new Set(scopeKeys);

const scopedState = (state) => {
  if (scope === null || state === null || typeof state !== 'object') return state;
  const boards = Array.isArray(state.boards) ? state.boards.filter((b) => scope.has(String(b?.key))) : state.boards;
  const tasks  = Array.isArray(state.tasks)  ? state.tasks.filter((t) => scope.has(String(t?.board))) : state.tasks;
  return { ...state, boards, tasks };
};

// overview() 内
const data = buildOverview(scopedState(payload?.state), { generatedAt: … });
```

### 7.6 为什么改动是安全的

- `scope` 为 `null` 时三个 `filter*` 原样返回，`assertArgument` 直接 return → **没配 scope 的机器行为零变化**（本机 desktop 就是这样）。
- 只裁**渲染前的 state 副本**，`mutateState` 内部仍读写完整 state，不会把残缺文档写回看板。

---

## 8. 「只挡 key」到底意味什么

看板里项目有两个标识：

| | 例子 | 用途 |
|---|---|---|
| key | `board-mvrbdjoc-io5jmg` | 唯一寻址，永久不变 |
| label | `xianyu`、`智能云存` | 只用于显示 |

`lib/format.js` 的解析只认 key：

```js
export function findBoard(state, key) {
  const board = state.boards.find((item) => item.key === key);
  if (board === undefined) throw invalid(`项目不存在：${key}`, 'NOT_FOUND');
  return board;
}
```

所以写保护只需要拦 key。实测：

```
kanban_tasks action=list board=智能云存
→ Error: 项目不存在：智能云存

kanban_tasks action=list board=board-mvgn2lg3-9xt9s5
→ Error: 这台机器只接了 board-mvrbdjoc-io5jmg 的工作，不能操作项目 board-mvgn2lg3-9xt9s5。
```

---

## 9. 排错速查

| 现象 | 原因 | 处理 |
|---|---|---|
| `env: node: No such file or directory` | 非交互 SSH 的 PATH 无 `/usr/local/bin` | 命令前 `export PATH=/usr/local/bin:/opt/homebrew/bin:$PATH` |
| 工具报「没有找到看板密码」 | dsh 0.2.1 读不到 credentials `refs` | 改用 `config.password` |
| `YAMLException: end of the stream…` | patch 文件残留 `[]` | 删掉孤立 `[]` 行 |
| 登录 401 | 密码多包了一层引号 | 剥引号后重写 |
| 面板 403 | 缺 `x-kanban-panel: 1`（console 侧是 `x-kanban-console: 1`） | 补请求头 |
| 面板 404 | 插件没进 bundles / 符号链接断了 | 查 `~/.dsh/kanban-panel-boot.log` 有无 `route registered /kanban-panel` |
| 灯黄 | 遥测 agent 没跑 | `launchctl list \| grep kanban` |
| 灯红 | `last_seen > 180s` | 查 agent.log、网络 |
| 派单失败「没有能力标签」 | 任务 labels 缺能力词 | `POST /host-console/api/tag` |
| 改完配置不生效 | profile 只有 `patchReload: startup` 的才需重启 | `kill $(pgrep -f "dsh --profile web")`，launchd 自动拉起 |

---

## 10. 一台新机器的 Checklist

- [ ] `~/dsh-plugins/{kanban,kanban-panel}` 已 rsync
- [ ] `profiles/*/node_modules/@local/*` 符号链接建立，`import` 能解析
- [ ] `package.json` bundles 追加（web: 两个；headless: 一个）
- [ ] `cordis.patch.yml` 两个条目：`baseUrl` / `username` / `password` / `projectScope`
- [ ] `~/.kanban-host/{kanban_host_agent.py,config.json}` + LaunchAgent
- [ ] 重启 dsh，`kanban_status` 只列出 scope 内项目
- [ ] 面板 `/kanban-panel/api/overview` 返回 `projects` 数与 scope 一致
- [ ] 越界 key 被拒（贴一条报错原文）
- [ ] 看板里把该主机「挂入集群」并勾能力标签

---

## 附：mac-79 实装记录（2026-10-29）

对象：mac-79（macOS 15.4.1，用户 `a123`，dsh 0.2.1-rc.2，`~/.local/bin/dsh --profile web`，3080 经 ssh 反向隧道暴露到中转机）。

与 mac-111 的差别只有一处：**这台不用重启**。

| 步骤 | 做法 |
|---|---|
| 代码 | `rsync -az --exclude node_modules --exclude test harness-plugin/ mac-79:~/dsh-plugins/kanban/`（kanban-panel 同理） |
| 解析 | 手建符号链接到 `~/.dsh/profiles/{web,headless}/node_modules/@local/`（这台没有 pnpm） |
| 生效 | **不重启**：`web` profile 的 `cordis.patch.yml` 里写一条 `- insert:` 同时装入 `kanban` 与 `kanban-panel`，`patchReload: live` 会立即重组。`bundles` 里**不要**再写这两个包，避免同 id 两处声明 |
| 凭据 | 这台 dsh 读不到 `refs:`，只能在 patch 里写 `password`（文件 0600） |
| 作用域 | `projectScope: [board-mvowjv8w-1chnbv]`（mac-79 只做 `rea`）；两个插件条目都要写 |
| 遥测 | `~/.kanban-host/` + `com.kanban.host-agent`（launchd，pid 在 `launchctl list` 里）已在跑，灯直接是绿 |

验证（都在 mac-79 本机执行，不需要前端）：

```
# 1. 模块解析
cd ~/.dsh/profiles/web && node --input-type=module -e 'import("@local/kanban").then(m=>console.log(Object.keys(m).slice(0,4)))'
# 2. 看板登录（用 patch 里的密码）
#    → login: admin | version: 663 | boards: 11 | tasks: 37
# 3. 客户端图（伪造 v1 cookie 读 index.html 的 __DSH_BOOT__）
#    → entries: 71 | kanban rows: [('@local/kanban-panel', 'c25fb37e307c')]
# 4. bundle 真的被服务（single-resource URL 会 404，必须用 combo URL）
#    → @local/kanban-panel/client.js&rev=c25fb37e307c -> 28779 bytes（含 sidebar.panellist）
```

主控台侧（本机）：`/host-console/api/overview` 里 mac-79 = `cluster:true / online / capabilities:[build,rea] / load 36`，
`agents` 有 `Intel Iris Plus Graphics 655`；`tasks: 0`（还没给它派单，所以灯是**待命绿**）。

作用域实测（mac-79 本机，改完 `projectScope` 后热生效，无需重启）：

```
面板路由 /kanban-panel/api/overview  → totals {projects:1, tasks:1, done:1}
                                       projects [('rea','board-mvowjv8w-1chnbv',{done:1})]
工具作用域 lib/scope.js             → visible boards ['rea']；visible tasks 1 of 37
                                       assertArgument('board-mvowjv8w-1chnbv') → 允许
                                       assertArgument('board-mvgn2lg3-9xt9s5') → 拒绝
```

面板与工具是两套独立的作用域实现（`kanban-panel/index.js` 里的 `scopedState` 与 `lib/scope.js`），
两边都验过才算装好。

两个提醒：

1. mac-79 的 `password` 是**明文**写在它的 profile patch 里（0600）。想更干净，可以把密码换成 `passwordRef`
   并在那台机器的 `~/.dsh/.credentials.yaml` 里放 `refs.KANBAN_PASSWORD`（0.2.1 的解析行为要先验证）。
2. 单资源 URL `/plugins/<pkg>/client.js` 在这套 Host 上恒 404，排查时用 `index.html` 里的 combo URL。
