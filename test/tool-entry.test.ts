import { afterEach, describe, expect, test } from "bun:test";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import todoNg, { TODO_TOOL_DEFINITION } from "../index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { omompTool } from "../omomp-shared/tool-entry.ts";
import { registerPlanning } from "../src/planning.ts";
import type { TodoNgDetails } from "../src/tool.ts";
import { collectInto, type HostHandlers, hostLogger, hostSession, mainAgent, subAgent, todoResultMessage } from "./host.ts";

const registered: { id: string; ref: AgentRef }[] = [];

afterEach(() => {
	for (const { id, ref } of registered.splice(0)) AgentRegistry.global().unregister(id, ref);
});

function createRegisteredHarness(cwd = "/tmp/todo-ng-entry-tests") {
	const manager = SessionManager.inMemory(cwd);
	const base = hostSession(manager);
	const session = Object.assign(Object.setPrototypeOf(base, AgentSession.prototype) as AgentSession, {
		getEnabledToolNames: () => ["edit", "todo"],
	});
	const agentId = `entry-${crypto.randomUUID()}`;
	const ref = AgentRegistry.global().register({ id: agentId, displayName: "Entry test", kind: "main", session });
	registered.push({ id: agentId, ref });
	const ctx = stubExtensionContext({ cwd, sessionManager: manager, model: undefined, agent: mainAgent(agentId) });
	const tool = omompTool(TODO_TOOL_DEFINITION);
	const call = async (params: unknown): Promise<AgentToolResult<TodoNgDetails>> => {
		const result = await tool.execute("call-1", params as never, undefined, undefined, ctx);
		manager.appendMessage(todoResultMessage(result.details, Date.now(), result.isError === true));
		return result;
	};
	return { call, session, ctx };
}

async function restoredTools(name: string): Promise<AgentTool[]> {
	const handlers: HostHandlers = new Map();
	await todoNg(
		stubExtensionApi({
			on: collectInto(handlers),
			registerTool: () => {},
			registerCommand: () => {},
			registerShortcut: () => {},
			registerMessageRenderer: () => {},
			events: new EventBus(),
			logger: hostLogger(),
		}),
	);

	const manager = SessionManager.inMemory("/tmp/todo-ng-subagent-restore");
	const base = hostSession(manager);
	let rpcTools: AgentTool[] = [];
	let hook: (() => Promise<void>) | undefined;
	const session = Object.assign(Object.setPrototypeOf(base, AgentSession.prototype) as AgentSession, {
		getEnabledToolNames: () => ["edit"],
		getAllToolNames: () => ["edit"],
		getAllToolInfos: () => [],
		setActiveToolsByName: async () => {},
		refreshRpcHostTools: async (tools: AgentTool[]) => {
			rpcTools = tools;
		},
		agent: {
			addBeforeModelCallHook: (fn: () => Promise<void>) => {
				hook = fn;
			},
		},
	});
	const agentId = `sub-${crypto.randomUUID()}`;
	const ref = AgentRegistry.global().register({ id: agentId, displayName: "Sub", kind: "sub", session });
	registered.push({ id: agentId, ref });
	const ctx = stubExtensionContext({
		cwd: "/tmp/todo-ng-subagent-restore",
		sessionManager: manager,
		model: undefined,
		agent: subAgent(agentId, name),
	});

	for (const handler of handlers.get("before_agent_start") ?? []) await handler({ type: "before_agent_start" }, ctx);
	if (hook === undefined) throw new Error("Expected a before-model-call hook on the subagent");
	await hook();
	return rpcTools;
}

function textOf(result: AgentToolResult<TodoNgDetails>): string {
	const part = result.content[0];
	return part?.type === "text" ? part.text : "";
}

