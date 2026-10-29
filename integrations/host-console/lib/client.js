window.__ModuleLoader__.load({
	id: "@local/host-console",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");

		//#region contract
		/** Left-sidebar panel id and `main` slot key. */
		const VIEW_ID = "hosts";
		/** Copy namespace. */
		const NS = "hostConsole";
		/** Same-origin Host routes. */
		const OVERVIEW_URL = "/host-console/api/overview";
		const HOST_URL = "/host-console/api/host";
		const PROBE_URL = "/host-console/api/probe";
		const ASSIGN_URL = "/host-console/api/assign";
		const TAG_URL = "/host-console/api/tag";
		const AGENT_URL = "/host-console/api/agent";
		/** Background refresh. */
		const REFRESH_MS = 30_000;
		//#endregion

		//#region dictionaries
		const zh = {
			"panel": "主机控制台",
			"page.title": "主机控制台",
			"page.hint": "挂入集群的机器才会被派单；默认全部不挂。",
			"action.refresh": "刷新",
			"action.busy": "刷新中",
			"action.probe": "探活",
			"action.probing": "探测中…",
			"action.copy": "复制 SSH",
			"action.copied": "已复制",
			"action.join": "挂入集群",
			"action.leave": "移出集群",
			"action.assign": "指派",
			"action.unassign": "取消指派",
			"action.assignAll": "按建议一键派单",
			"state.loading": "读取中…",
			"state.updated": "更新于",
			"state.empty": "还没有主机，去 Kanban 主机看板接入一台。",
			"label.cluster": "集群",
			"label.online": "在线",
			"label.queued": "待派单",
			"label.unmatched": "无主机可派",
			"label.capabilities": "能力",
			"label.tasks": "进行中的任务",
			"label.noTasks": "暂无任务",
			"label.agents": "探测结果",
			"label.never": "未探测",
			"label.probed": "探测于",
			"label.load": "负载",
			"label.queue": "待派单队列",
			"label.unmatchedList": "这些任务没有主机能接",
			"label.suggest": "建议",
			"label.needs": "需要",
			"label.sshNotReady": "SSH 命令不可执行",
			"lights.open": "打开主机控制台",
			"agent.kind": "云端 agent",
			"agent.id": "agent",
			"agent.quota": "今日 {used}/{limit}",
			"agent.noQuota": "今日 {used} 次",
			"agent.dispatch": "派单",
			"agent.poll": "刷新状态",
			"agent.artifacts": "列产物",
			"agent.download": "取回产物",
			"agent.drop": "回收沙箱",
			"agent.jobs": "云端作业",
			"agent.noJobs": "还没有云端作业",
			"agent.status.submitted": "已提交",
			"agent.status.in_progress": "执行中",
			"agent.status.completed": "已完成",
			"agent.status.failed": "失败",
			"agent.status.cancelled": "已回收",
			"lights.running": "运行中",
			"lights.outside": "未挂入",
			"lights.none": "没有主机",
			"lights.more": "+{count}",
			"lights.off": "未挂入集群",
			"error.prefix": "控制台出错：",
			"label.tagHint": "给任务打能力标签，才会出现建议主机",
			"label.more": "另有 {count} 个任务没有能力标签",
			"foot": "主机写入与派单由 Host 执行；每次操作都会记录在看板上。",
		};

		const en = {
			"panel": "Host console",
			"page.title": "Host console",
			"page.hint": "Only machines joined to the cluster receive work; nothing joins by default.",
			"action.refresh": "Refresh",
			"action.busy": "Refreshing",
			"action.probe": "Probe",
			"action.probing": "Probing…",
			"action.copy": "Copy SSH",
			"action.copied": "Copied",
			"action.join": "Join cluster",
			"action.leave": "Leave cluster",
			"action.assign": "Assign",
			"action.unassign": "Unassign",
			"action.assignAll": "Assign all suggestions",
			"state.loading": "Loading…",
			"state.updated": "Updated",
			"state.empty": "No hosts yet — add one from the Kanban host board.",
			"label.cluster": "cluster",
			"label.online": "online",
			"label.queued": "queued",
			"label.unmatched": "unroutable",
			"label.capabilities": "Capabilities",
			"label.tasks": "Running tasks",
			"label.noTasks": "No tasks",
			"label.agents": "Probe",
			"label.never": "never probed",
			"label.probed": "probed",
			"label.load": "Load",
			"label.queue": "Dispatch queue",
			"label.unmatchedList": "These tasks have no eligible machine",
			"label.suggest": "suggests",
			"label.needs": "needs",
			"label.sshNotReady": "SSH command not executable",
			"lights.open": "Open the host console",
			"agent.kind": "Cloud agent",
			"agent.id": "agent",
			"agent.quota": "today {used}/{limit}",
			"agent.noQuota": "today {used}",
			"agent.dispatch": "Dispatch",
			"agent.poll": "Refresh",
			"agent.artifacts": "List files",
			"agent.download": "Fetch file",
			"agent.drop": "Drop sandbox",
			"agent.jobs": "Cloud jobs",
			"agent.noJobs": "No cloud jobs yet",
			"agent.status.submitted": "submitted",
			"agent.status.in_progress": "running",
			"agent.status.completed": "completed",
			"agent.status.failed": "failed",
			"agent.status.cancelled": "dropped",
			"lights.running": "running",
			"lights.outside": "not joined",
			"lights.none": "no hosts",
			"lights.more": "+{count}",
			"lights.off": "not in cluster",
			"error.prefix": "Console error: ",
			"label.tagHint": "Tag a task with a capability to get a suggestion",
			"label.more": "{count} more tasks carry no capability tag",
			"foot": "The Host performs writes and assignment; every action is recorded on the board.",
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

		/** Two-digit clock time. */
		function clock(at) {
			const date = new Date(at);
			const pad = (value) => String(value).padStart(2, "0");
			return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
		}
		//#endregion

		//#region styles
		const STYLE_ID = "host-console-style";
		const CSS = [
			".hcp{box-sizing:border-box;display:flex;flex-direction:column;gap:16px;height:100%;min-height:0;overflow:auto;padding:24px 28px 40px;color:var(--dsw-alias-label-primary,inherit)}",
			".hcp-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}",
			".hcp-title{font-size:19px;font-weight:600;margin:0}",
			".hcp-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".hcp-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".hcp-btn{appearance:none;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent;color:var(--dsw-alias-label-secondary,inherit);border-radius:8px;padding:3px 10px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}",
			".hcp-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".hcp-btn:disabled{opacity:.5;cursor:default}",
			".hcp-btn.is-primary{border-color:rgba(76,139,245,.5);color:#4c8bf5}",
			".hcp-btn.is-danger{border-color:rgba(208,83,83,.45);color:#d05353}",
			".hcp-head .hcp-btn{margin-left:auto}",
			".hcp-error{max-width:760px;display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;border:.5px solid rgba(208,83,83,.4);font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}",
			".hcp-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));align-items:start}",
			".hcp-card{display:flex;flex-direction:column;gap:10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:12px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,transparent)}",
			".hcp-card.is-cluster{border-color:rgba(76,139,245,.45)}",
			".hcp-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
			".hcp-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,currentColor)}",
			".hcp-dot.is-online{background:#3fa66a}",
			".hcp-dot.is-offline{background:#d05353}",
			".hcp-name{font-size:14px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".hcp-kind{font-size:10px;padding:1px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));color:var(--dsw-alias-label-tertiary,inherit)}",
			".hcp-card-head .hcp-btn{margin-left:auto}",
			".hcp-facts{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".hcp-meters{display:flex;gap:10px}",
			".hcp-meter{flex:1;display:flex;flex-direction:column;gap:3px;font-size:10px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".hcp-bar{height:4px;border-radius:999px;background:rgba(127,127,127,.22);overflow:hidden}",
			".hcp-bar>span{display:block;height:100%;background:#4c8bf5}",
			".hcp-bar.is-hot>span{background:#d05353}",
			".hcp-chips{display:flex;flex-wrap:wrap;gap:5px}",
			".hcp-chip{appearance:none;font:inherit;font-size:11px;line-height:17px;padding:0 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent;color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer}",
			".hcp-chip.is-on{border-color:rgba(76,139,245,.55);color:#4c8bf5;background:rgba(76,139,245,.10)}",
			".hcp-chip:disabled{cursor:default;opacity:.6}",
			".hcp-section{display:flex;flex-direction:column;gap:6px}",
			".hcp-section-title{font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,inherit)}",
			".hcp-tasks{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}",
			".hcp-task{display:flex;align-items:center;gap:8px;font-size:12px;padding:3px 6px;border-radius:7px}",
			".hcp-task:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}",
			".hcp-task-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".hcp-task-needs{font-size:10px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".hcp-queue{display:flex;flex-direction:column;gap:6px}",
			".hcp-row{display:flex;align-items:center;gap:10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.25));border-radius:10px;padding:7px 10px;font-size:12px}",
			".hcp-row-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".hcp-row-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}",
			".hcp-empty{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);padding:8px 2px}",
			".hcp-foot{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".hcl{display:inline-flex;align-items:center;gap:6px;appearance:none;border:0;background:transparent;border-radius:8px;padding:3px 6px;font:inherit;cursor:pointer;color:var(--dsw-alias-label-tertiary,inherit)}",
			".hcl:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".hcl-dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--dsw-alias-label-tertiary,currentColor);box-shadow:0 0 0 1px rgba(127,127,127,.35) inset}",
			".hcl-dot.is-ok{background:#3fa66a}",
			".hcl-dot.is-warn{background:#d9a13b}",
			".hcl-dot.is-down{background:#d05353}",
			".hcl-dot.is-busy{background:#4c8bf5;box-shadow:0 0 0 2px rgba(76,139,245,.25);animation:hcl-pulse 1.8s ease-in-out infinite}",
			"@keyframes hcl-pulse{0%,100%{opacity:1}50%{opacity:.45}}",
			"@media (prefers-reduced-motion:reduce){.hcl-dot.is-busy{animation:none}}",
			".hcl-dot.is-idle{background:transparent;box-shadow:inset 0 0 0 1.5px rgba(127,127,127,.6)}",
			".hca{display:flex;flex-direction:column;gap:6px;border-top:.5px dashed var(--dsw-alias-border-l3,rgba(127,127,127,.3));padding-top:8px;margin-top:2px}",
			".hca-row{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".hca-id{font-family:var(--ds-font-family-code,monospace);font-size:10px}",
			".hca-quota{margin-left:auto;font-variant-numeric:tabular-nums}",
			".hca-job{display:flex;flex-direction:column;gap:2px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.25));border-radius:8px;padding:5px 8px;font-size:11px}",
			".hca-job-head{display:flex;align-items:center;gap:6px}",
			".hca-job-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}",
			".hca-job-meta{color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".hca-actions{display:flex;flex-wrap:wrap;gap:4px}",
			".hcl-dock{position:fixed;top:10px;right:18px;z-index:6;pointer-events:auto}",
			".hcl.is-docked{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08));border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));padding:5px 9px}",
			".hcl-more{font-size:10px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
		].join("");

		/**
		 * Install the console stylesheet once per document.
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
		const HEADERS = { accept: "application/json", "x-kanban-console": "1" };

		/**
		 * Read the console read model.
		 * @param signal - abort signal.
		 * @returns the parsed body.
		 */
		async function fetchOverview(signal) {
			const response = await fetch(OVERVIEW_URL, { method: "GET", headers: HEADERS, credentials: "same-origin", cache: "no-store", signal });
			const body = await response.json().catch(() => null);
			if (!response.ok || body?.ok === false) {
				throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
			}
			return body;
		}

		/**
		 * POST one console action.
		 * @param url - route.
		 * @param body - JSON body.
		 * @returns the parsed answer.
		 */
		async function post(url, body) {
			const response = await fetch(url, {
				method: "POST",
				headers: { ...HEADERS, "content-type": "application/json" },
				credentials: "same-origin",
				cache: "no-store",
				body: JSON.stringify(body),
			});
			const doc = await response.json().catch(() => null);
			if (!response.ok || doc?.ok === false) {
				throw new Error(doc?.error?.message ?? `HTTP ${response.status}`);
			}
			return doc;
		}

		/**
		 * Load once on mount, then on every refresh tick and manual reload.
		 * @returns the state plus helpers.
		 */
		function useConsole() {
			const [state, setState] = React.useState({ status: "loading", data: null, error: "", at: 0 });
			const [tick, setTick] = React.useState(0);
			const reload = React.useCallback(() => setTick((value) => value + 1), []);
			const apply = React.useCallback((data) => {
				setState({ status: "ready", data, error: "", at: Date.now() });
			}, []);

			React.useEffect(() => {
				const controller = new AbortController();
				let current = true;
				setState((previous) => ({ ...previous, status: previous.data === null ? "loading" : "refreshing", error: "" }));
				fetchOverview(controller.signal)
					.then((data) => {
						if (current) setState({ status: "ready", data, error: "", at: Date.now() });
					})
					.catch((error) => {
						if (!current || controller.signal.aborted) return;
						setState((previous) => ({ ...previous, status: previous.data === null ? "error" : "ready", error: String(error?.message ?? error) }));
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

			return { state, reload, apply };
		}
		//#endregion

		//#region components
		/** One horizontal meter. */
		function Meter({ label, value }) {
			const percent = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
			return React.createElement(
				"div",
				{ className: "hcp-meter" },
				React.createElement("span", null, `${label} ${Number.isFinite(value) ? `${percent}%` : '—'}`),
				React.createElement("span", { className: percent >= 85 ? "hcp-bar is-hot" : "hcp-bar" }, React.createElement("span", { style: { width: `${percent}%` } })),
			);
		}

		/** Capability chips the user toggles to describe what a machine is for. */
		function CapabilityChips({ host, vocabulary, busy, onToggle, t }) {
			return React.createElement(
				"div",
				{ className: "hcp-chips" },
				vocabulary.map((entry) => {
					const on = host.capabilities.includes(entry.id);
					return React.createElement(
						"button",
						{
							key: entry.id,
							type: "button",
							className: on ? "hcp-chip is-on" : "hcp-chip",
							disabled: busy,
							title: entry.id,
							onClick: () => onToggle(entry.id, !on),
						},
						entry.label,
					);
				}),
			);
		}

		/** One cloud job: status, usage, and the actions that move it forward. */
		function AgentJob({ job, task, t, busy, onAgent }) {
			const label = t(`agent.status.${job.status}`) === `agent.status.${job.status}` ? job.status : t(`agent.status.${job.status}`);
			const usage = job.usage && job.usage.total_tokens ? `${job.usage.total_tokens} tok` : "";
			const artifacts = Array.isArray(job.artifacts) ? job.artifacts : [];
			return React.createElement(
				"div",
				{ className: "hca-job", "data-agent-job": job.taskId },
				React.createElement(
					"div",
					{ className: "hca-job-head" },
					React.createElement("span", { className: "hca-job-title", title: task?.title ?? job.taskId }, task?.title ?? job.taskId),
					React.createElement("span", { className: "hca-job-meta" }, [label, usage].filter(Boolean).join(" · ")),
				),
				artifacts.length === 0
					? null
					: React.createElement("div", { className: "hca-job-meta" }, artifacts.map((entry) => `${entry.path} (${entry.bytes}B)`).join(" · ")),
				React.createElement(
					"div",
					{ className: "hca-actions" },
					React.createElement("button", { type: "button", className: "hcp-btn", disabled: busy, onClick: () => onAgent(job.taskId, "poll") }, t("agent.poll")),
					job.status === "completed"
						? React.createElement("button", { type: "button", className: "hcp-btn", disabled: busy, onClick: () => onAgent(job.taskId, "artifacts") }, t("agent.artifacts"))
						: null,
					job.status === "completed"
						? React.createElement("button", { type: "button", className: "hcp-btn is-primary", disabled: busy, onClick: () => onAgent(job.taskId, "download", job.lastArtifact ?? "workspace/chart.png") }, t("agent.download"))
						: null,
					job.status === "completed" || job.status === "failed"
						? React.createElement("button", { type: "button", className: "hcp-btn is-danger", disabled: busy, onClick: () => onAgent(job.taskId, "drop") }, t("agent.drop"))
						: null,
				),
			);
		}

		/**
		 * The cloud-agent block of a host card: identity, quota and its jobs.
		 *
		 * Dispatched work is chosen by the caller through `onDispatch(task)`; the
		 * block only shows what runs and offers the per-job controls.
		 */
		function AgentBlock({ host, t, busy, tasksById, onAgent, onDispatch }) {
			const quota = host.dailyRuns
				? fill(t("agent.quota"), { used: host.runsToday, limit: host.dailyRuns })
				: fill(t("agent.noQuota"), { used: host.runsToday });
			const jobs = Array.isArray(host.jobs) ? host.jobs : [];
			const assigned = Array.isArray(host.tasks) ? host.tasks : [];
			return React.createElement(
				"div",
				{ className: "hca", "data-agent-host": host.id },
				React.createElement(
					"div",
					{ className: "hca-row" },
					React.createElement("span", { className: "hca-id" }, `${t("agent.id")} ${host.agentId || "—"}`),
					React.createElement("span", { className: "hca-quota" }, quota),
				),
				React.createElement(
					"div",
					{ className: "hca-row" },
					React.createElement("span", null, `${t("agent.jobs")} ${jobs.length}`),
					assigned.length === 0
						? null
						: React.createElement("button", {
							type: "button",
							className: "hcp-btn is-primary",
							disabled: busy,
							onClick: () => onDispatch(assigned[0]),
						}, `${t("agent.dispatch")} #${assigned[0].no}`),
				),
				jobs.length === 0
					? React.createElement("div", { className: "hcp-empty" }, t("agent.noJobs"))
					: jobs.map((job) => React.createElement(AgentJob, {
						key: job.taskId,
						job,
						task: tasksById?.[job.taskId] ?? assigned.find((row) => row.id === job.taskId),
						t,
						busy,
						onAgent: (taskId, action, path) => onAgent(taskId, action, path),
					})),
			);
		}

		/** One machine: membership, capabilities, facts, actions, running tasks. */
		function HostCard({ host, vocabulary, t, busy, onToggleCluster, onToggleCapability, onProbe, onUnassign, onAgent, onDispatch, tasksById }) {
			const statusClass = host.status === "online" ? "hcp-dot is-online" : host.status === "offline" ? "hcp-dot is-offline" : "hcp-dot";
			const agents = host.agents ?? {};
			const probeLine = host.lastProbe > 0
				? `${t("label.probed")} ${clock(host.lastProbe * 1000)} · ${[agents.dsh || agents.dshver, agents.gpu, agents.docker ? "docker" : ""].filter(Boolean).join(" · ") || "—"}`
				: t("label.never");
			return React.createElement(
				"section",
				{ className: host.cluster ? "hcp-card is-cluster" : "hcp-card", "data-host-card": host.id },
				React.createElement(
					"div",
					{ className: "hcp-card-head" },
					React.createElement("span", { className: statusClass, "aria-hidden": "true" }),
					React.createElement("span", { className: "hcp-name" }, host.name),
					React.createElement("span", { className: "hcp-kind" }, host.kind),
					React.createElement(
						"button",
						{
							type: "button",
							className: host.cluster ? "hcp-btn is-danger" : "hcp-btn is-primary",
							disabled: busy,
							onClick: () => onToggleCluster(host, !host.cluster),
						},
						host.cluster ? t("action.leave") : t("action.join"),
					),
				),
				React.createElement(
					"div",
					{ className: "hcp-facts" },
					React.createElement("span", null, host.os || "—"),
					React.createElement("span", null, agents.cores ? `${agents.cores} cores` : ""),
					React.createElement("span", null, host.publicAddress || agents.host || ""),
					React.createElement("span", null, `${t("label.load")} ${host.load}%`),
				),
				React.createElement(
					"div",
					{ className: "hcp-meters" },
					React.createElement(Meter, { label: "CPU", value: host.cpuPercent }),
					React.createElement(Meter, { label: "MEM", value: host.memoryPercent }),
					React.createElement(Meter, { label: "DISK", value: host.diskPercent }),
				),
				React.createElement(
					"div",
					{ className: "hcp-section" },
					React.createElement("div", { className: "hcp-section-title" }, t("label.capabilities")),
					React.createElement(CapabilityChips, {
						host,
						vocabulary,
						busy,
						t,
						onToggle: (id, on) => onToggleCapability(host, id, on),
					}),
				),
				React.createElement(
					"div",
					{ className: "hcp-section" },
					React.createElement("div", { className: "hcp-section-title" }, t("label.tasks")),
					host.tasks.length === 0
						? React.createElement("div", { className: "hcp-empty" }, t("label.noTasks"))
						: React.createElement(
							"ul",
							{ className: "hcp-tasks" },
							host.tasks.map((task) => React.createElement(
								"li",
								{ key: task.id, className: "hcp-task" },
								React.createElement("span", { className: "hcp-task-title", title: task.title }, `#${task.no} ${task.title}`),
								React.createElement("span", { className: "hcp-task-needs" }, task.needs.join(" ")),
								React.createElement("button", { type: "button", className: "hcp-btn", disabled: busy, onClick: () => onUnassign(task) }, t("action.unassign")),
							)),
						),
				),
				React.createElement(
					"div",
					{ className: "hcp-facts" },
					React.createElement("span", { title: host.sshReady ? host.sshCommand : t("label.sshNotReady") }, probeLine),
				),
				host.transport === "http"
					? React.createElement(AgentBlock, { host, t, busy, tasksById, onAgent, onDispatch })
					: null,
				React.createElement(
					"div",
					{ className: "hcp-chips" },
					React.createElement(
						"button",
						{ type: "button", className: "hcp-btn", disabled: busy || (host.transport !== "http" && !host.sshReady), onClick: () => onProbe(host) },
						busy ? t("action.probing") : t("action.probe"),
					),
					React.createElement(
						"button",
						{
							type: "button",
							className: "hcp-btn",
							disabled: !host.sshCommand,
							onClick: () => {
								if (typeof navigator !== "undefined" && navigator.clipboard) navigator.clipboard.writeText(host.sshCommand).catch(() => {});
							},
						},
						t("action.copy"),
					),
				),
			);
		}

		/** Capability chips that tag an unmatched task, so matching can start. */
		function TagRow({ row, vocabulary, t, busy, onTag }) {
			return React.createElement(
				"div",
				{ className: "hcp-row", "data-tag-task": row.id },
				React.createElement("span", { className: "hcp-row-title", title: row.title }, `#${row.no} ${row.title}`),
				row.needs.length > 0
					? React.createElement("span", { className: "hcp-row-meta" }, `${t("label.needs")} ${row.needs.join(" + ")}`)
					: React.createElement("span", { className: "hcp-row-meta" }, t("label.tagHint")),
				React.createElement(
					"span",
					{ className: "hcp-chips" },
					vocabulary.slice(0, 6).map((entry) => React.createElement(
						"button",
						{
							key: entry.id,
							type: "button",
							className: "hcp-chip",
							disabled: busy,
							title: `${t("label.needs")} ${entry.label}`,
							onClick: () => onTag(row, entry.id),
						},
						`+${entry.label}`,
					)),
				),
			);
		}

		/** One queued task with its suggested machine. */
		function QueueRow({ row, t, busy, onAssign }) {
			return React.createElement(
				"div",
				{ className: "hcp-row", "data-queue-task": row.id },
				React.createElement("span", { className: "hcp-row-title", title: row.title }, `#${row.no} ${row.title}`),
				React.createElement("span", { className: "hcp-row-meta" }, `${t("label.needs")} ${row.needs.join(" + ")}`),
				row.suggestion === null
					? React.createElement("span", { className: "hcp-row-meta" }, row.reason)
					: React.createElement("span", { className: "hcp-row-meta" }, `${t("label.suggest")} ${row.suggestion.name} · ${row.suggestion.load}%`),
				row.suggestion === null
					? null
					: React.createElement("button", { type: "button", className: "hcp-btn is-primary", disabled: busy, onClick: () => onAssign(row, row.suggestion.id) }, t("action.assign")),
			);
		}

		/** The console page behind the left-sidebar row. */
		function ConsolePage(props) {
			const t = props.t;
			const { state, reload, apply } = useConsole();
			const [busy, setBusy] = React.useState("");
			const [error, setError] = React.useState("");
			const data = state.data;
			const vocabulary = data?.capabilities ?? [];

			/**
			 * Run one mutation, then swap in the answer's read model.
			 * @param label - busy label.
			 * @param run - the request.
			 */
			const act = React.useCallback(async (label, run) => {
				setBusy(label);
				setError("");
				try {
					const answer = await run();
					if (answer?.overview !== undefined) apply(answer.overview);
					else reload();
				} catch (failure) {
					setError(String(failure?.message ?? failure));
				} finally {
					setBusy("");
				}
			}, [apply, reload]);

			const onToggleCluster = (host, cluster) => act(host.id, () => post(HOST_URL, { id: host.id, cluster }));
			const onToggleCapability = (host, id, on) => {
				const next = on ? [...host.capabilities, id] : host.capabilities.filter((entry) => entry !== id);
				return act(host.id, () => post(HOST_URL, { id: host.id, capabilities: next }));
			};
			const onProbe = (host) => act(host.id, () => post(PROBE_URL, { id: host.id }));
			const onSubmit = (host, task) => act(host.id, () => post(AGENT_URL, { id: host.id, action: "submit", taskId: task.id }));
			const onAssign = (row, hostId) => act(row.id, () => post(ASSIGN_URL, { taskId: row.id, hostId }));
			const onTag = (row, capability) => act(row.id, () => post(TAG_URL, { taskId: row.id, capability, on: true }));
			const onUnassign = (task) => act(task.id, () => post(ASSIGN_URL, { taskId: task.id, hostId: "" }));
			const assignAll = () => act("all", async () => {
				const rows = (data?.queue ?? []).filter((row) => row.suggestion !== null);
				let last;
				for (const row of rows) last = await post(ASSIGN_URL, { taskId: row.id, hostId: row.suggestion.id });
				return last ?? {};
			});

			const totals = data?.totals;
			const subtitle = totals === undefined
				? ""
				: [
					`${t("label.cluster")} ${totals.cluster}/${totals.hosts}`,
					`${t("label.online")} ${totals.online}`,
					`${t("label.queued")} ${totals.queued}`,
					totals.unmatched > 0 ? `${t("label.unmatched")} ${totals.unmatched}` : "",
				].filter(Boolean).join(" · ");

			return React.createElement(
				"div",
				{ className: "hcp", "data-host-console": true },
				React.createElement(
					"div",
					{ className: "hcp-head" },
					React.createElement("h1", { className: "hcp-title" }, t("page.title")),
					React.createElement("span", { className: "hcp-sub" }, subtitle),
					state.at > 0 ? React.createElement("span", { className: "hcp-sub" }, `${t("state.updated")} ${clock(state.at)}`) : null,
					React.createElement("button", { type: "button", className: "hcp-btn", disabled: busy !== "" || state.status === "refreshing", onClick: reload }, busy !== "" ? t("action.busy") : t("action.refresh")),
				),
				React.createElement("div", { className: "hcp-hint" }, t("page.hint")),
				state.error === "" && error === "" ? null : React.createElement(
					"div",
					{ className: "hcp-error" },
					state.error === "" ? null : React.createElement("span", null, `${t("error.prefix")}${state.error}`),
					error === "" ? null : React.createElement("span", null, `${t("error.prefix")}${error}`),
				),
				data === null
					? React.createElement("div", { className: "hcp-empty" }, state.status === "loading" ? t("state.loading") : "")
					: data.hosts.length === 0
						? React.createElement("div", { className: "hcp-empty" }, t("state.empty"))
						: React.createElement(
							"div",
							{ className: "hcp-grid" },
							data.hosts.map((host) => React.createElement(HostCard, {
								key: host.id,
								host,
								vocabulary,
								t,
								busy: busy === host.id,
								onToggleCluster,
								onToggleCapability,
								onProbe,
								onUnassign,
								onAgent: (taskId, action, path) => act(taskId, () => post(AGENT_URL, { id: host.id, action, taskId, ...(path === undefined ? {} : { path }) })),
								onDispatch: (task) => onSubmit(host, task),
								tasksById: Object.fromEntries((data.queue ?? []).concat(data.unmatched ?? []).map((row) => [row.id, row])),
							})),
						),
				data === null ? null : React.createElement(
					"div",
					{ className: "hcp-section", "data-host-queue": true },
					React.createElement(
						"div",
						{ className: "hcp-head" },
						React.createElement("div", { className: "hcp-section-title" }, `${t("label.queue")} (${data.queue.length})`),
						data.queue.length === 0 ? null : React.createElement("button", { type: "button", className: "hcp-btn is-primary", disabled: busy !== "", onClick: assignAll }, t("action.assignAll")),
					),
					data.queue.length === 0
						? React.createElement("div", { className: "hcp-empty" }, t("label.noTasks"))
						: React.createElement(
							"div",
							{ className: "hcp-queue" },
							data.queue.map((row) => React.createElement(QueueRow, { key: row.id, row, t, busy: busy === row.id, onAssign })),
						),
				),
				data === null || data.unmatched.length === 0 ? null : React.createElement(
					"div",
					{ className: "hcp-section", "data-host-unmatched": true },
					React.createElement("div", { className: "hcp-section-title" }, `${t("label.unmatchedList")} (${data.unmatched.length})`),
					React.createElement(
						"div",
						{ className: "hcp-queue" },
						data.unmatched.slice(0, 5).map((row) => React.createElement(TagRow, {
							key: row.id,
							row,
							vocabulary,
							t,
							busy: busy === row.id,
							onTag,
						})),
					),
					data.unmatched.length > 5
						? React.createElement("div", { className: "hcp-empty" }, fill(t("label.more"), { count: data.unmatched.length - 5 }))
						: null,
				),
				React.createElement("div", { className: "hcp-foot" }, t("foot")),
			);
		}

		//#endregion

		//#region header lights
		/**
		 * One host's lamp class. Health outranks work: a silent machine never claims to
		 * be busy.
		 * @param host - console read-model host.
		 * @param running - in-progress tasks on it.
		 * @returns the class list.
		 */
		function lampClass(host, running) {
			if (host.cluster !== true) return "hcl-dot is-idle";
			if (host.status !== "online") return host.status === "pending" ? "hcl-dot is-warn" : "hcl-dot is-down";
			return running > 0 ? "hcl-dot is-busy" : "hcl-dot is-ok";
		}

		/**
		 * Sort weight for the strip: trouble first, quiet machines last.
		 * @param host - console read-model host.
		 * @returns lower is more urgent.
		 */
		function severity(host) {
			if (host.cluster !== true) return 4;
			if (host.status === "offline") return 0;
			if (host.status === "pending") return 1;
			return runningOn(host) > 0 ? 2 : 3;
		}

		/**
		 * Tasks assigned to one host that are actually in progress.
		 * @param host - console read-model host.
		 * @returns the running count.
		 */
		function runningOn(host) {
			return (Array.isArray(host.tasks) ? host.tasks : []).filter((task) => task.status === "doing").length;
		}

		/**
		 * How many header strips are mounted.
		 *
		 * The dock copy exists for the sessionless home (no session header there), and
		 * two copies at once would be noise, so whichever mounts last hides the other.
		 */
		const headerMounts = {
			count: 0,
			listeners: new Set(),
			set(delta) {
				this.count = Math.max(0, this.count + delta);
				for (const listener of this.listeners) listener(this.count);
			},
			subscribe(listener) {
				this.listeners.add(listener);
				return () => this.listeners.delete(listener);
			},
		};

		/**
		 * The lamp strip itself: one button, worst state first, click opens the console.
		 * @param props - `{t, service, data, docked}`.
		 * @returns the strip.
		 */
		function LampStrip(props) {
			const t = props.t;
			const service = props.service;
			const all = (props.data?.hosts ?? []).slice().sort((left, right) => {
				const delta = severity(left) - severity(right);
				return delta !== 0 ? delta : String(left.name).localeCompare(String(right.name));
			});
			const showed = all.slice(0, 12);
			const hidden = all.length - showed.length;
			const joined = all.filter((host) => host.cluster === true).length;
			const title = all.length === 0
				? t("lights.none")
				: all.map((host) => {
					const running = runningOn(host);
					const work = running > 0 ? ` · ${t("lights.running")} ${running}` : "";
					const state = host.cluster === true ? host.status : t("lights.outside");
					return `${host.name} · ${state} · ${host.load}%${work}`;
				}).join("\n");
			return React.createElement(
				"button",
				{
					type: "button",
					className: props.docked === true ? "hcl is-docked" : "hcl",
					"data-host-lights": String(all.length),
					"data-host-joined": String(joined),
					title: `${title}\n${t("lights.open")}`,
					"aria-label": t("lights.open"),
					onClick: () => service?.selectPanel?.(VIEW_ID),
				},
				showed.map((host) => React.createElement("span", {
					key: host.id,
					className: lampClass(host, runningOn(host)),
					"data-host-lamp": host.id,
					"data-host-state": host.cluster !== true ? "idle" : host.status !== "online" ? host.status : runningOn(host) > 0 ? "busy" : "standby",
				})),
				hidden > 0 ? React.createElement("span", { className: "hcl-more" }, fill(t("lights.more"), { count: hidden })) : null,
				all.length === 0
					? null
					: React.createElement(
						"span",
						{ className: "hcl-more", "data-host-light-count": all.length },
						joined === all.length ? String(all.length) : `${joined}/${all.length}`,
					),
			);
		}

		/**
		 * Read the console read model on mount and every 20 seconds.
		 * @returns the latest read model, or null before the first answer.
		 */
		function useHosts() {
			const [data, setData] = React.useState(null);
			React.useEffect(() => {
				const controller = new AbortController();
				let stopped = false;
				const load = () => {
					fetchOverview(controller.signal)
						.then((next) => {
							if (!stopped) setData(next);
						})
						.catch(() => {});
				};
				load();
				const timer = setInterval(load, 20_000);
				return () => {
					stopped = true;
					clearInterval(timer);
					controller.abort();
				};
			}, []);
			return data;
		}

		/** The conversation header's copy of the strip. */
		function HeaderLights(props) {
			const data = useHosts();
			React.useEffect(() => {
				headerMounts.set(1);
				return () => headerMounts.set(-1);
			}, []);
			return React.createElement(LampStrip, { t: props.t, service: props.service, data });
		}

		/**
		 * The dock copy: shown only where no session header exists — the sessionless
		 * home (the "hero" page you land on before opening anything).
		 */
		function HeroLights(props) {
			const data = useHosts();
			const [mountedHeaders, setMountedHeaders] = React.useState(headerMounts.count);
			React.useEffect(() => headerMounts.subscribe(setMountedHeaders), []);
			if (mountedHeaders > 0) return null;
			return React.createElement("div", { className: "hcl-dock", "data-host-lights-dock": true },
				React.createElement(LampStrip, { t: props.t, service: props.service, data, docked: true }));
		}
		//#endregion

		//#region plugin
		/** Browser services this bundle needs. */
		const inject = ["slots", "locale", "layout"];

		/**
		 * Client plugin body.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			ensureStyles(typeof document === "undefined" ? undefined : document);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "host-console: dictionaries");
			const t = ctx.locale.bind(NS);

			ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: VIEW_ID,
				locale: NS,
				inject: () => ({ t }),
			}, ConsolePage)), "host-console: main page");

			// Header lamps: the console's status, always visible above the conversation.
			const service = { selectPanel: (id) => ctx.layout?.selectPanel?.(id) };
			ctx.effect(() => ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
				name: "conversation.session.header.utilities",
				id: "host-lights",
				order: 10,
				locale: NS,
				inject: () => ({ t, service }),
			}, HeaderLights)), "host-console: header lights");

			// The sessionless home has no header, so the strip docks to the viewport there.
			ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "host-lights-dock",
				order: 10,
				locale: NS,
				inject: () => ({ t, service }),
			}, HeroLights)), "host-console: hero lights");
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
