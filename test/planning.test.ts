import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession, type ExtensionAgentIdentity, type ToolCallEventResult } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getSharedCompactCoordinator } from "../omomp-shared/compact-handoff.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { saveTodoEdit } from "../src/edit.ts";
import { formatClock, formatDateTime } from "../src/format.ts";
import { PLANNING_SOURCE, registerPlanning } from "../src/planning.ts";
import { runTodo } from "../src/tool.ts";
import { collectInto, type HostHandlers, hostLogger, hostSession, mainAgent, runPersisted, subAgent } from "./host.ts";

type PromptResult = { message: { customType: string; content: string; display: false; attribution: "agent" } } | undefined;
type ToolResult = { additionalContext?: string } | undefined;

const valid = {
	goal: { title: "g", summary: "m", acceptance: "d" },
	add: [{ phase: "P", title: "t", detail: "e", minutes: 5 }],
};
const multi = {
	goal: { title: "Ship compact planning", summary: "Context stays small", acceptance: "Verified end-to-end" },
	add: [
		{ phase: "Setup", title: "Done task", detail: "Detailed explanation of already finished setup task", minutes: 10 },
		{ phase: "Build", title: "Active task", detail: "Detailed explanation of current in-progress task", minutes: 30 },
		{ phase: "Build", title: "Pending task", detail: "Detailed explanation of upcoming pending task", minutes: 20 },
	],
	done_id: "t1",
};

const registered: { id: string; ref: ReturnType<AgentRegistry["register"]> }[] = [];

afterEach(() => {
	setSystemTime();
	for (const { id, ref } of registered.splice(0)) AgentRegistry.global().unregister(id, ref);
});

function projectDir(config: string): string {
	const dir = mkdtempSync(join(tmpdir(), "todo-ng-planning-"));
	mkdirSync(join(dir, ".omp"));
	writeFileSync(join(dir, ".omp", "todo-ng.json"), config);
	return dir;
}

function gate(
	cwd = "/tmp/todo-ng-planning-tests",
	identity: (id: string) => ExtensionAgentIdentity = mainAgent,
	enabled: readonly string[] = ["edit", "todo"],
) {
	const handlers: HostHandlers = new Map();
	const steered: { readonly customType: string; readonly content: string }[] = [];
	registerPlanning(
		stubExtensionApi({
			on: collectInto(handlers),
			events: new EventBus(),
			logger: hostLogger(),
			sendMessage: (message) => {
				if (typeof message !== "string" && typeof message.content === "string")
					steered.push({ customType: message.customType ?? "", content: message.content });
			},
		}),
	);
	const manager = SessionManager.inMemory("/tmp/todo-ng-planning-tests");
	const session = {
		...hostSession(manager),
		getEnabledToolNames: () => [...enabled],
		getActiveToolNames: () => [...enabled],
	};
	const agentId = `planning-gate-${crypto.randomUUID()}`;
	const agent = identity(agentId);
	const ref = AgentRegistry.global().register({
		id: agentId,
		displayName: "Planning gate",
		kind: agent.kind,
		session: Object.setPrototypeOf(session, AgentSession.prototype) as AgentSession,
	});
	registered.push({ id: agentId, ref });
	const ctx = stubExtensionContext({ cwd, sessionManager: manager, model: undefined, agent });
	const emit = async (name: string, event: Record<string, unknown>): Promise<unknown> => {
		let last: unknown;
		for (const handler of handlers.get(name) ?? []) last = (await handler(event, ctx)) ?? last;
		return last;
	};
	const call = (toolName: string, input: Record<string, unknown>) =>
		emit("tool_call", { type: "tool_call", toolName, toolCallId: crypto.randomUUID(), input }) as Promise<ToolCallEventResult | undefined>;
	const prompt = (reason?: string) =>
		emit("before_agent_start", { type: "before_agent_start", ...(reason ? { reason } : {}) }) as Promise<PromptResult>;
	const afterTool = (toolName: string, isError = false) =>
		emit("tool_result", { type: "tool_result", toolName, isError }) as Promise<ToolResult>;
	const persistPromptMessage = (res: PromptResult) => {
		if (res === undefined) return;
		manager.appendCustomMessageEntry(res.message.customType, res.message.content, res.message.display, undefined, res.message.attribution);
	};
	const persistAdditionalContext = (res: ToolResult) => {
		if (res?.additionalContext === undefined) return;
		manager.appendMessage({
			role: "developer",
			content: res.additionalContext,
			attribution: "agent",
			timestamp: Date.now(),
		});
	};
	return { call, emit, prompt, afterTool, persistPromptMessage, persistAdditionalContext, session, manager, steered };
}

