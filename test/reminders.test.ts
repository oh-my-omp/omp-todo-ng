import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AgentSession, type ExtensionContext, type ExtensionUIContext, type MessageRenderer, Settings } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext as createNoOpExtensionUI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { enterCompactionBarrier, releaseCompactionBarrier } from "../omomp-shared/compact-handoff.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { contextMessages, continuation, registerReminders, renderReminder } from "../src/reminders.ts";
import { runTodo } from "../src/tool.ts";
import { collectInto, type HostHandlers, hostLogger, hostSession, inertTimer, mainAgent, renderersInto, runPersisted } from "./host.ts";
import { paintRows } from "./paint.ts";

const valid = {
	goal: { title: "Ship it", summary: "m", acceptance: "d" },
	add: [{ phase: "P", title: "t", detail: "e", minutes: 5 }],
};

function nudge(): AgentMessage {
	return {
		role: "custom",
		customType: "mid-run-todo-nudge",
		content: "host text",
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	};
}

function session(manager: SessionManager) {
	const host = hostSession(manager);
	return { host, session: Object.setPrototypeOf({ ...host, getToolByName: () => undefined }, AgentSession.prototype) as AgentSession };
}

describe("host reminders carry the plugin's content", () => {
	test("an unpersisted nudge takes the host list, not a branch that lags the last todo call", async () => {
		const manager = SessionManager.inMemory("/tmp/todo-ng-reminders-tests");
		const { host, session: own } = session(manager);
		await runTodo(host, valid);
		const rewritten = contextMessages([nudge()], own);
		expect(JSON.stringify(rewritten)).toContain("Ship it");
	});
});

describe("the continuation reminder reads the live host list", () => {
	function stopped(manager: SessionManager) {
		const host = hostSession(manager);
		const own = {
			sessionManager: manager,
			getTodoPhases: host.getTodoPhases,
			getPlanModeState: () => undefined,
			getActiveToolNames: () => ["todo"],
			settings: Settings.isolated(),
			wakeSources: undefined,
		};
		return { host, own };
	}

	test("a todo call whose result is not on the branch yet still gets its open items reminded", async () => {
		const manager = SessionManager.inMemory("/tmp/todo-ng-continuation-tests");
		const { host, own } = stopped(manager);
		await runTodo(host, valid);
		const completion = continuation(own);
		expect(completion.kind).toBe("remind");
		const text = completion.kind === "remind" ? completion.text : "";
		expect(text).toContain("t1");
	});

	test("an empty host list stays silent", () => {
		const manager = SessionManager.inMemory("/tmp/todo-ng-continuation-tests-empty");
		const { own } = stopped(manager);
		expect(continuation(own)).toEqual({ kind: "silent" });
	});
});

