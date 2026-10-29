# @local/session-hub — 近期会话

左侧导航「近期」：**跨全部工作区**的会话列表，按最后活动时间倒序，置顶的排最前。
纯客户端插件（没有 Host 路由、没有网络请求），数据来自客户端已经持有的两个控制器。

## 为什么需要它

左栏会把会话按工作区分组，每个工作区默认只露 5 条，其余藏在「显示更多」里。
10 个项目之后，找一个上周的会话要先展开、再逐段翻。这个面板把全量会话摊平，
按时间排一次。

置顶本身是 DSH 内置能力（会话行悬停的图钉、或行内「…」菜单里的「置顶会话」）——
但它在分组视图里不显眼，这里给每行一个常驻的「置顶 / 取消置顶」按钮。

## 数据与动作

| 来源 | 用途 |
|---|---|
| `ctx.uiWorkspace.sessions.list` | `{ids, byId}`；按 `updatedAt` 排序，跳过 `blank` |
| `ctx.uiWorkspace.workspaces.list` | `{items, pinnedSessionIds, archivedSessionIds}`；工作区名、置顶集合、归档过滤 |
| `ctx.uiWorkspace.openSession(id)` | 点击一行直接打开 |
| `ctx.uiWorkspace.pinSession(id)` / `unpinSession(id)` | 行内按钮，走官方置顶通道（可持久化） |

排序规则：置顶区（按置顶顺序）→ 其余按 `updatedAt` 倒序，最多 40 条，超出提示还剩多少。
归档会话与空的「新会话」行不出现。工作区按 `sessionIds` 反查，未归属的显示为空。

## 注册

- `main` keyed 槽（`key: recent`）→ 页面；
- `sidebar.panellist` 行 `id: recent`、`order: 5`（排在「插件」「自动化任务」之前，看板 20、主机 30 之后）。

## 测试

```bash
node test/hub.mjs            # 5 项：注册位、排序/过滤、置顶与打开回调、空态
node test/browser-check.mjs --gui <端口> --cdp 9337 --shot /tmp/recent.png
```

`browser-check.mjs` 用 profile 的 `browser-session` secret 现签 cookie，CDP 断言：
左侧有「近期」行、页面 `[data-session-hub]`、会话行数、工作区名、异常为空。

## 已知边界

- 没有搜索框（跨工作区搜索在 DSH 的搜索按钮里）；
- 不显示会话的分支/子代理关系；
- 行内没有重命名/归档——那些仍在原生「…」菜单里。