const INIT_BLOCK = "Todo is empty.";
const CLOSED_BLOCK = "Every item of this todo round is completed or abandoned";

describe("planning gate", () => {
	test("blocks edit while the list is empty", async () => {
		const { call } = gate();
		const result = await call("edit", { input: "x" });
		expect(result?.block).toBe(true);
	});

	test("lets edit follow a valid INIT of the same message", async () => {
		const { call } = gate();
		expect(await call("todo", valid)).toBeUndefined();
		expect(await call("edit", { input: "x" })).toBeUndefined();
	});

	test.each([
		["unparsable", "not a todo object"],
		["ADD without minutes", { goal: { title: "g", summary: "m", acceptance: "d" }, add: [{ phase: "P", title: "t", detail: "e" }] }],
		[
			"ADD over the item limit",
			{ goal: { title: "g", summary: "m", acceptance: "d" }, add: [{ phase: "P", title: "t", detail: "e", minutes: 9999 }] },
		],
		["empty goal", { goal: { title: "", summary: "m", acceptance: "d" }, add: [{ phase: "P", title: "t", detail: "e", minutes: 5 }] }],
		["mutation of an empty list", { start_id: "t1" }],
	])("blocks edit after a rejected todo: %s", async (_name, input) => {
		const { call } = gate();
		await call("todo", input as Record<string, unknown>);
		expect((await call("edit", { input: "x" }))?.block).toBe(true);
	});

	test("blocks edit once every item is closed, until a todo in the same message starts a new round", async () => {
		const { call, session } = gate();
		await runPersisted(session, valid);
		await runPersisted(session, { drop_ids: ["t1"] });
		expect((await call("edit", { input: "x" }))?.reason).toContain("Every item of this todo round is completed or abandoned");
		await call("todo", { add: [{ phase: "Q", title: "u", detail: "e", minutes: 5 }] });
		expect((await call("edit", { input: "x" }))?.block).toBe(true);
		await call("todo", {
			goal: { title: "g2", summary: "m", acceptance: "d" },
			add: [{ phase: "Q", title: "u", detail: "e", minutes: 5 }],
		});
		expect(await call("edit", { input: "x" })).toBeUndefined();
		await call("todo", { drop_ids: ["t1"] });
		expect((await call("edit", { input: "x" }))?.block).toBe(true);
	});

	test.each(["read", "grep", "glob", "find", "todo"])("lets %s through on an empty list and after a closed round", async (tool) => {
		const { call, session } = gate();
		expect(await call(tool, {})).toBeUndefined();
		await runPersisted(session, valid);
		await runPersisted(session, { drop_ids: ["t1"] });
		expect(await call(tool, {})).toBeUndefined();
	});

	test.each(["edit", "write", "bash", "eval", "ast_grep", "web_search", "ask", "wait", "yield", "mcp__any_tool"])(
		"blocks %s on an empty list and after a closed round, not while an item is open",
		async (tool) => {
			const { call, session } = gate();
			expect((await call(tool, {}))?.reason).toStartWith(INIT_BLOCK);
			await runPersisted(session, valid);
			expect(await call(tool, {})).toBeUndefined();
			await runPersisted(session, { drop_ids: ["t1"] });
			expect((await call(tool, {}))?.reason).toStartWith(CLOSED_BLOCK);
		},
	);

	test("lets edit through once the list has items, and forgets the preview when a turn ends", async () => {
		const { call, emit, session } = gate();
		await call("todo", valid);
		await emit("turn_end", { type: "turn_end" });
		expect((await call("edit", { input: "x" }))?.block).toBe(true);
		await runPersisted(session, valid);
		expect(await call("edit", { input: "x" })).toBeUndefined();
	});

	test("reads the host list, not the branch, once a todo call has executed but its result is not yet persisted", async () => {
		const { call, afterTool, session } = gate();
		expect(await call("todo", valid)).toBeUndefined();
		await runTodo(session, valid);
		await afterTool("todo");
		expect(await call("edit", { input: "x" })).toBeUndefined();
	});

	test("lets edit through on an empty list when the project config sets effects.editGate false", async () => {
		const { call } = gate(projectDir(JSON.stringify({ effects: { editGate: false } })));
		expect(await call("edit", { input: "x" })).toBeUndefined();
	});

	test.each(["edit", "write", "read", "todo"])(
		"lets %s through while the project config is invalid, so it can be repaired",
		async (tool) => {
			const { call } = gate(projectDir("{ not json"));
			expect(await call(tool, {})).toBeUndefined();
		},
	);

	test("blocks other tools with the file and the reason while the project config is invalid, even with open items", async () => {
		const cwd = projectDir("{ not json");
		const { call, session } = gate(cwd);
		await runPersisted(session, valid);
		const result = await call("bash", { command: "x" });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain(`Project config ${join(cwd, ".omp", "todo-ng.json")} is invalid: is not valid JSON`);
	});
});

