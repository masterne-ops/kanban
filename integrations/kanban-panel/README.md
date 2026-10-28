# @local/kanban-panel — 侧栏「看板」面板

DeepSeek Harness 的客户端插件（双面包）：Host 面只做一件事——把看板快照读成一个只读的 JSON 视图；
浏览器面把它画成**左侧栏导航里的一行「看板」**（点开是整块看板的项目卡片页），并在右侧栏额外给一个同名 tab。

## 为什么不从浏览器直接调看板

看板服务器是另一个源（`https://47.96.225.65/kanban`），没有 CORS 策略，会话在 Host 的 cookie 里。浏览器直接 `fetch` 会被同源策略挡住，所以面板走 Host 路由代理：凭据、登录、cookie 全都不进浏览器。

## 结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 面：`apply()` 在 `ctx.inject(['webServer'])` 里注册一个 prefix 路由 |
| `lib/api.js` | 最小看板客户端：登录一次、`GET /api/state`、401 重登一次；没有写路径 |
| `lib/overview.js` | 纯函数：快照 → 面板读模型（按项目分组、状态计数、逾期标记） |
| `lib/client.js` | **手写**的浏览器 bundle（loader 格式），不加构建步骤 |
| `cordis.patch.yml` | bundle patch：插入 `kanban-panel` 一行，带 baseUrl / 凭据引用 / 缓存 |
| `test/panel.mjs` | 离线门禁：manifest、读模型、bundle 注册、路由守卫与错误映射 |
| `test/live.mjs` | 联网检查：真凭据 → 登录 → 读快照 → 读模型（不打印密码） |
| `test/browser-check.mjs` | 真浏览器检查：签会话 cookie → CDP 驱动 GUI → 断言面板与工作区标记 |

## 路由契约

```
GET /kanban-panel/api/overview     # 面板数据
GET /kanban-panel/api/health       # 存活检查，不访问看板
```

两道便宜的守卫：请求必须带 `x-kanban-panel: 1`（跨站请求加不上这个头，本路由也从不回 CORS 预检），带 `Origin` 时它的 host 必须等于请求的 `Host`。响应一律 `cache-control: no-store`。

失败映射：`CONFIG` / `AUTH_FAILED` → 503，其它 → 502；错误体只带机器码和一句中文说明，绝不带密码。

## 浏览器 bundle 为什么能脱离 app 构建

DSH 的客户端插件不是「必须用 app 的 tsdown 才能产出」的产物。loader 只要一个这样的文件：

```js
window.__ModuleLoader__.load({ id: "<包名>", factory: (require) => { ...; return module.exports; } });
```

- `id` 必须是包名（`<包名>/client` 会被归一成包名），Host 按 `dsh.client` + `exports["./client"]` 找到这个文件并从 `/plugins` 提供。
- factory 里 `require(...)` 只能命中 shell 的 seed 表：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。非 seed 依赖要写进 `dsh.client.external` 并由对应包供给。
- 副作用（这里指注入 `<style>`）放在 factory 闭包里，materialize 时才跑。

所以本包的 `lib/client.js` 是手写的 ESM，没有构建步骤；`test/panel.mjs` 用一个假的 `__ModuleLoader__` + 假 React 直接跑它，注册漂移会在测试里炸，而不是在 GUI 里。

## 注册了什么

主入口（左侧栏）：

1. `ctx.slots.register({ name: 'main', key: 'kanban', locale, inject: () => ({ t }) }, KanbanPage)` —
   `main` 是根作用域的 keyed 槽，选中 `kanban` 时整页替换会话列。
2. `ctx.slots.register({ name: 'sidebar.panellist', id: 'kanban', order: 20, locale, label }, KanbanIcon)` —
   导航里的一行（图标 + 标题），点击由 shell 调 `ctx.layout.selectPanel('kanban')`。
   `id` 必须等于 `main` 的 `key`，否则选中会抛。

第二入口（右侧栏）：

3. `ctx.sidebarRightTabs.register({ id: <包名>, kind: 'kanban', priority: 'extension', title, guide })` — 页面型 tab，guide 卡片是它的入口。
4. `ctx.slots.register({ name: 'sidebar.right.pane.tab', key: <包名> }, KanbanPanel)` — tab 本体。

两个入口共用同一个 `useOverview()` 读模型：项目按看板顺序，任务 doing → todo → done（按截止日），逾期红点/红 chip。
60 秒自动刷新，也可以手点刷新。文案走 `ctx.locale`（`kanbanPanel` 命名空间，zh/en）。

## 工作区标记

看板项目 = 同路径的工作区（L1 同步建的）。`ui-workspace` 没有工作区行的扩展位，
所以标记只用它唯一的稳定钩子 `data-row-key="workspace:<id>"`，由插件写一段 CSS：

```
[data-row-key="workspace:<id>"]            → 左侧 2px 蓝/红条
[data-row-key="workspace:<id>"]::after     → "看板" / "看板 逾期 N"
```

- id 来自 `ctx.get('uiWorkspace').workspaces.list`（path → workspaceId），Host 读模型里的
  `workspaceId` 是兜底；
- 不改数据、不改工作区名字、不动 DOM；属性改名则标记静默失效，不会报错；
- 工作区列表比插件晚就绪：启动后 1s 重绘一次、20s 后停止，并订阅列表变化。

项目卡片上的 **新建会话** 调 `ctx.uiWorkspace.startSession(workspaceId)`，在该项目的工作区里开会话。

## 装进 profile

```json
// ~/.dsh/profiles/desktop/package.json
"dsh": { "profile": { "bundles": [ ..., "@local/kanban-panel" ] } },
"dependencies": { "@local/kanban-panel": "link:/Users/cory/Documents/aitool/kanban/v0/integrations/kanban-panel" }
```

然后在该目录 `pnpm install`（离线即可，link 依赖不下载）。客户端包的 `dsh.client` 元数据在 Host 启动时扫描并缓存，**改完 package.json 要重启 Host**（或在 设置 → 插件 里把这一项关掉再打开，走 plugin-manager 的发布路径）。

## 验证

```bash
node test/panel.mjs                 # 离线门禁（12 项）
node test/live.mjs                  # 联网：真凭据读一次快照
curl -s -H 'x-kanban-panel: 1' http://127.0.0.1:54499/kanban-panel/api/overview | head -c 300
```

激活过程会写 `$DSH_HOME/kanban-panel-boot.log`（`debug: true` 时），用来区分「路由没注册」和「被连接网关挡了」——两者从 HTTP 看都是 404。

## 已知边界

- 只读。写操作仍走工具插件（`kanban_tasks` 等）。
- 面板不认识「当前会话属于哪个项目」：它展示整块看板，不做高亮。要做得让客户端拿到 sessionId 再传给 Host。
- 路由本身没有身份校验，靠自定义头 + 同源检查挡住跨站读取；它只监听 loopback。