describe("todo rules behind the omompTool entry", () => {
	test("refuses view with mutation, commit without done_id, and a blank commit message on a completion", async () => {
		const { call } = createRegisteredHarness();
		const blankCommitMessage = await call({ done_id: "t1", commit: { message: "   ", paths: ["a.txt"] } });
		expect(blankCommitMessage.isError).toBe(true);
		expect(textOf(blankCommitMessage)).toContain("Validation failed");

		const viewPlusMutation = await call({ view: "Phase 1", start_id: "t1" });
		expect(viewPlusMutation.isError).toBe(true);
		expect(textOf(viewPlusMutation)).toContain("Cannot combine view with todo updates");

		const commitWithoutDone = await call({ commit: { message: "orphan" } });
		expect(commitWithoutDone.isError).toBe(true);
		expect(textOf(commitWithoutDone)).toContain("commit is only valid with done_id");
	});

	test("accepts strict-schema placeholders on mutations: drop_ids: [''], blank commit without done_id, and default view", async () => {
		const { call, session } = createRegisteredHarness();
		const created = await call({
			goal: { title: "Strict schema", summary: "Verify placeholders", acceptance: "Todo succeeds" },
			add: [{ phase: "Build", title: "Implement step", detail: "Do work", minutes: 10 }],
			start_id: "",
			done_id: "",
			commit: { message: "", paths: ["."] },
			drop_ids: [""],
			view: "current",
		});
		expect(created.isError).toBeUndefined();
		expect(session.getTodoPhases()[0]?.tasks[0]?.status).toBe("in_progress");

		const updated = await call({
			add: [{ phase: "Build", title: "Verify step", detail: "Verify work", minutes: 5 }],
			done_id: "",
			commit: { message: "   ", paths: [""] },
			drop_ids: ["  "],
			view: "all",
		});
		expect(updated.isError).toBeUndefined();
		expect(session.getTodoPhases()[0]?.tasks).toHaveLength(2);
	});

	test("planning edit-gate preview accepts empty optional fields and rejects empty array elements", async () => {
		const handlers: HostHandlers = new Map();
		registerPlanning(stubExtensionApi({ on: collectInto(handlers), events: new EventBus(), logger: hostLogger() }));
		const { session, ctx } = createRegisteredHarness();
		const emitToolCall = async (toolName: string, input: Record<string, unknown>) => {
			let last: unknown;
			for (const handler of handlers.get("tool_call") ?? []) {
				last = (await handler({ type: "tool_call", toolName, toolCallId: crypto.randomUUID(), input }, ctx)) ?? last;
			}
			return last as { block?: boolean } | undefined;
		};

		await emitToolCall("todo", {
			goal: { title: "g", summary: "m", acceptance: "d" },
			add: [{ phase: "   ", title: "Step", detail: "Do step", minutes: 5 }],
			start_id: "",
			drop_ids: [],
		});
		expect(await emitToolCall("edit", { path: "a.ts" })).toBeUndefined();

		expect(session.sessionManager).toBeDefined();
		for (const handler of handlers.get("turn_end") ?? []) await handler({ type: "turn_end" }, ctx);

		await emitToolCall("todo", {
			goal: { title: "g", summary: "m", acceptance: "d" },
			add: [{ phase: "P", title: "Step", detail: "Do step", minutes: 5 }],
			drop_ids: ["t1", ""],
		});
		expect((await emitToolCall("edit", { path: "a.ts" }))?.block).toBe(true);
	});

	test("a subagent without a registered todo gets it back as an omompTool RPC host tool", async () => {
		const rpcTools = await restoredTools("task");
		expect(rpcTools.map((tool) => [tool.name, tool.lenientArgValidation])).toEqual([["todo", true]]);
		const viewResult = await rpcTools[0]?.execute("sub-1", { view: "", drop_ids: [] });
		expect(viewResult?.isError).not.toBe(true);
	});

	test.each(["flow:worker", "task:readonly", "mentor:default", "swarm:orchestrator"])(
		"a %s subagent with edit does not get todo back",
		async (name) => {
			expect(await restoredTools(name)).toEqual([]);
		},
	);
});