describe("planning scope", () => {
	const role = (name: string) => (id: string) => subAgent(id, name);

	test.each(["flow:worker", "task:readonly", "mentor:default"])(
		"a %s subagent with edit gets no planning reminder and edits on an empty list",
		async (name) => {
			const { call, prompt, afterTool } = gate(undefined, role(name), ["read", "edit"]);
			expect(await prompt()).toBeUndefined();
			expect(await afterTool("read")).toBeUndefined();
			expect(await call("edit", { input: "x" })).toBeUndefined();
		},
	);

	test("a flow:worker is not gated even while the project config is invalid", async () => {
		const { call } = gate(projectDir("{ not json"), role("flow:worker"), ["read", "edit"]);
		expect(await call("bash", { command: "x" })).toBeUndefined();
	});

	test("a session without edit gets no planning reminder", async () => {
		const { prompt, afterTool } = gate(undefined, mainAgent, ["read", "todo"]);
		expect(await prompt()).toBeUndefined();
		expect(await afterTool("read")).toBeUndefined();
	});

	test("a main session whose todo tool is disabled is neither reminded nor gated", async () => {
		const { call, prompt } = gate(undefined, mainAgent, ["read", "edit"]);
		expect(await prompt()).toBeUndefined();
		expect(await call("edit", { input: "x" })).toBeUndefined();
	});

	test("an edit-capable task subagent is reminded and gated before its todo is restored", async () => {
		const { call, prompt } = gate(undefined, role("task:mid"), ["read", "edit"]);
		expect((await prompt())?.message.content).toContain(INIT_BLOCK);
		expect((await call("edit", { input: "x" }))?.reason).toStartWith(INIT_BLOCK);
		const fresh = gate(undefined, role("task:mid"), ["read", "edit"]);
		expect((await fresh.afterTool("read"))?.additionalContext).toContain(INIT_BLOCK);
	});

	test("a subagent whose todo is not restored under effects.editGate false gets no planning reminder", async () => {
		const { prompt } = gate(projectDir(JSON.stringify({ effects: { editGate: false } })), role("task:mid"), ["read", "edit"]);
		expect(await prompt()).toBeUndefined();
	});
});

