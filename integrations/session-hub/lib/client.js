window.__ModuleLoader__.load({
	id: "@local/session-hub",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");

		//#region contract
		/** Left-sidebar panel id and `main` slot key. */
		const VIEW_ID = "recent";
		/** Copy namespace. */
		const NS = "sessionHub";
		/** Rows shown before the list says how many it clipped. */
		const LIMIT = 40;
		//#endregion

		//#region dictionaries
		const zh = {
			"panel": "近期",
			"page.title": "近期会话",
			"page.hint": "跨全部工作区，按最后活动时间排序；置顶的排在最前。",
			"label.pinned": "置顶",
			"label.recent": "最近",
			"label.empty": "还没有会话。",
			"label.none": "暂无",
			"label.unnamed": "未命名",
			"action.pin": "置顶",
			"action.unpin": "取消置顶",
			"action.open": "打开",
			"label.running": "运行中",
			"label.more": "还有 {count} 条更早的会话",
			"label.workspaces": "{count} 个工作区",
			"label.total": "{count} 个会话",
			"foot": "点击任意一行直接打开会话；置顶只影响排序，不会移动会话本身。",
			"error.pin": "置顶失败，请重试。",
		};

		const en = {
			"panel": "Recent",
			"page.title": "Recent sessions",
			"page.hint": "Across every workspace, newest activity first; pinned sessions lead.",
			"label.pinned": "Pinned",
			"label.recent": "Recent",
			"label.empty": "No sessions yet.",
			"label.none": "none",
			"label.unnamed": "Untitled",
			"action.pin": "Pin",
			"action.unpin": "Unpin",
			"action.open": "Open",
			"label.running": "running",
			"label.more": "{count} older sessions",
			"label.workspaces": "{count} workspaces",
			"label.total": "{count} sessions",
			"foot": "Click any row to open it; pinning changes the order only.",
			"error.pin": "Pinning failed, try again.",
		};

		/**
		 * Fill `{name}` placeholders.
		 * @param template - the string.
		 * @param values - replacement values.
		 * @returns the filled string.
		 */
		function fill(template, values) {
			return template.replace(/\{(\w+)\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])));
		}
		//#endregion

		//#region styles
		const STYLE_ID = "session-hub-style";
		const CSS = [
			".shb{box-sizing:border-box;display:flex;flex-direction:column;gap:14px;height:100%;min-height:0;overflow:auto;padding:24px 28px 40px;color:var(--dsw-alias-label-primary,inherit)}",
			".shb-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}",
			".shb-title{font-size:19px;font-weight:600;margin:0}",
			".shb-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".shb-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".shb-section{display:flex;flex-direction:column;gap:2px}",
			".shb-section-title{font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,inherit);padding:0 2px 4px}",
			".shb-row{display:flex;align-items:center;gap:10px;width:100%;appearance:none;border:0;background:transparent;border-radius:9px;padding:8px 10px;font:inherit;color:inherit;text-align:left;cursor:pointer}",
			".shb-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}",
			".shb-dot{flex:none;width:7px;height:7px;border-radius:50%;background:transparent}",
			".shb-dot.is-running{background:#3fa66a}",
			".shb-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}",
			".shb-where{flex:none;max-width:32%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".shb-when{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".shb-pin{flex:none;appearance:none;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent;color:var(--dsw-alias-label-tertiary,inherit);border-radius:7px;padding:1px 7px;font:inherit;font-size:10px;line-height:16px;cursor:pointer}",
			".shb-pin:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".shb-pin.is-on{border-color:rgba(76,139,245,.5);color:#4c8bf5}",
			".shb-empty{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);padding:8px 2px}",
			".shb-error{font-size:12px;color:#d05353}",
			".shb-foot{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}",
		].join("");

		/**
		 * Install the stylesheet once per document.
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
		 * Subscribe to one controller store.
		 * @param store - `{getSnapshot, subscribe}`.
		 * @returns the current snapshot, re-rendering on change.
		 */
		function useSnapshot(store) {
			const [snapshot, setSnapshot] = React.useState(() => (typeof store?.getSnapshot === "function" ? store.getSnapshot() : null));
			React.useEffect(() => {
				if (store === undefined || typeof store.getSnapshot !== "function") return undefined;
				setSnapshot(store.getSnapshot());
				if (typeof store.subscribe !== "function") return undefined;
				return store.subscribe(() => setSnapshot(store.getSnapshot()));
			}, [store]);
			return snapshot;
		}

		/**
		 * Relative time, coarse on purpose: this list is about "when did I last touch it".
		 * @param at - epoch milliseconds.
		 * @param now - current epoch milliseconds.
		 * @param t - translate function.
		 * @returns a short label.
		 */
		function relative(at, now, t) {
			const delta = Math.max(0, now - at);
			const minutes = Math.floor(delta / 60_000);
			if (minutes < 1) return "now";
			if (minutes < 60) return `${minutes}m`;
			const hours = Math.floor(minutes / 60);
			if (hours < 24) return `${hours}h`;
			const days = Math.floor(hours / 24);
			if (days < 30) return `${days}d`;
			return new Date(at).toISOString().slice(0, 10);
		}

		/**
		 * Build the list from the two client controllers.
		 *
		 * Sessions carry `updatedAt`, `title` and `blank`; workspace attribution comes
		 * from `workspace.sessionIds`, and pin membership from `pinnedSessionIds`.
		 *
		 * @param sessionsSnapshot - `{ids, byId}` of the session controller.
		 * @param workspacesSnapshot - `{items, pinnedSessionIds, archivedSessionIds}`.
		 * @returns `{pinned, recent, workspaces, total, hidden}` rows for the page.
		 */
		function buildList(sessionsSnapshot, workspacesSnapshot) {
			const sessions = sessionsSnapshot ?? {};
			const workspaces = workspacesSnapshot ?? {};
			const byId = sessions.byId ?? {};
			const ids = Array.isArray(sessions.ids) ? sessions.ids : Object.keys(byId);
			const pinnedIds = Array.isArray(workspaces.pinnedSessionIds) ? workspaces.pinnedSessionIds : [];
			const archived = new Set(Array.isArray(workspaces.archivedSessionIds) ? workspaces.archivedSessionIds : []);
			const pinned = new Set(pinnedIds);

			const where = new Map();
			const items = Array.isArray(workspaces.items) ? workspaces.items : [];
			const labels = new Map(items.map((item) => [item.workspaceId, item.title ?? ""]));
			for (const item of items) {
				for (const id of Array.isArray(item.sessionIds) ? item.sessionIds : []) where.set(id, item.workspaceId);
			}

			const rows = [];
			for (const id of ids) {
				const summary = byId[id];
				if (summary === undefined) continue;
				if (summary.blank === true) continue;
				if (archived.has(id)) continue;
				const title = typeof summary.title === "string" && summary.title.trim() !== "" ? summary.title.trim() : "";
				rows.push({
					id,
					title,
					running: summary.running === true,
					updatedAt: Number.isFinite(summary.updatedAt) ? summary.updatedAt : 0,
					workspaceId: where.get(id) ?? "",
					workspace: labels.get(where.get(id) ?? "") ?? "",
				});
			}
			rows.sort((left, right) => right.updatedAt - left.updatedAt);
			const pinnedRows = pinnedIds.map((id) => rows.find((row) => row.id === id)).filter((row) => row !== undefined);
			const recent = rows.filter((row) => !pinned.has(row.id));
			return {
				pinned: pinnedRows,
				recent: recent.slice(0, LIMIT),
				hidden: Math.max(0, recent.length - LIMIT),
				total: rows.length,
				workspaces: new Set(rows.map((row) => row.workspaceId).filter((id) => id !== "")).size,
				pinnedIds: pinned,
			};
		}
		//#endregion

		//#region components
		/** One session row: open on click, pin/unpin without leaving the list. */
		function Row({ row, pinned, t, now, busy, onOpen, onPin }) {
			return React.createElement(
				"div",
				{ className: "shb-row", "data-recent-session": row.id, role: "button", tabIndex: 0,
					onClick: () => onOpen(row.id),
					onKeyDown: (event) => {
						if (event.key === "Enter" || event.key === " ") {
							event.preventDefault();
							onOpen(row.id);
						}
					} },
				React.createElement("span", { className: row.running ? "shb-dot is-running" : "shb-dot", "aria-hidden": "true" }),
				React.createElement("span", { className: "shb-name", title: row.title === "" ? t("label.unnamed") : row.title },
					row.title === "" ? t("label.unnamed") : row.title),
				React.createElement("span", { className: "shb-where", title: row.workspace }, row.workspace),
				React.createElement("span", { className: "shb-when" }, relative(row.updatedAt, now, t)),
				React.createElement(
					"button",
					{
						type: "button",
						className: pinned ? "shb-pin is-on" : "shb-pin",
						disabled: busy,
						onClick: (event) => {
							event.stopPropagation();
							onPin(row.id, pinned);
						},
					},
					pinned ? t("action.unpin") : t("action.pin"),
				),
			);
		}

		/** The page behind the left-sidebar row. */
		function RecentPage(props) {
			const t = props.t;
			const service = props.service;
			const sessions = useSnapshot(service?.sessions?.list);
			const workspaces = useSnapshot(service?.workspaces?.list);
			const [busy, setBusy] = React.useState("");
			const [error, setError] = React.useState("");
			const list = buildList(sessions, workspaces);
			const now = Date.now();

			const open = React.useCallback((id) => {
				try {
					service?.openSession?.(id);
				} catch {
					/* a closed session simply stays closed */
				}
			}, [service]);

			const togglePin = React.useCallback(async (id, pinned) => {
				setBusy(id);
				setError("");
				try {
					if (pinned) await service?.unpinSession?.(id);
					else await service?.pinSession?.(id);
				} catch {
					setError(t("error.pin"));
				} finally {
					setBusy("");
				}
			}, [service, t]);

			const subtitle = list === null
				? ""
				: [
					fill(t("label.total"), { count: list.total }),
					fill(t("label.workspaces"), { count: list.workspaces }),
					list.pinned.size > 0 ? `${t("label.pinned")} ${list.pinned.size}` : "",
				].filter(Boolean).join(" · ");

			return React.createElement(
				"div",
				{ className: "shb", "data-session-hub": true },
				React.createElement(
					"div",
					{ className: "shb-head" },
					React.createElement("h1", { className: "shb-title" }, t("page.title")),
					React.createElement("span", { className: "shb-sub" }, subtitle),
				),
				React.createElement("div", { className: "shb-hint" }, t("page.hint")),
				error === "" ? null : React.createElement("div", { className: "shb-error" }, error),
				list.total === 0
					? React.createElement("div", { className: "shb-empty" }, t("label.empty"))
					: React.createElement(
						React.Fragment,
						null,
						list.pinned.length === 0 ? null : React.createElement(
							"div",
							{ className: "shb-section", "data-recent-pinned": true },
							React.createElement("div", { className: "shb-section-title" }, `${t("label.pinned")} (${list.pinned.length})`),
							list.pinned.map((row) => React.createElement(Row, {
								key: row.id, row, pinned: true, t, now, busy: busy === row.id, onOpen: open, onPin: togglePin,
							})),
						),
						React.createElement(
							"div",
							{ className: "shb-section", "data-recent-list": true },
							React.createElement("div", { className: "shb-section-title" }, t("label.recent")),
							list.recent.length === 0
								? React.createElement("div", { className: "shb-empty" }, t("label.none"))
								: list.recent.map((row) => React.createElement(Row, {
									key: row.id, row, pinned: false, t, now, busy: busy === row.id, onOpen: open, onPin: togglePin,
								})),
						),
						list.hidden > 0 ? React.createElement("div", { className: "shb-empty" }, fill(t("label.more"), { count: list.hidden })) : null,
					),
				React.createElement("div", { className: "shb-foot" }, t("foot")),
			);
		}

		/** The left-sidebar row glyph: a clock. */
		function RecentIcon({ size = 16 }) {
			const stroke = { stroke: "currentColor", strokeWidth: 1.1, fill: "none" };
			return React.createElement(
				"svg",
				{ width: size, height: size, viewBox: "0 0 16 16", "aria-hidden": "true", focusable: "false" },
				React.createElement("circle", { cx: 8, cy: 8, r: 5.6, ...stroke }),
				React.createElement("path", { d: "M8 4.8V8.2L10.4 9.8", stroke: "currentColor", strokeWidth: 1.1, strokeLinecap: "round", fill: "none" }),
			);
		}
		//#endregion

		//#region plugin
		/** Browser services this bundle needs. */
		const inject = ["slots", "locale", "uiWorkspace"];

		/**
		 * Client plugin body.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			ensureStyles(typeof document === "undefined" ? undefined : document);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "session-hub: dictionaries");
			const t = ctx.locale.bind(NS);
			const service = ctx.uiWorkspace;

			ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: VIEW_ID,
				locale: NS,
				inject: () => ({ t, service }),
			}, RecentPage)), "session-hub: main page");

			ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist",
				id: VIEW_ID,
				order: 5,
				locale: NS,
				label: () => t("panel"),
			}, RecentIcon)), "session-hub: sidebar row");
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
