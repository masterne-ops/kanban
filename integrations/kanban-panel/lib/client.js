window.__ModuleLoader__.load({
	id: "@local/kanban-panel",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");

		//#region contract
		/** This implementation's identity in the right-sidebar tab system. */
		const PANEL_ID = "@local/kanban-panel";

		/** The right-sidebar tab kind: one page tab per pane. */
		const PANEL_KIND = "kanban";

		/** The left-sidebar panel entry id, and the `main` slot key it selects. */
		const VIEW_ID = "kanban";

		/** Copy namespace. */
		const NS = "kanbanPanel";

		/** The Host route this bundle reads. Fixed: a served bundle reads no config. */
		const OVERVIEW_URL = "/kanban-panel/api/overview";

		/** Background refresh cadence while a view is mounted. */
		const REFRESH_MS = 60_000;

		/** Rows one project may render in the sidebar tab before the list says how many it clipped. */
		const VISIBLE_TASKS = 20;

		/** Rows one project card renders on the full page. */
		const PAGE_TASKS = 40;
		//#endregion

		//#region dictionaries
		const zh = {
			"panel": "看板",
			"page.title": "看板",
			"page.subtitle": "项目与任务进度",
			"guide.title": "看板",
			"guide.description": "项目与任务进度",
			"action.refresh": "刷新",
			"action.busy": "刷新中",
			"state.loading": "读取中…",
			"state.refreshing": "刷新中…",
			"state.updated": "更新于",
			"state.cached": "（缓存）",
			"state.empty": "看板里还没有项目",
			"task.empty": "这个项目还没有任务",
			"task.more": "还有 {count} 条未显示",
			"chip.doing": "进行 {count}",
			"chip.todo": "待办 {count}",
			"chip.overdue": "逾期 {count}",
			"chip.done": "完成 {count}",
			"meta.projects": "{count} 个项目",
			"error.prefix": "读不到看板：",
			"error.hint": "面板由 Host 代理访问看板；请确认看板地址与 KANBAN_PASSWORD 凭据可用。",
			"foot": "只读 · 由 Host 代理读取",
			"ws.chip": "看板",
			"ws.chip.overdue": "看板 逾期 {count}",
			"card.open": "新建会话",
			"card.noWorkspace": "未建工作区",
		};

		const en = {
			"panel": "Kanban",
			"page.title": "Kanban",
			"page.subtitle": "Projects and task progress",
			"guide.title": "Kanban",
			"guide.description": "Projects and task progress",
			"action.refresh": "Refresh",
			"action.busy": "Refreshing",
			"state.loading": "Loading…",
			"state.refreshing": "Refreshing…",
			"state.updated": "Updated",
			"state.cached": " (cached)",
			"state.empty": "No projects yet",
			"task.empty": "No tasks in this project",
			"task.more": "{count} more not shown",
			"chip.doing": "Doing {count}",
			"chip.todo": "Todo {count}",
			"chip.overdue": "Overdue {count}",
			"chip.done": "Done {count}",
			"meta.projects": "{count} projects",
			"error.prefix": "Kanban is unreachable: ",
			"error.hint": "The panel reads Kanban through the Host; check the address and the KANBAN_PASSWORD credential.",
			"foot": "Read-only · read by the Host",
			"ws.chip": "Kanban",
			"ws.chip.overdue": "Kanban {count} overdue",
			"card.open": "New session",
			"card.noWorkspace": "No workspace",
		};

		/**
		 * Fill `{name}` placeholders in one string.
		 * @param template - the string with placeholders.
		 * @param values - replacement values.
		 * @returns the filled string.
		 */
		function fill(template, values) {
			return template.replace(/\{(\w+)\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])));
		}
		//#endregion

		//#region styles
		/** Element id guarding one stylesheet per document. */
		const STYLE_ID = "kanban-panel-style";

		const CSS = [
			".kbp{box-sizing:border-box;display:flex;flex-direction:column;height:100%;min-height:0;overflow:auto;padding:12px 12px 18px;gap:10px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary,inherit)}",
			".kbp-head{display:flex;align-items:center;gap:8px}",
			".kbp-title{font-size:13px;font-weight:600;letter-spacing:.02em}",
			".kbp-counts{display:flex;align-items:center;gap:6px;margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".kbp-refresh{appearance:none;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent;color:var(--dsw-alias-label-secondary,inherit);border-radius:8px;padding:2px 9px;font:inherit;font-size:11px;cursor:pointer}",
			".kbp-refresh:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".kbp-refresh:disabled{opacity:.5;cursor:default}",
			".kbp-status{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);min-height:16px}",
			".kbp-error{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:var(--dsw-alias-bg-layer-1,transparent);font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}",
			".kbp-list{display:flex;flex-direction:column;gap:2px;min-height:0}",
			".kbp-project{display:flex;flex-direction:column;gap:2px}",
			".kbp-project-head{display:flex;align-items:center;gap:8px;width:100%;appearance:none;background:transparent;border:0;border-radius:8px;padding:6px 8px;font:inherit;color:inherit;text-align:left;cursor:pointer}",
			".kbp-project-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".kbp-caret{width:10px;flex:none;color:var(--dsw-alias-label-tertiary,inherit);font-size:10px}",
			".kbp-project-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".kbp-chip{flex:none;font-size:10px;font-variant-numeric:tabular-nums;padding:1px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));color:var(--dsw-alias-label-tertiary,inherit)}",
			".kbp-chip.is-doing{color:var(--dsw-alias-label-primary,inherit)}",
			".kbp-chip.is-overdue{color:#d05353;border-color:rgba(208,83,83,.5)}",
			".kbp-tasks{display:flex;flex-direction:column;gap:1px;margin:0 0 4px;padding:0 0 0 18px;list-style:none}",
			".kbp-task{display:flex;align-items:baseline;gap:7px;padding:3px 8px;border-radius:7px}",
			".kbp-task:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}",
			".kbp-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,currentColor);transform:translateY(-1px)}",
			".kbp-dot.is-doing{background:#4c8bf5}",
			".kbp-dot.is-done{background:#3fa66a}",
			".kbp-dot.is-overdue{background:#d05353}",
			".kbp-task-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}",
			".kbp-task-meta{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".kbp-more{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);padding:2px 8px 2px 21px}",
			".kbp-empty{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);padding:8px}",
			".kbp-foot{font-size:10px;color:var(--dsw-alias-label-tertiary,inherit);padding-top:2px}",
			// full page
			".kbp-page{box-sizing:border-box;display:flex;flex-direction:column;height:100%;min-height:0;overflow:auto;padding:28px 32px 40px;gap:18px;color:var(--dsw-alias-label-primary,inherit)}",
			".kbp-page-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}",
			".kbp-page-title{font-size:19px;font-weight:600;letter-spacing:.01em;margin:0}",
			".kbp-page-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".kbp-page-head .kbp-refresh{margin-left:auto;padding:4px 12px;font-size:12px}",
			".kbp-page-status{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);min-height:16px}",
			".kbp-page-error{max-width:720px;font-size:13px}",
			".kbp-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));align-items:start}",
			".kbp-card{display:flex;flex-direction:column;gap:6px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:12px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1,transparent)}",
			".kbp-card-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}",
			".kbp-card-name{font-size:14px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".kbp-card-path{font-size:10px;color:var(--dsw-alias-label-tertiary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left}",
			".kbp-card .kbp-tasks{padding-left:0}",
			".kbp-card .kbp-task{padding:4px 6px}",
			".kbp-page-foot{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);padding-top:4px}",
			".kbp-card-open{appearance:none;flex:none;margin-left:auto;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent;color:var(--dsw-alias-label-secondary,inherit);border-radius:8px;padding:2px 9px;font:inherit;font-size:11px;cursor:pointer}",
			".kbp-card-open:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".kbp-card-tag{flex:none;font-size:10px;padding:1px 6px;border-radius:999px;border:.5px solid rgba(76,139,245,.45);color:#4c8bf5}",
			".kbp-card-note{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary,inherit)}",
		].join("");

		/**
		 * Install the panel stylesheet once per document.
		 * @param doc - the browser document.
		 */
		function ensureStyles(doc) {
			if (doc === undefined) return;
			const existing = doc.getElementById(STYLE_ID);
			if (existing !== null) {
				// A reloaded bundle must replace its own rules: the element survives the
				// plugin swap, so skipping it would leave the page running stale CSS.
				if (existing.textContent !== CSS) existing.textContent = CSS;
				return;
			}
			const element = doc.createElement("style");
			element.id = STYLE_ID;
			element.textContent = CSS;
			(doc.head ?? doc.documentElement).appendChild(element);
		}
		//#endregion

		//#region data
		/**
		 * Read the panel read model from the Host.
		 * @param signal - abort signal for this attempt.
		 * @returns the parsed response body.
		 */
		async function fetchOverview(signal) {
			const response = await fetch(OVERVIEW_URL, {
				method: "GET",
				headers: {
					accept: "application/json",
					"x-kanban-panel": "1",
				},
				credentials: "same-origin",
				cache: "no-store",
				signal,
			});
			let body = null;
			try {
				body = await response.json();
			} catch {
				body = null;
			}
			if (!response.ok || body?.ok === false) {
				const message = typeof body?.error?.message === "string" ? body.error.message : `HTTP ${response.status}`;
				throw new Error(message);
			}
			return body;
		}

		/** Two-digit clock time for the status line. */
		function clock(at) {
			const date = new Date(at);
			const pad = (value) => String(value).padStart(2, "0");
			return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
		}

		/**
		 * Load the read model once on mount and again on every refresh tick.
		 * @returns the current state and the manual reload trigger.
		 */
		function useOverview() {
			const [state, setState] = React.useState({ status: "loading", data: null, error: "", at: 0 });
			const [tick, setTick] = React.useState(0);
			const reload = React.useCallback(() => {
				setTick((value) => value + 1);
			}, []);

			React.useEffect(() => {
				const controller = new AbortController();
				let current = true;
				setState((previous) => ({
					...previous,
					status: previous.data === null ? "loading" : "refreshing",
					error: "",
				}));
				fetchOverview(controller.signal)
					.then((data) => {
						if (!current) return;
						setState({ status: "ready", data, error: "", at: Date.now() });
					})
					.catch((error) => {
						if (!current || controller.signal.aborted) return;
						setState((previous) => ({
							status: "error",
							data: previous.data,
							error: error instanceof Error ? error.message : String(error),
							at: previous.at,
						}));
					});
				return () => {
					current = false;
					controller.abort();
				};
			}, [tick]);

			React.useEffect(() => {
				const timer = setInterval(reload, REFRESH_MS);
				return () => clearInterval(timer);
			}, [reload]);

			return { state, reload };
		}
		//#endregion

		//#region workspace marks
		/**
		 * Element id of the stylesheet that marks Kanban-owned Workspace rows.
		 *
		 * The Workspace list has no extension seat: its rows are rendered by
		 * `ui-workspace` and expose only `data-row-key="workspace:<id>"`. Marking the
		 * row therefore means writing CSS for those keys — no DOM mutation, no data
		 * change, and if the attribute ever moves the marks simply stop matching.
		 */
		const MARK_STYLE_ID = "kanban-panel-workspace-marks";

		/**
		 * Path → workspace id, read from the client Workspace controller.
		 *
		 * The Host read model also carries `workspaceId` when the Host half can see
		 * the registry; this local index keeps the marks working without it and stays
		 * in step with renames and newly added workspaces.
		 *
		 * @param ctx - client root context.
		 * @returns {Map<string, string>} canonical path to workspace id.
		 */
		function workspaceIndex(ctx) {
			const service = typeof ctx.get === "function" ? ctx.get("uiWorkspace") : undefined;
			const snapshot = service?.workspaces?.list?.getSnapshot?.();
			const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
			const index = new Map();
			for (const item of items) {
				if (typeof item?.path === "string" && typeof item?.workspaceId === "string") index.set(item.path, item.workspaceId);
			}
			return index;
		}

		/**
		 * One CSS rule set per Kanban-owned workspace.
		 * @param doc - the browser document.
		 * @param data - the read model from the Host.
		 * @param t - translate function.
		 * @param index - path to workspace id.
		 */
		function renderWorkspaceMarks(doc, data, t, index) {
			if (doc === undefined) return;
			let element = doc.getElementById(MARK_STYLE_ID);
			if (element === null) {
				element = doc.createElement("style");
				element.id = MARK_STYLE_ID;
				(doc.head ?? doc.documentElement).appendChild(element);
			}
			const rules = [];
			for (const project of data?.projects ?? []) {
				const fromHost = typeof project.workspaceId === "string" ? project.workspaceId : "";
				const id = fromHost !== "" ? fromHost : (index?.get(project.path) ?? "");
				if (id === "") continue;
				const key = `[data-row-key="workspace:${id.replace(/["\\]/g, "")}"]`;
				const overdue = project.overdue > 0;
				const label = overdue ? fill(t("ws.chip.overdue"), { count: project.overdue }) : t("ws.chip");
				rules.push(`${key}{box-shadow:inset 2px 0 0 0 ${overdue ? "rgba(208,83,83,.55)" : "rgba(76,139,245,.55)"};}`);
				rules.push(
					`${key}::after{content:"${label}";flex:none;margin-left:6px;padding:0 6px;border-radius:999px;` +
					`border:.5px solid ${overdue ? "rgba(208,83,83,.5)" : "rgba(76,139,245,.45)"};` +
					`color:${overdue ? "#d05353" : "#4c8bf5"};font-size:10px;line-height:16px;white-space:nowrap;}`,
				);
			}
			element.textContent = rules.join("\n");
		}

		/**
		 * Keep the marks in step with the board, independent of whether a panel is open.
		 * @param ctx - client root context.
		 * @param translate - translate function.
		 * @returns disposer.
		 */
		function startWorkspaceMarks(ctx, translate) {
			if (typeof document === "undefined") return () => {};
			let stopped = false;
			let latest;
			let controller;
			/** Repaint from the last read model and the current workspace list. */
			const paint = () => {
				if (stopped || latest === undefined) return;
				renderWorkspaceMarks(document, latest, translate, workspaceIndex(ctx));
			};
			/** Read the board once; keep the previous marks when it is unreachable. */
			const load = () => {
				controller = new AbortController();
				fetchOverview(controller.signal)
					.then((data) => {
						latest = data;
						paint();
					})
					.catch(() => {});
			};
			load();
			const timer = setInterval(load, REFRESH_MS);

			// The Workspace controller fills its list after boot, so repaint for a
			// while after mount instead of waiting a whole refresh for the marks.
			const repaint = setInterval(paint, 1_000);
			const settle = setTimeout(() => clearInterval(repaint), 20_000);
			const service = typeof ctx.get === "function" ? ctx.get("uiWorkspace") : undefined;
			const unsubscribe = service?.workspaces?.list?.subscribe?.(() => paint());

			return () => {
				stopped = true;
				clearInterval(timer);
				clearInterval(repaint);
				clearTimeout(settle);
				unsubscribe?.();
				controller?.abort();
			};
		}
		//#endregion

		//#region components
		/** One task row: status dot, title, and the assignee or due date when present. */
		function TaskRow({ task }) {
			const dotClass = `kbp-dot is-${task.overdue ? "overdue" : task.status}`;
			const meta = [task.assignee === "" ? "" : `@${task.assignee}`, task.due].filter((part) => part !== "").join(" · ");
			return React.createElement(
				"li",
				{ className: "kbp-task", title: `#${task.no} ${task.title}` },
				React.createElement("span", { className: dotClass, "aria-hidden": "true" }),
				React.createElement("span", { className: "kbp-task-title" }, task.title),
				meta === "" ? null : React.createElement("span", { className: "kbp-task-meta" }, meta),
			);
		}

		/** The four count chips one project carries. */
		function CountChips({ project, t }) {
			return React.createElement(
				React.Fragment,
				null,
				project.counts.doing > 0
					? React.createElement("span", { className: "kbp-chip is-doing" }, fill(t("chip.doing"), { count: project.counts.doing }))
					: null,
				project.counts.todo > 0
					? React.createElement("span", { className: "kbp-chip" }, fill(t("chip.todo"), { count: project.counts.todo }))
					: null,
				project.overdue > 0
					? React.createElement("span", { className: "kbp-chip is-overdue" }, fill(t("chip.overdue"), { count: project.overdue }))
					: null,
				project.counts.done > 0
					? React.createElement("span", { className: "kbp-chip" }, fill(t("chip.done"), { count: project.counts.done }))
					: null,
			);
		}

		/** One project in the sidebar tab: an expandable header with its counts. */
		function ProjectRow({ project, open, onToggle, t }) {
			const visible = open ? project.tasks.slice(0, VISIBLE_TASKS) : [];
			const hidden = project.tasks.length - visible.length;
			return React.createElement(
				"div",
				{ className: "kbp-project", "data-kanban-project": project.key },
				React.createElement(
					"button",
					{ type: "button", className: "kbp-project-head", "aria-expanded": open, onClick: onToggle },
					React.createElement("span", { className: "kbp-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
					React.createElement("span", { className: "kbp-project-name" }, project.label),
					React.createElement(CountChips, { project, t }),
				),
				open
					? React.createElement(
						"ul",
						{ className: "kbp-tasks" },
						visible.length === 0
							? React.createElement("li", { className: "kbp-empty" }, t("task.empty"))
							: visible.map((task) => React.createElement(TaskRow, { key: task.id, task })),
					)
					: null,
				open && hidden > 0
					? React.createElement("div", { className: "kbp-more" }, fill(t("task.more"), { count: hidden }))
					: null,
			);
		}

		/** The shared status line and error block, so both views say the same thing. */
		function StatusLines({ state, t }) {
			const statusText = state.status === "loading"
				? t("state.loading")
				: state.status === "refreshing"
					? t("state.refreshing")
					: state.status === "error"
						? ""
						: `${t("state.updated")} ${clock(state.at)}${state.data?.cached === true ? t("state.cached") : ""}`;
			return React.createElement(
				React.Fragment,
				null,
				statusText === "" ? null : React.createElement("div", { className: "kbp-status kbp-page-status" }, statusText),
				state.error === ""
					? null
					: React.createElement(
						"div",
						{ className: "kbp-error kbp-page-error" },
						React.createElement("span", null, `${t("error.prefix")}${state.error}`),
						React.createElement("span", null, t("error.hint")),
					),
			);
		}

		/**
		 * The right-sidebar tab body: totals, status, and the project list.
		 *
		 * Slot props and tab information are ignored on purpose: the panel shows
		 * process-wide Kanban data, not something scoped to one tab occurrence.
		 */
		function KanbanPanel(props) {
			const t = props.t;
			const { state, reload } = useOverview();
			const [open, setOpen] = React.useState({});
			const toggle = React.useCallback((key) => {
				setOpen((previous) => ({ ...previous, [key]: !previous[key] }));
			}, []);

			const data = state.data;
			const totals = data?.totals;
			const busy = state.status === "loading" || state.status === "refreshing";
			const counts = totals === undefined
				? ""
				: [
					fill(t("meta.projects"), { count: totals.projects }),
					fill(t("chip.doing"), { count: totals.doing }),
					fill(t("chip.todo"), { count: totals.todo }),
				].join(" · ");

			return React.createElement(
				"div",
				{ className: "kbp", "data-kanban-panel": true },
				React.createElement(
					"div",
					{ className: "kbp-head" },
					React.createElement("span", { className: "kbp-title" }, t("panel")),
					React.createElement("span", { className: "kbp-counts" }, counts),
					React.createElement(
						"button",
						{ type: "button", className: "kbp-refresh", onClick: reload, disabled: busy },
						busy ? t("action.busy") : t("action.refresh"),
					),
				),
				React.createElement(StatusLines, { state, t }),
				data === null
					? null
					: data.projects.length === 0
						? React.createElement("div", { className: "kbp-empty" }, t("state.empty"))
						: React.createElement(
							"div",
							{ className: "kbp-list" },
							data.projects.map((project) => React.createElement(ProjectRow, {
								key: project.key,
								project,
								open: open[project.key] === true,
								onToggle: () => toggle(project.key),
								t,
							})),
						),
				React.createElement("div", { className: "kbp-foot" }, t("foot")),
			);
		}

		/** One project card on the full page: every task it carries, up to PAGE_TASKS. */
		function ProjectCard({ project, t, onOpenWorkspace, workspaceId }) {
			const visible = project.tasks.slice(0, PAGE_TASKS);
			const hidden = project.tasks.length - visible.length;
			return React.createElement(
				"section",
				{ className: "kbp-card", "data-kanban-card": project.key },
				React.createElement(
					"div",
					{ className: "kbp-card-head" },
					React.createElement("span", { className: "kbp-card-name" }, project.label),
					React.createElement(CountChips, { project, t }),
					React.createElement("span", { className: "kbp-card-tag" }, t("ws.chip")),
					workspaceId !== ""
						? React.createElement(
							"button",
							{ type: "button", className: "kbp-card-open", onClick: () => onOpenWorkspace?.(workspaceId) },
							t("card.open"),
						)
						: React.createElement("span", { className: "kbp-card-note" }, t("card.noWorkspace")),
				),
				project.path === "" ? null : React.createElement("div", { className: "kbp-card-path" }, project.path),
				visible.length === 0
					? React.createElement("div", { className: "kbp-empty" }, t("task.empty"))
					: React.createElement(
						"ul",
						{ className: "kbp-tasks" },
						visible.map((task) => React.createElement(TaskRow, { key: task.id, task })),
					),
				hidden > 0 ? React.createElement("div", { className: "kbp-more" }, fill(t("task.more"), { count: hidden })) : null,
			);
		}

		/**
		 * The full-page view behind the left-sidebar 「看板」 row.
		 *
		 * Same read model as the tab, laid out as project cards so the whole board is
		 * visible at once. Selecting the row is the shell's job; this component only
		 * renders.
		 */
		function KanbanPage(props) {
			const t = props.t;
			const { state, reload } = useOverview();
			const data = state.data;
			const totals = data?.totals;
			const busy = state.status === "loading" || state.status === "refreshing";
			const subtitle = totals === undefined
				? ""
				: [
					fill(t("meta.projects"), { count: totals.projects }),
					fill(t("chip.doing"), { count: totals.doing }),
					fill(t("chip.todo"), { count: totals.todo }),
					totals.overdue > 0 ? fill(t("chip.overdue"), { count: totals.overdue }) : "",
					fill(t("chip.done"), { count: totals.done }),
				].filter((part) => part !== "").join(" · ");

			return React.createElement(
				"div",
				{ className: "kbp-page", "data-kanban-page": true },
				React.createElement(
					"div",
					{ className: "kbp-page-head" },
					React.createElement("h1", { className: "kbp-page-title" }, t("page.title")),
					React.createElement("span", { className: "kbp-page-sub" }, subtitle),
					React.createElement(
						"button",
						{ type: "button", className: "kbp-refresh", onClick: reload, disabled: busy },
						busy ? t("action.busy") : t("action.refresh"),
					),
				),
				React.createElement(StatusLines, { state, t }),
				data === null
					? null
					: data.projects.length === 0
						? React.createElement("div", { className: "kbp-empty" }, t("state.empty"))
						: React.createElement(
							"div",
							{ className: "kbp-grid" },
							data.projects.map((project) => React.createElement(ProjectCard, {
								key: project.key,
								project,
								t,
								onOpenWorkspace: props.onOpenWorkspace,
								workspaceId: props.workspaceIdFor?.(project.path) || (project.workspaceId ?? ''),
							})),
						),
				React.createElement("div", { className: "kbp-page-foot" }, t("foot")),
			);
		}

		/** The left-sidebar row glyph: three board columns on `currentColor`. */
		function KanbanIcon({ size = 16 }) {
			const stroke = { stroke: "currentColor", strokeWidth: 1.1, fill: "none" };
			return React.createElement(
				"svg",
				{ width: size, height: size, viewBox: "0 0 16 16", "aria-hidden": "true", focusable: "false" },
				React.createElement("rect", { x: 2, y: 2.75, width: 3, height: 10.5, rx: 1, ...stroke }),
				React.createElement("rect", { x: 6.5, y: 2.75, width: 3, height: 7, rx: 1, ...stroke }),
				React.createElement("rect", { x: 11, y: 2.75, width: 3, height: 8.5, rx: 1, ...stroke }),
			);
		}
		//#endregion

		//#region plugin
		/** Browser services this bundle needs before it can register anything. */
		const inject = ["slots", "locale", "sidebarRightTabs"];

		/**
		 * Client plugin body: install styles, register the left-sidebar panel, and
		 * keep the right-sidebar tab as a second door to the same read model.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			ensureStyles(typeof document === "undefined" ? undefined : document);

			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "kanban-panel: dictionaries");
			const t = ctx.locale.bind(NS);

			/** Start a session in the workspace a board owns. */
			const onOpenWorkspace = (workspaceId) => {
				const service = typeof ctx.get === "function" ? ctx.get("uiWorkspace") : undefined;
				service?.startSession?.(workspaceId);
			};

			ctx.effect(() => startWorkspaceMarks(ctx, t), "kanban-panel: workspace marks");

			// Left sidebar: a panel row next to Plugins / Automation tasks, whose page
			// replaces the conversation column while selected.
			ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: VIEW_ID,
				locale: NS,
				inject: () => ({
					t,
					onOpenWorkspace,
					workspaceIdFor: (path) => workspaceIndex(ctx).get(path) ?? "",
				}),
			}, KanbanPage)), "kanban-panel: main page");

			ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist",
				id: VIEW_ID,
				order: 20,
				locale: NS,
				label: () => t("panel"),
			}, KanbanIcon)), "kanban-panel: sidebar row");

			// Right sidebar: the same data as a tab, reachable from the guide.
			ctx.effect(() => ctx.sidebarRightTabs.register({
				id: PANEL_ID,
				kind: PANEL_KIND,
				priority: "extension",
				title: () => t("panel"),
				guide: [
					{
						id: "board",
						order: 60,
						title: () => t("guide.title"),
						description: () => t("guide.description"),
					},
				],
			}), "kanban-panel: tab type");

			ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
				name: "sidebar.right.pane.tab",
				key: PANEL_ID,
				locale: NS,
				inject: () => ({ t }),
			}, KanbanPanel)), "kanban-panel: tab body");
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