describe("cut-off reminder", () => {
	const registered: { id: string; ref: ReturnType<AgentRegistry["register"]> }[] = [];

	afterEach(() => {
		setSystemTime();
		for (const { id, ref } of registered.splice(0)) AgentRegistry.global().unregister(id, ref);
	});

	type StatusWrite = { readonly key: string; readonly text: string | undefined };
	type CutOffOptions = { readonly stop?: Record<string, unknown>; readonly ui?: boolean };

	async function cutOff(cwd: string, options: CutOffOptions = {}) {
		const now = Date.parse("2026-11-22T01:00:00.000Z");
		setSystemTime(now);
		const manager = SessionManager.inMemory("/tmp/todo-ng-cutoff-barrier");
		const host = hostSession(manager);
		const own = Object.setPrototypeOf(
			{
				...host,
				getPlanModeState: () => undefined,
				getActiveToolNames: () => ["todo"],
				settings: Settings.isolated(),
				wakeSources: undefined,
			},
			AgentSession.prototype,
		) as AgentSession;
		const agentId = `reminders-barrier-${crypto.randomUUID()}`;
		const ref = AgentRegistry.global().register({
			id: agentId,
			displayName: "Reminders barrier",
			kind: "main",
			session: own,
		});
		registered.push({ id: agentId, ref });
		await runPersisted(host, valid);

		const handlers: HostHandlers = new Map();
		const renderers = new Map<string, MessageRenderer>();
		const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
		const statuses: StatusWrite[] = [];
		const notices: { readonly message: string; readonly type: string | undefined }[] = [];
		const widgets: unknown[] = [];
		const sent: { readonly customType: string; readonly content: string; readonly details: unknown }[] = [];
		const warnings: string[] = [];
		const timers = new Map<Timer, () => void>();

		registerReminders(
			stubExtensionApi({
				on: collectInto(handlers),
				registerMessageRenderer: renderersInto(renderers),
				registerShortcut: () => {},
				registerCommand: (name: string, command: { readonly handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
					commands.set(name, command.handler);
				},
				sendMessage: (message) => {
					if (typeof message === "string" || message.customType === undefined || typeof message.content !== "string") {
						throw new Error("Expected a structured cut-off reminder");
					}
					sent.push({ customType: message.customType, content: message.content, details: message.details });
				},
				logger: hostLogger((message) => {
					warnings.push(message);
				}),
			}),
		);

		const ui: ExtensionUIContext = Object.assign(
			createNoOpExtensionUI(() => false),
			{
				setStatus: (key: string, text: string | undefined) => {
					statuses.push({ key, text });
				},
				setWidget: (...args: unknown[]) => {
					widgets.push(args);
				},
				getEditorText: () => "",
				notify: (message: string, type?: string) => {
					notices.push({ message, type });
				},
			} satisfies Partial<ExtensionUIContext>,
		);
		const ctx = stubExtensionContext({
			cwd,
			agent: mainAgent(agentId),
			sessionManager: manager,
			model: undefined,
			hasUI: options.ui === true,
			ui,
			isIdle: () => true,
			hasPendingMessages: () => false,
			setTimeout: (callback, _ms, ...args) => {
				const handle = inertTimer();
				timers.set(handle, () => callback(...args));
				return handle;
			},
			clearTimer: (handle) => {
				timers.delete(handle);
			},
		});

		for (const handler of handlers.get("agent_end") ?? []) {
			await handler(
				{
					type: "agent_end",
					willContinue: false,
					messages: [{ role: "assistant", stopReason: "error", content: [], timestamp: now, ...options.stop }],
				},
				ctx,
			);
		}
		return { manager, timers, sent, warnings, renderers, commands, statuses, notices, widgets, ctx, now };
	}

	function nodesIn(value: unknown): UiNode[] {
		return resolveChildren(value)().flatMap((child) => [child, ...nodesIn(child.children())]);
	}

	function termOf(node: UiNode): unknown {
		const props = node.props();
		return "term" in props ? props.term : undefined;
	}

	function checklistOf(value: unknown): UiNode<"checklist"> {
		const found = nodesIn(value).filter((child): child is UiNode<"checklist"> => child.kind === "checklist");
		expect(found).toHaveLength(1);
		const first = found[0];
		if (first === undefined) throw new Error("Expected one checklist");
		return first;
	}

	const quotaStop = {
		errorStatus: 429,
		errorMessage: "429 You exceeded your current quota. Please retry in 360s.",
	};

	test("the cut-off reminder renders through its registered renderer as a reminder checklist of the open items", async () => {
		const { timers, sent, renderers } = await cutOff("/tmp/todo-ng-cutoff-render");
		const fireTimer = [...timers.values()][0];
		if (fireTimer === undefined) throw new Error("Expected an armed cut-off timer");
		fireTimer();
		const message = sent[0];
		if (message === undefined) throw new Error("Expected the cut-off reminder");
		const renderer = renderers.get(message.customType);
		if (renderer === undefined) throw new Error("Expected a registered reminder renderer");
		const rendered = renderer(
			{
				role: "custom",
				customType: message.customType,
				content: message.content,
				display: true,
				details: message.details,
				timestamp: Date.now(),
			},
			{ expanded: false },
			createNoOpUIContext().theme,
		);
		const list = checklistOf(rendered);
		expect(nodesIn(rendered).map((child) => child.kind)).toEqual(["checklist"]);
		const props = list.props();
		expect(props.mode).toBe("reminder");
		expect(props.role).toBe("omp.notice.todo");
		expect(props.note).toBe("reminder 1/3");
		expect(props.phases.flatMap((phase) => phase.items).map((item) => ({ text: item.text, status: item.status }))).toEqual([
			{ text: "t", status: "active" },
		]);
		expect(JSON.stringify(props)).not.toContain("system-reminder");
	});

	test("in a terminal the cut-off reminder paints the host's todo-reminder warning box", () => {
		const reminder = renderReminder({
			role: "custom",
			customType: "mouriya.omp.todo-more.reminder",
			content: "unused",
			display: true,
			timestamp: Date.now(),
			details: {
				items: [
					{ phase: "Delivery", title: "Plan the replacement", status: "in_progress" },
					{ phase: "Delivery", title: "Ship the card", status: "pending" },
				],
				attempt: 2,
				max: 3,
			},
		});
		const list = checklistOf(reminder);
		expect(list.props().role).toBe("omp.notice.todo");
		expect(termOf(list)).toMatchObject({
			box: { icon: "status.warning", header: "2 incomplete todos - reminder 2/3" },
			severity: "warning",
			leadingSpace: true,
		});
		const rows = paintRows(() => reminder, 80);
		const plain = rows.map((row) => Bun.stripANSI(row));
		expect(plain[0]).toBe("");
		expect(plain.slice(1).every((row) => Bun.stringWidth(row) === 80)).toBe(true);
		expect(rows.slice(1).every((row) => row.includes("\x1b[7m"))).toBe(true);
		const text = plain.map((row) => row.trimEnd());
		expect(text.some((row) => row.endsWith("2 incomplete todos - reminder 2/3"))).toBe(true);
		expect(text.filter((row) => /^ {3}\S Plan the replacement$|^ {3}\S Ship the card$/.test(row))).toHaveLength(2);
	});

	test("the reminder note carries only the attempt, in the omomp language", () => {
		const render = () =>
			checklistOf(
				renderReminder({
					role: "custom",
					customType: "mouriya.omp.todo-more.reminder",
					content: "unused",
					display: true,
					timestamp: Date.now(),
					details: {
						items: [
							{ phase: "Delivery", title: "a", status: "pending" },
							{ phase: "Delivery", title: "b", status: "pending" },
						],
						attempt: 1,
						max: 3,
					},
				}),
			);
		expect(render().props().note).toBe("reminder 1/3");
		process.env.OMOMP_LANG = "zh";
		try {
			const list = render();
			expect(list.props().note).toBe("提醒 1/3");
			expect(termOf(list)).toMatchObject({ box: { header: "2 个待办未完成 - 提醒 1/3" } });
		} finally {
			process.env.OMOMP_LANG = "en";
		}
	});

	test("a reminder saved before item statuses were recorded still renders its items as pending", async () => {
		const { renderers } = await cutOff("/tmp/todo-ng-cutoff-legacy");
		const renderer = renderers.get("mouriya.omp.todo-more.reminder");
		if (renderer === undefined) throw new Error("Expected a registered reminder renderer");
		const rendered = renderer(
			{
				role: "custom",
				customType: "mouriya.omp.todo-more.reminder",
				content: "unused",
				display: true,
				timestamp: Date.now(),
				details: { items: [{ phase: "Delivery", title: "Plan\tthe replacement" }], attempt: 2, max: 3 },
			},
			{ expanded: false },
			createNoOpUIContext().theme,
		);
		const items = checklistOf(rendered)
			.props()
			.phases.flatMap((phase) => phase.items);
		expect(items.map((item) => item.status)).toEqual(["pending"]);
		expect(items[0]?.text).not.toContain("\t");
	});

	test("an account quota 429 puts the send time on one status key and the full notice in one toast, never a widget, and clears the status when the wait ends", async () => {
		const { timers, statuses, notices, widgets, sent, now } = await cutOff("/tmp/todo-ng-cutoff-quota", { stop: quotaStop, ui: true });
		expect(widgets).toEqual([]);
		expect(statuses).toHaveLength(1);
		const shown = statuses[0];
		const sendAt = new Date(now + 360_000 + 60_000);
		const clock = `${String(sendAt.getHours()).padStart(2, "0")}:${String(sendAt.getMinutes()).padStart(2, "0")}`;
		expect(shown).toEqual({ key: "todo-ng.quota-reminder", text: `Todo ${clock}` });
		expect(notices).toHaveLength(1);
		expect(notices[0]?.type).toBe("info");
		expect(notices[0]?.message).toStartWith(`Todo reminder scheduled for ${clock} (account quota 429, resets `);
		expect(notices[0]?.message).toEndWith(" · Ctrl+N or /todo-ng-cancel to cancel");
		const fireTimer = [...timers.values()][0];
		if (fireTimer === undefined) throw new Error("Expected an armed quota timer");
		timers.clear();
		setSystemTime(now + 360_000 + 60_000);
		fireTimer();
		expect(sent).toHaveLength(1);
		expect(statuses.map((write) => write.key)).toEqual(["todo-ng.quota-reminder", "todo-ng.quota-reminder"]);
		expect(statuses[1]?.text).toBeUndefined();
		expect(widgets).toEqual([]);
	});

	test("cancelling a quota wait clears its status key", async () => {
		const { statuses, commands, ctx, sent } = await cutOff("/tmp/todo-ng-cutoff-quota-cancel", { stop: quotaStop, ui: true });
		const cancel = commands.get("todo-ng-cancel");
		if (cancel === undefined) throw new Error("Expected the cancel command");
		await cancel("", ctx);
		expect(statuses.map((write) => write.text === undefined)).toEqual([false, true]);
		expect(sent).toEqual([]);
	});

	function projectDir(config: string): string {
		const dir = mkdtempSync(join(tmpdir(), "todo-ng-cutoff-"));
		mkdirSync(join(dir, ".omp"));
		writeFileSync(join(dir, ".omp", "todo-ng.json"), config);
		return dir;
	}

	test("defers cut-off reminder sendMessage while compaction is active and flushes after release", async () => {
		const { manager, timers, sent } = await cutOff("/tmp/todo-ng-cutoff-barrier");
		expect(timers.size).toBe(1);
		const fireTimer = [...timers.values()][0]!;
		timers.clear();

		enterCompactionBarrier(manager);
		fireTimer();
		expect(sent).toHaveLength(0);

		expect(releaseCompactionBarrier(manager)).toBe(1);
		expect(sent).toHaveLength(1);
	});

	test("effects.cutOff false in the project config arms no continuation after a server error", async () => {
		const { timers, sent } = await cutOff(projectDir(JSON.stringify({ effects: { cutOff: false } })));
		expect(timers.size).toBe(0);
		expect(sent).toHaveLength(0);
	});

	test("an invalid project config is logged and arms no continuation", async () => {
		const { timers, warnings } = await cutOff(projectDir(JSON.stringify({ effects: { cutoff: false } })));
		expect(timers.size).toBe(0);
		expect(warnings).toContain("todo-ng project config is invalid");
	});
});

describe("overdue directives across host reminders and continuation", () => {
	afterEach(() => {
		setSystemTime();
	});

	test("includes overdue directives in mid-run nudge, goal context, and continuation when enabled, and omits when disabled", async () => {
		const t0 = Date.parse("2026-11-22T01:00:00.000Z");
		setSystemTime(t0);
		const manager = SessionManager.inMemory("/tmp/todo-ng-overdue-reminders");
		const host = hostSession(manager);
		const own = Object.setPrototypeOf(
			{
				...host,
				getToolByName: () => undefined,
				getPlanModeState: () => undefined,
				getActiveToolNames: () => ["todo"],
				settings: Settings.isolated(),
				wakeSources: undefined,
			},
			AgentSession.prototype,
		) as AgentSession;
		await runPersisted(host, valid);

		setSystemTime(t0 + 10 * 60_000);
		const goalMessage: AgentMessage = {
			role: "custom",
			customType: "goal-mode-context",
			content: "<goal_context>Active</goal_context>\n<todo_context>\nPersisted todos: stale\n</todo_context>",
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		const stopMessage: AgentMessage = {
			role: "developer",
			content: [
				{
					type: "text",
					text: "<system-reminder>\nYou stopped with 1 incomplete todo item(s):\n- P: t\n\nPlease continue working on these tasks or mark them complete if finished.\n(Reminder 1/3)\n</system-reminder>",
				},
			],
			attribution: "agent",
			timestamp: Date.now(),
		};

		const enabled = contextMessages([nudge(), goalMessage, stopMessage], own, true);
		expect(JSON.stringify(enabled?.[0])).toContain("Overdue active item(s) (1):");
		expect(JSON.stringify(enabled?.[1])).toContain("Overdue active item(s) (1):");
		expect(JSON.stringify(enabled?.[2])).toContain("Overdue active item(s) (1):");

		const disabled = contextMessages([nudge(), goalMessage, stopMessage], own, false);
		expect(JSON.stringify(disabled?.[0])).not.toContain("Overdue active item(s)");
		expect(JSON.stringify(disabled?.[1])).not.toContain("Overdue active item(s)");
		expect(JSON.stringify(disabled?.[2])).not.toContain("Overdue active item(s)");

		const onContinuation = continuation(own, { enabled: true });
		expect(onContinuation.kind === "remind" ? onContinuation.text : "").toContain("Overdue active item(s) (1):");
		const offContinuation = continuation(own, { enabled: false });
		expect(offContinuation.kind === "remind" ? offContinuation.text : "").not.toContain("Overdue active item(s)");

		manager.appendCustomMessageEntry("mouriya.omp.todo-more.overtime", "first", true, {
			budgetId: "prior-budget",
			title: "Earlier task",
			estimatedMinutes: 5,
			elapsedMs: 300_000,
			dueAt: t0 + 5 * 60_000,
		});
		const repeated = contextMessages([nudge()], own, true);
		expect(JSON.stringify(repeated?.[0])).toContain("Overdue active item(s) (1) [REPEAT #2]:");
	});
});