describe("planning injection granularity, deduplication and recovery", () => {
	const t0 = Date.parse("2026-11-22T01:00:00.000Z");

	test("does not double-inject on todo tool_result or following non-todo tools in the same or next turn", async () => {
		setSystemTime(t0);
		const { call, afterTool, emit, prompt, persistPromptMessage, session } = gate();
		const initial = await prompt();
		expect(initial?.message.content).toContain(`Current time: ${formatDateTime(t0)}`);
		expect(initial?.message.content).toContain("Todo is empty");
		persistPromptMessage(initial);

		await call("todo", multi);
		await runTodo(session, multi);
		expect(await afterTool("todo")).toBeUndefined();
		expect(await afterTool("edit")).toBeUndefined();

		await emit("turn_start", { type: "turn_start" });
		await runPersisted(session, { explain: [{ id: "t2", note: "Refined active criteria" }] });
		expect(await afterTool("todo")).toBeUndefined();
		await emit("turn_start", { type: "turn_start" });
		expect(await afterTool("read")).toBeUndefined();
		expect(await afterTool("bash")).toBeUndefined();
	});

	test("tells the model at the next prompt that a finished round needs a new todo, once, and again after compaction", async () => {
		setSystemTime(t0);
		const { prompt, persistPromptMessage, session, manager } = gate();
		await runPersisted(session, multi);
		persistPromptMessage(await prompt());
		await runPersisted(session, { done_id: "t2" });
		await runPersisted(session, { drop_ids: ["t3"] });
		const finished = await prompt();
		expect(finished?.message.content).toContain("Every item of this todo round is completed or abandoned");
		expect(finished?.message.content).not.toContain("Check that this todo matches");
		persistPromptMessage(finished);
		expect(await prompt()).toBeUndefined();

		const keptId = manager.appendMessage({ role: "user", content: "next turn", timestamp: t0 });
		manager.appendCompaction("Compacted history", "Compacted", keptId, 40_000);
		const recovered = (await prompt())?.message.content ?? "";
		expect(recovered).toContain("Ship compact planning");
		expect(recovered).toContain('Closed phases: "Setup" (1/1), "Build" (2/2)');
		expect(recovered).not.toContain("Detailed explanation of already finished setup task");
		expect(recovered).toContain("Every item of this todo round is completed or abandoned");
		expect(recovered).not.toContain("Check that this todo matches");
	});

	test("atPrompt delivers compact active view when state changed and stays silent when only wall-clock time advances", async () => {
		setSystemTime(t0);
		const { prompt, persistPromptMessage, session } = gate();
		await runPersisted(session, multi);

		const first = await prompt();
		expect(first).toBeDefined();
		const text = first?.message.content ?? "";
		expect(text).toContain(`<system-reminder source="${PLANNING_SOURCE}">`);
		expect(text).toContain(`Current time: ${formatDateTime(t0)}`);
		expect(text).toContain("Ship compact planning");
		expect(text).toContain('"Setup" (1/1)');
		expect(text).toContain('"Active task"');
		expect(text).toContain(`started ${formatClock(t0, t0)}, due by ${formatClock(t0 + 30 * 60_000, t0)}`);
		expect(text).toContain("Detailed explanation of current in-progress task");
		expect(text).toContain('"Pending task"');
		expect(text).not.toContain("Detailed explanation of upcoming pending task");
		expect(text).not.toContain("Detailed explanation of already finished setup task");
		persistPromptMessage(first);

		setSystemTime(t0 + 5 * 60_000);
		expect(await prompt()).toBeUndefined();
	});

	test("restores the goal, progress and open items once after compaction, with closed items reduced to a count", async () => {
		setSystemTime(t0);
		const { prompt, afterTool, emit, persistPromptMessage, persistAdditionalContext, session, manager } = gate();
		await runPersisted(session, multi);
		const before = await prompt();
		persistPromptMessage(before);

		setSystemTime(t0 + 10 * 60_000);
		const keptUserId = manager.appendMessage({ role: "user", content: "keep going", timestamp: t0 + 10 * 60_000 });
		manager.appendCompaction("Compacted earlier work", "Compacted", keptUserId, 50_000);

		const recovery = await afterTool("read");
		const body = recovery?.additionalContext ?? "";
		expect(body).toContain(`Current time: ${formatDateTime(t0 + 10 * 60_000)}`);
		expect(body).toContain("Verified end-to-end");
		expect(body).toContain('Closed phases: "Setup" (1/1)');
		expect(body).not.toContain('"Done task"');
		expect(body).not.toContain("Detailed explanation of already finished setup task");
		expect(body).toContain('"Active task"');
		expect(body).toContain("Detailed explanation of current in-progress task");
		expect(body).toContain('"Pending task"');
		expect(body).toContain("Detailed explanation of upcoming pending task");

		expect(await afterTool("bash")).toBeUndefined();

		persistAdditionalContext(recovery);
		await emit("turn_start", { type: "turn_start" });
		setSystemTime(t0 + 12 * 60_000);
		expect(await afterTool("read")).toBeUndefined();
		expect(await prompt()).toBeUndefined();
	});

	test("hands the snapshot to the retry after an overflow compaction, and not again on the next tool result", async () => {
		setSystemTime(t0);
		const { prompt, afterTool, emit, persistPromptMessage, session, manager, steered } = gate();
		await runPersisted(session, multi);
		persistPromptMessage(await prompt());
		await emit("turn_start", { type: "turn_start" });

		const keptId = manager.appendMessage({ role: "user", content: "keep going", timestamp: t0 });
		await emit("auto_compaction_start", { type: "auto_compaction_start", reason: "overflow", action: "remote" });
		manager.appendCompaction("Compacted earlier work", "Compacted", keptId, 50_000);
		await emit("session_compact", { type: "session_compact" });

		expect(steered).toHaveLength(1);
		const [message] = steered;
		expect(message?.content).toContain(`<system-reminder source="${PLANNING_SOURCE}">`);
		expect(message?.content).toContain("Detailed explanation of upcoming pending task");
		manager.appendCustomMessageEntry(message?.customType ?? "", message?.content ?? "", false, undefined, "agent");

		await emit("turn_start", { type: "turn_start" });
		expect(await afterTool("read")).toBeUndefined();
	});

	test("detects out-of-band /todo-ng edit on a pending item and surfaces its updated explanation immediately", async () => {
		setSystemTime(t0);
		const { afterTool, prompt, persistPromptMessage, session } = gate();
		await runPersisted(session, multi);
		const first = await prompt();
		persistPromptMessage(first);

		setSystemTime(t0 + 3 * 60_000);
		const edited = saveTodoEdit(session, {
			kind: "explain",
			id: "t3",
			explanation: "Human-updated acceptance criteria for pending task",
		});
		expect(edited.kind).toBe("saved");

		const delivered = await afterTool("read");
		expect(delivered?.additionalContext).toContain("Human-updated acceptance criteria for pending task");
	});

	test("restores the open items at before_agent_start after compaction and branch_summary, and stays silent on unreadable remote compaction", async () => {
		setSystemTime(t0);
		const { prompt, persistPromptMessage, session, manager } = gate();
		await runPersisted(session, multi);
		persistPromptMessage(await prompt());

		setSystemTime(t0 + 15 * 60_000);
		const keptId = manager.appendMessage({ role: "user", content: "next turn", timestamp: t0 + 15 * 60_000 });
		manager.appendCompaction("Compacted history", "Compacted", keptId, 40_000);
		const recovered = await prompt();
		expect(recovered?.message.content).not.toContain('"Done task"');
		expect(recovered?.message.content).toContain("Detailed explanation of upcoming pending task");
		persistPromptMessage(recovered);
		expect(await prompt()).toBeUndefined();

		setSystemTime(t0 + 20 * 60_000);
		manager.branchWithSummary(keptId, "Switched branch summary");
		const branchRecovered = await prompt();
		expect(branchRecovered?.message.content).toContain("Detailed explanation of upcoming pending task");
		persistPromptMessage(branchRecovered);
		expect(await prompt()).toBeUndefined();
	});

	test("registers omp-todo-ng compact handoff with empty-list gating and active-list claim", async () => {
		const { emit, session, manager } = gate();
		const coordinator = getSharedCompactCoordinator();
		expect(coordinator.listPluginIds()).toContain("omp-todo-ng");

		const emptyPruneReport = {
			totalInputPaths: 0,
			strippedQueryCount: 0,
			filteredNoiseCount: 0,
			keptUniqueCandidateCount: 0,
			selectedCount: 0,
			repoSourcePathsSelected: [],
			selectedPaths: [],
		};
		const emptySnapshot = coordinator.prepareSnapshot(
			{ cwd: "/tmp/todo-ng-planning-tests", branchEntries: manager.getBranch(), messagesToSummarize: [] },
			emptyPruneReport,
		);
		expect(emptySnapshot.inactiveStatefulPluginIds).toContain("omp-todo-ng");
		expect(emptySnapshot.activeHandoffs.some((h) => h.pluginId === "omp-todo-ng")).toBe(false);
		const emptyClaimLine = emptySnapshot.compactingResult.context?.find((line) => line.startsWith("harness-provided [omp-todo-ng]"));
		expect(emptyClaimLine).toBeDefined();
		expect(emptyClaimLine).toContain("currently empty");
		expect(emptyClaimLine).not.toContain("\n");

		await runPersisted(session, multi);
		await emit("session_before_compact", {
			type: "session_before_compact",
			branchEntries: manager.getBranch(),
			preparation: {
				messagesToSummarize: [],
				turnPrefixMessages: [],
				recentMessages: [],
				fileOps: { read: new Set(), edited: new Set(), written: new Set() },
			},
		});
		const prepared = coordinator.getLastPrepared(manager);
		const handoff = prepared?.activeHandoffs.find((h) => h.pluginId === "omp-todo-ng");
		expect(handoff).toBeDefined();
		expect(handoff?.injection).toEqual({ source: PLANNING_SOURCE, delivery: "plugin-managed" });
		expect(handoff?.claim).toContain("2 phases, 3 items");
		expect(handoff?.claim).toContain(`source="${PLANNING_SOURCE}"`);
		expect(prepared?.compactingResult.context?.join("\n")).toContain("[omp-todo-ng]");

		const branchOnly = coordinator.prepareSnapshot(
			{ cwd: "/tmp/todo-ng-planning-tests", branchEntries: manager.getBranch(), messagesToSummarize: [] },
			emptyPruneReport,
		);
		expect(branchOnly.activeHandoffs.find((h) => h.pluginId === "omp-todo-ng")?.claim).toContain("2 phases, 3 items");
	});

	test("surfaces overdue active items once mid-turn, re-sends them on later prompts only when the view changed, until resolved, respecting effects.overtime", async () => {
		setSystemTime(t0);
		const { afterTool, emit, prompt, persistPromptMessage, persistAdditionalContext, session } = gate();
		await runPersisted(session, multi);
		persistPromptMessage(await prompt());

		setSystemTime(t0 + 31 * 60_000);
		const midTurn = await afterTool("read");
		expect(midTurn?.additionalContext).toContain("Overdue active item(s) (1):");
		expect(midTurn?.additionalContext).toContain('[t2] "Active task"');
		expect(midTurn?.additionalContext).toContain("Presume the approach is at fault");
		persistAdditionalContext(midTurn);

		expect(await afterTool("bash")).toBeUndefined();
		expect(await prompt()).toBeUndefined();

		setSystemTime(t0 + 32 * 60_000);
		const nextTurn = await prompt();
		expect(nextTurn?.message.content).toContain("Overdue active item(s) (1):");
		persistPromptMessage(nextTurn);

		setSystemTime(t0 + 33 * 60_000);
		const followingTurn = await prompt();
		expect(followingTurn?.message.content).toContain("Overdue active item(s) (1):");
		persistPromptMessage(followingTurn);

		await runPersisted(session, { done_id: "t2" });
		persistPromptMessage(await prompt());
		expect(await prompt()).toBeUndefined();

		await emit("turn_start", { type: "turn_start" });
		const off = gate(projectDir(JSON.stringify({ effects: { overtime: false } })));
		await runPersisted(off.session, multi);
		off.persistPromptMessage(await off.prompt());
		setSystemTime(t0 + 90 * 60_000);
		expect(await off.afterTool("read")).toBeUndefined();
		expect(await off.prompt()).toBeUndefined();
	});
});
