import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AgentSession,
	type ExtensionAgentIdentity,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionEvent,
	type MessageRenderer,
	type SessionEntry,
	type ToolCallEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoPhase as HostTodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { enterCompactionBarrier, releaseCompactionBarrier } from "../omomp-shared/compact-handoff.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import {
	parseTodoOvertimeReport,
	TODO_OVERTIME_EVENT,
	type TodoOvertime,
	type TodoOvertimeOutcome,
} from "../omomp-shared/todo-overtime.ts";
import { foldBranch } from "../src/branch.ts";
import { commitTodoState } from "../src/commit.ts";
import { registerOvertime, renderOvertime } from "../src/overtime.ts";
import { registerPlanning } from "../src/planning.ts";
import {
	elapsedOf,
	OVERTIME_TYPE,
	overtimeDetailsSchema,
	type Progress,
	stateOf,
	type TodoItem,
	type TodoNgState,
	type TodoStatus,
	transition,
} from "../src/state.ts";
import {
	appendStateResult,
	collectInto,
	type HostHandlers,
	hostLogger,
	inertTimer,
	mainAgent,
	renderersInto,
	runPersisted,
	subAgent,
} from "./host.ts";
import { paintRows } from "./paint.ts";

const epoch = Date.parse("2026-10-15T12:00:00.000Z");
const title = "Deliver the full task";
type Warning = Extract<SessionEntry, { type: "custom_message" }>;

const stateOfManager = (manager: SessionManager): TodoNgState => foldBranch(manager.getBranch()).state;

function projectDir(config: string): string {
	const dir = mkdtempSync(join(tmpdir(), "todo-ng-overtime-"));
	mkdirSync(join(dir, ".omp"));
	writeFileSync(join(dir, ".omp", "todo-ng.json"), config);
	return dir;
}

function estimatedState(minutes = 1, budgetId = "original-budget", runningSince = epoch, elapsedMs = 0): TodoNgState {
	return stateOf({ kind: "set", goal: { objective: "Deliver the task", measure: "Observable behavior", doneWhen: "All criteria hold" } }, [
		{
			name: "Delivery",
			items: [
				{
					id: "t1",
					title,
					explanation: { kind: "explained", text: "Implement without reducing scope" },
					estimate: { kind: "estimated", budgetId, minutes },
					progress: { status: "in_progress", startedAt: epoch, elapsedMs, runningSince },
					commit: null,
					tailRule: null,
				},
			],
		},
	]);
}

function itemOf(manager: SessionManager): TodoItem {
	const state = stateOfManager(manager);
	if (state.kind !== "list") throw new Error("Expected a task in the authority branch");
	const item = state.phases.flatMap((phase) => phase.items).find((candidate) => candidate.title === title);
	if (item === undefined) throw new Error("Expected the original task");
	return item;
}

function progressOf(manager: SessionManager): Progress {
	return itemOf(manager).progress;
}

function warnings(manager: SessionManager): Warning[] {
	return manager.getBranch().filter((entry): entry is Warning => entry.type === "custom_message" && entry.customType === OVERTIME_TYPE);
}

function warningDetails(manager: SessionManager) {
	expect(warnings(manager)).toHaveLength(1);
	return overtimeDetailsSchema.parse(warnings(manager)[0]?.details);
}

class DeadlineClock {
	now = epoch;
	#scheduled = new Map<Timer, { at: number; run: () => void }>();

	constructor() {
		setSystemTime(this.now);
	}

	setTimeout: ExtensionContext["setTimeout"] = (callback, ms = 0, ...args) => {
		const handle = inertTimer();
		this.#scheduled.set(handle, { at: this.now + ms, run: () => callback(...args) });
		return handle;
	};

	clearTimer: ExtensionContext["clearTimer"] = (handle) => {
		this.#scheduled.delete(handle);
	};

	get deadlines(): number[] {
		return [...this.#scheduled.values()].map((timer) => timer.at).sort((left, right) => left - right);
	}

	captureNext(): () => void {
		const next = [...this.#scheduled.values()].sort((left, right) => left.at - right.at)[0];
		if (next === undefined) throw new Error("Expected a future deadline");
		return next.run;
	}

	async advanceTo(target: number): Promise<void> {
		if (target < this.now) throw new Error("The test clock must not run backwards");
		for (;;) {
			const next = [...this.#scheduled.entries()]
				.filter(([, timer]) => timer.at <= target)
				.sort(([, left], [, right]) => left.at - right.at)[0];
			if (next === undefined) break;
			const [handle, timer] = next;
			this.now = timer.at;
			setSystemTime(this.now);
			this.#scheduled.delete(handle);
			timer.run();
			for (let tick = 0; tick < 5; tick++) await Promise.resolve();
		}
		this.now = target;
		setSystemTime(this.now);
		await Promise.resolve();
	}
}

async function withScheduler(
	run: (fixture: SchedulerFixture) => Promise<void>,
	cwd = "/tmp/overtime-regression",
	identity: (id: string) => ExtensionAgentIdentity = subAgent,
	tools: readonly string[] = ["edit", "todo"],
	withPlanning = false,
): Promise<void> {
	const fixture = new SchedulerFixture(cwd, identity, tools, withPlanning);
	try {
		await fixture.emit({ type: "session_start" });
		await run(fixture);
		expect(fixture.errors).toEqual([]);
	} finally {
		try {
			await fixture.emit({ type: "session_shutdown" });
		} finally {
			AgentRegistry.global().unregister(fixture.agentId, fixture.ref);
			setSystemTime();
		}
	}
}

class SchedulerFixture {
	readonly clock = new DeadlineClock();
	readonly agentId = `overtime-regression-${crypto.randomUUID()}`;
	readonly errors: string[] = [];
	readonly deliveries: unknown[] = [];
	readonly handlers: HostHandlers = new Map();
	readonly renderers = new Map<string, MessageRenderer>();
	idle = true;
	holdAsides = false;
	readonly #held: (() => void)[] = [];
	manager = SessionManager.inMemory("/tmp/overtime-regression");
	phases: HostTodoPhase[] = [];

	get session(): AgentSession {
		const manager = this.manager;
		const session = {
			sessionManager: manager,
			getTodoPhases: () => structuredClone(this.phases),
			setTodoPhases: (phases: HostTodoPhase[]) => {
				this.phases = structuredClone(phases);
			},
			getEnabledToolNames: () => [...this.tools],
			getActiveToolNames: () => [...this.tools],
			getToolByName: () => undefined,
		};
		return Object.setPrototypeOf(session, AgentSession.prototype) as AgentSession;
	}

	bound = this.session;

	readonly ref: AgentRef;

	readonly api = stubExtensionApi({
		on: collectInto(this.handlers),
		events: new EventBus(),
		registerMessageRenderer: renderersInto(this.renderers),
		sendMessage: ((message, options) => {
			if (typeof message === "string") throw new Error("Expected a structured overtime warning");
			this.deliveries.push(options);
			const append = (): void => {
				this.manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details, message.attribution);
			};
			if (this.holdAsides) this.#held.push(append);
			else append();
		}) satisfies ExtensionAPI["sendMessage"],
		logger: hostLogger((message) => {
			this.errors.push(message);
		}),
	});

	constructor(
		readonly cwd: string,
		readonly identity: (id: string) => ExtensionAgentIdentity,
		readonly tools: readonly string[] = ["edit", "todo"],
		withPlanning = false,
	) {
		this.ref = AgentRegistry.global().register({
			id: this.agentId,
			displayName: "Overtime regression",
			kind: identity(this.agentId).kind,
			session: this.bound,
		});
		registerOvertime(this.api);
		if (withPlanning) registerPlanning(this.api);
	}

	releaseAsides(): void {
		this.holdAsides = false;
		for (const append of this.#held.splice(0)) append();
	}

	async emit(event: ExtensionEvent): Promise<unknown> {
		const ctx = stubExtensionContext({
			cwd: this.cwd,
			agent: this.identity(this.agentId),
			sessionManager: this.manager,
			model: undefined,
			isIdle: () => this.idle,
			setTimeout: this.clock.setTimeout,
			clearTimer: this.clock.clearTimer,
		});
		let last: unknown;
		for (const handler of this.handlers.get(event.type) ?? []) last = (await handler(event, ctx)) ?? last;
		await Promise.resolve();
		return last;
	}

	callTool(toolName: string, input: Record<string, unknown> = {}): Promise<ToolCallEventResult | undefined> {
		return this.emit({
			type: "tool_call",
			toolName,
			toolCallId: crypto.randomUUID(),
			input,
		}) as Promise<ToolCallEventResult | undefined>;
	}

	appendToolResult(toolName: string, isError = false): void {
		this.manager.appendMessage({
			role: "toolResult",
			toolCallId: crypto.randomUUID(),
			toolName,
			content: [{ type: "text", text: isError ? "error" : "ok" }],
			details: undefined,
			isError,
			timestamp: this.clock.now,
		});
	}

	async append(state: TodoNgState): Promise<void> {
		commitTodoState(this.session, state);
		appendStateResult(this.manager, state, this.clock.now);
		await this.toolEnd("todo");
	}

	async moveTo(status: TodoStatus): Promise<void> {
		const state = stateOfManager(this.manager);
		if (state.kind !== "list") throw new Error("Expected a list to move");
		const now = this.clock.now;
		const waits = foldBranch(this.manager.getBranch()).waits;
		await this.append(
			stateOf(
				state.goal,
				state.phases.map((phase) => ({
					...phase,
					items: phase.items.map((item) => ({ ...item, progress: transition(item.progress, status, now, waits) })),
				})),
			),
		);
	}

	async toolEnd(toolName: string): Promise<unknown> {
		return this.emit({
			type: "tool_result",
			toolCallId: crypto.randomUUID(),
			toolName,
			input: {},
			content: [],
			details: undefined,
			isError: false,
		});
	}

	async askStart(toolCallId: string): Promise<void> {
		this.manager.appendCustomEntry("tool_execution_start", {
			toolCallId,
			toolName: "ask",
			startedAt: new Date(this.clock.now).toISOString(),
		});
		await this.emit({ type: "tool_execution_start", toolCallId, toolName: "ask", args: {} });
	}

	async askAnswered(toolCallId: string): Promise<void> {
		const message = {
			role: "toolResult" as const,
			toolName: "ask",
			toolCallId,
			content: [{ type: "text" as const, text: "User answers:\nq: A" }],
			details: { results: [] },
			isError: false,
			timestamp: this.clock.now,
		};
		this.manager.appendMessage(message);
		await this.emit({ type: "message_end", message });
	}
}

describe("overtime deadline scheduling", () => {
	test("a main session stays quiet until the deadline and journals exactly one warning", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState());
				expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
				const originalCallback = fixture.clock.captureNext();
				await fixture.clock.advanceTo(epoch + 59_999);
				expect(warnings(fixture.manager)).toEqual([]);
				await fixture.clock.advanceTo(epoch + 60_000);
				expect(warningDetails(fixture.manager)).toMatchObject({
					budgetId: "original-budget",
					title,
					estimatedMinutes: 1,
					elapsedMs: 60_000,
				});
				originalCallback();
				await fixture.append(stateOfManager(fixture.manager));
				await fixture.emit({ type: "session_switch", reason: "resume", previousSessionFile: undefined });
				await fixture.clock.advanceTo(epoch + 180_000);
				expect(warnings(fixture.manager)).toHaveLength(1);
				expect(fixture.clock.deadlines).toEqual([]);
			},
			undefined,
			mainAgent,
		);
	});

	test("time spent waiting on the user in ask is not work time", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.clock.advanceTo(epoch + 20_000);
			await fixture.askStart("ask-1");
			await fixture.clock.advanceTo(epoch + 200_000);
			expect(warnings(fixture.manager)).toEqual([]);
			expect(fixture.clock.deadlines).toEqual([]);
			await fixture.askAnswered("ask-1");
			expect(elapsedOf(progressOf(fixture.manager), fixture.clock.now, foldBranch(fixture.manager.getBranch()).waits)).toBe(20_000);
			expect(fixture.clock.deadlines).toEqual([epoch + 240_000]);
			await fixture.clock.advanceTo(epoch + 239_999);
			expect(warnings(fixture.manager)).toEqual([]);
			await fixture.clock.advanceTo(epoch + 240_000);
			expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "original-budget", elapsedMs: 60_000 });
		});
	});

	test("a status change pauses and resumes the remaining budget, then completion leaves no timer", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.clock.advanceTo(epoch + 20_000);
			const beforePause = fixture.clock.captureNext();
			await fixture.moveTo("pending");
			expect(progressOf(fixture.manager)).toMatchObject({ elapsedMs: 20_000, pausedAt: epoch + 20_000 });
			expect(fixture.clock.deadlines).toEqual([]);
			await fixture.clock.advanceTo(epoch + 100_000);
			beforePause();
			expect(warnings(fixture.manager)).toEqual([]);
			await fixture.moveTo("in_progress");
			expect(progressOf(fixture.manager)).toMatchObject({ elapsedMs: 20_000, runningSince: epoch + 100_000 });
			expect(fixture.clock.deadlines).toEqual([epoch + 140_000]);
			await fixture.clock.advanceTo(epoch + 139_999);
			expect(warnings(fixture.manager)).toEqual([]);
			const beforeCompletion = fixture.clock.captureNext();
			await fixture.moveTo("completed");
			expect(elapsedOf(progressOf(fixture.manager), fixture.clock.now)).toBe(59_999);
			expect(fixture.clock.deadlines).toEqual([]);
			await fixture.clock.advanceTo(epoch + 200_000);
			beforeCompletion();
			expect(warnings(fixture.manager)).toEqual([]);
			expect(fixture.clock.deadlines).toEqual([]);
		});
	});

	test("the deadline follows the host list before the todo result reaches the branch", async () => {
		await withScheduler(async (fixture) => {
			commitTodoState(fixture.session, estimatedState());
			await fixture.toolEnd("todo");
			expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
			await fixture.clock.advanceTo(epoch + 60_000);
			expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "original-budget", elapsedMs: 60_000 });
		});
	});

	test("an earlier revised budget retains elapsed work and warns at its revised deadline", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState(3));
			const obsoleteCallback = fixture.clock.captureNext();
			await fixture.clock.advanceTo(epoch + 30_000);
			const previous = itemOf(fixture.manager).progress;
			if (previous.status !== "in_progress") throw new Error("Expected the original item to be running");
			await fixture.append(estimatedState(1, "revised-budget", previous.runningSince ?? epoch, previous.elapsedMs));
			expect(elapsedOf(progressOf(fixture.manager), fixture.clock.now)).toBe(30_000);
			expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
			obsoleteCallback();
			await fixture.clock.advanceTo(epoch + 59_999);
			expect(warnings(fixture.manager)).toEqual([]);
			await fixture.clock.advanceTo(epoch + 60_000);
			expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "revised-budget", estimatedMinutes: 1, elapsedMs: 60_000 });
			await fixture.clock.advanceTo(epoch + 119_999);
			obsoleteCallback();
			expect(warnings(fixture.manager)).toHaveLength(1);
		});
	});

	test("replacing a budget with the same deadline never warns for the obsolete budget", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.clock.advanceTo(epoch + 20_000);
			await fixture.append(estimatedState(1, "replacement-budget"));
			expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
			await fixture.clock.advanceTo(epoch + 59_999);
			expect(warnings(fixture.manager)).toEqual([]);
			await fixture.clock.advanceTo(epoch + 60_000);
			expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "replacement-budget", elapsedMs: 60_000 });
		});
	});

	test("an old callback cannot dispatch into a newly bound session", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			const oldManager = fixture.manager;
			const oldCallback = fixture.clock.captureNext();
			await fixture.clock.advanceTo(epoch + 20_000);
			fixture.manager = SessionManager.inMemory("/tmp/overtime-regression-rebound");
			await fixture.append(estimatedState(1, "new-session-budget", fixture.clock.now));
			fixture.bound = fixture.session;
			AgentRegistry.global().attachSession(fixture.agentId, fixture.bound, null, fixture.ref);
			await fixture.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
			expect(fixture.clock.deadlines).toEqual([epoch + 80_000]);
			await fixture.clock.advanceTo(epoch + 60_000);
			oldCallback();
			expect(warnings(oldManager)).toEqual([]);
			expect(warnings(fixture.manager)).toEqual([]);
			await fixture.clock.advanceTo(epoch + 80_000);
			expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "new-session-budget", elapsedMs: 60_000 });
			expect(warnings(oldManager)).toEqual([]);
		});
	});

	test("shutdown cancels deadlines and leaves stale callbacks inert", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			const staleCallback = fixture.clock.captureNext();
			await fixture.emit({ type: "session_shutdown" });
			expect(fixture.clock.deadlines).toEqual([]);
			await fixture.append(estimatedState(1, "after-shutdown-budget"));
			await fixture.clock.advanceTo(epoch + 120_000);
			staleCallback();
			expect(warnings(fixture.manager)).toEqual([]);
			expect(fixture.clock.deadlines).toEqual([]);
		});
	});

	test("a subagent's run end (yield or abort) disarms its deadline until its next run starts", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
			await fixture.emit({ type: "agent_end", messages: [] });
			expect(fixture.clock.deadlines).toEqual([]);
			await fixture.clock.advanceTo(epoch + 420_000);
			expect(warnings(fixture.manager)).toEqual([]);
			await fixture.emit({ type: "before_agent_start", reason: "prompt", prompt: "follow-up", systemPrompt: [] });
			expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "original-budget", elapsedMs: 420_000 });
		});
	});

	test("a subagent run paused for more work keeps its deadline", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.emit({ type: "agent_end", messages: [], willContinue: true, awaitingAsyncWork: true });
			expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
			await fixture.clock.advanceTo(epoch + 60_000);
			expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "original-budget", elapsedMs: 60_000 });
		});
	});

	test("an orchestrator paused on its children is warned at its deadline and woken by the warning", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState());
				await fixture.emit({ type: "agent_end", messages: [], willContinue: true, awaitingAsyncWork: true });
				await fixture.clock.advanceTo(epoch + 60_000);
				expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "original-budget", elapsedMs: 60_000 });
				expect(fixture.deliveries).toEqual([{ deliverAs: "aside", triggerTurn: true }]);
			},
			undefined,
			(id) => subAgent(id, "swarm:orchestrator"),
		);
	});

	test("a main session's run end keeps its deadline", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState());
				await fixture.emit({ type: "agent_end", messages: [] });
				expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
				await fixture.clock.advanceTo(epoch + 60_000);
				expect(warningDetails(fixture.manager)).toMatchObject({ budgetId: "original-budget", elapsedMs: 60_000 });
			},
			undefined,
			mainAgent,
		);
	});

	test("defers overtime sendMessage while compaction barrier is active and flushes on release", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);

			enterCompactionBarrier(fixture.manager);

			await fixture.clock.advanceTo(epoch + 60_000);
			expect(warnings(fixture.manager)).toEqual([]);

			releaseCompactionBarrier(fixture.manager);
			for (let tick = 0; tick < 5; tick++) await Promise.resolve();

			expect(warningDetails(fixture.manager)).toMatchObject({
				budgetId: "original-budget",
				elapsedMs: 60_000,
			});
		});
	});

	test("effects.overtime false in the project config schedules no deadline and sends no warning", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState());
				expect(fixture.clock.deadlines).toEqual([]);
				await fixture.clock.advanceTo(epoch + 180_000);
				expect(warnings(fixture.manager)).toEqual([]);
			},
			projectDir(JSON.stringify({ effects: { overtime: false } })),
		);
	});

	test("an invalid project config is logged and sends no overtime warning", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.clock.advanceTo(epoch + 180_000);
			expect(warnings(fixture.manager)).toEqual([]);
			expect(fixture.clock.deadlines).toEqual([]);
			expect(fixture.errors).toContain("todo-ng project config is invalid");
			fixture.errors.length = 0;
		}, projectDir("{ not json"));
	});

	test("delivers both idle and running overtime warnings as aside and supersedes earlier warnings using OVERTIME_TYPE", async () => {
		await withScheduler(async (fixture) => {
			fixture.idle = true;
			await fixture.append(estimatedState(1, "idle-budget"));
			await fixture.clock.advanceTo(epoch + 60_000);
			expect(fixture.deliveries).toEqual([{ deliverAs: "aside", triggerTurn: true }]);

			fixture.idle = false;
			await fixture.append(estimatedState(1, "busy-budget", fixture.clock.now));
			await fixture.clock.advanceTo(epoch + 120_000);
			expect(fixture.deliveries).toEqual([
				{ deliverAs: "aside", triggerTurn: true },
				{ deliverAs: "aside", triggerTurn: true },
			]);

			const emitted = warnings(fixture.manager);
			expect(emitted).toHaveLength(2);
			expect(emitted[0]?.content).toContain(`<system-reminder source="${OVERTIME_TYPE}">`);
			expect(emitted[1]?.content).toContain(`<system-reminder source="${OVERTIME_TYPE}">`);
			expect(emitted[1]?.content).toContain(
				`This reminder supersedes every earlier reminder from ${OVERTIME_TYPE}; only this one applies.`,
			);
			expect(emitted[0]?.content).toContain("OVERTIME FAILURE:");
			expect(emitted[0]?.content).toContain("Presume the plan or execution approach is at fault.");
			expect(emitted[1]?.content).toContain("REPEAT OVERTIME FAILURE (#2;");
			expect(emitted[1]?.content).toContain("ESCALATION: This is overrun #2.");
		});
	});

	test("tailors ownership wording for main vs subagent and escalates at overrun #3+", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(1, "main-b1"));
				await fixture.clock.advanceTo(epoch + 60_000);
				await fixture.append(estimatedState(1, "main-b2", fixture.clock.now));
				await fixture.clock.advanceTo(epoch + 120_000);
				await fixture.append(estimatedState(1, "main-b3", fixture.clock.now));
				await fixture.clock.advanceTo(epoch + 180_000);
				const emitted = warnings(fixture.manager);
				expect(emitted).toHaveLength(3);
				expect(emitted[0]?.content).toContain("proc://");
				expect(emitted[0]?.content).toContain("Report visibly to the user in assistant text");
				expect(emitted[0]?.content).not.toContain("As a subagent");
				expect(emitted[2]?.content).toContain("REPEAT OVERTIME FAILURE (#3;");
				expect(emitted[2]?.content).toContain("STOP THE LOOP: 3 consecutive overruns");
			},
			undefined,
			mainAgent,
		);

		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(1, "sub-b1"));
				await fixture.clock.advanceTo(epoch + 60_000);
				const [warning] = warnings(fixture.manager);
				expect(warning?.content).toContain("Your parent has NOT been notified of this overrun; report it through `write agent://parent`");
				expect(warning?.content).not.toContain("Report visibly to the user");
			},
			undefined,
			subAgent,
		);
	});

	const listenTo = (fixture: SchedulerFixture, outcome: TodoOvertimeOutcome = "delivered"): TodoOvertime[] => {
		const seen: TodoOvertime[] = [];
		fixture.api.events.on(TODO_OVERTIME_EVENT, (value) => {
			const report = parseTodoOvertimeReport(value);
			if (report === undefined) return;
			seen.push(report.overtime);
			report.take(Promise.resolve(outcome));
		});
		return seen;
	};

	test("reports a subagent's item at 1, 2 and 4 times its estimate as one overrun, and stops once it is completed", async () => {
		await withScheduler(async (fixture) => {
			const seen = listenTo(fixture);
			fixture.appendToolResult("read");
			const start = fixture.manager.getLeafId();
			await fixture.append(estimatedState(1, "repeat-b1"));
			await fixture.clock.advanceTo(epoch + 59_999);
			expect(seen).toEqual([]);
			await fixture.clock.advanceTo(epoch + 5 * 60_000);
			expect(seen.map(({ notice, overrun, elapsedMs }) => ({ notice, overrun, elapsedMs }))).toEqual([
				{ notice: 1, overrun: 1, elapsedMs: 60_000 },
				{ notice: 2, overrun: 1, elapsedMs: 120_000 },
				{ notice: 3, overrun: 1, elapsedMs: 240_000 },
			]);
			expect(seen[0]).toMatchObject({ agentId: fixture.agentId, phase: "Delivery", title, estimatedMinutes: 1 });
			expect(seen[2]?.spans).toEqual([{ start: String(start), end: null }]);
			const sent = warnings(fixture.manager);
			expect(sent).toHaveLength(3);
			expect(sent[0]?.content).toContain("Your parent has already been notified of this overrun automatically");
			expect(sent[2]?.content).toContain("STILL OVERRUNNING: notice #3 for this same item; 4 min spent against 1 min.");
			expect(sent[2]?.content).not.toContain("STOP THE LOOP");
			await fixture.moveTo("completed");
			await fixture.clock.advanceTo(epoch + 20 * 60_000);
			expect(seen).toHaveLength(3);
			await fixture.append(estimatedState(1, "repeat-b2", fixture.clock.now));
			await fixture.clock.advanceTo(epoch + 21 * 60_000);
			expect(seen.at(-1)).toMatchObject({ notice: 1, overrun: 2 });
		});
	});

	test("keeps reporting to the parent while the subagent has one unread warning", async () => {
		await withScheduler(async (fixture) => {
			const seen = listenTo(fixture);
			await fixture.append(estimatedState(1, "unread-b1"));
			fixture.holdAsides = true;
			await fixture.clock.advanceTo(epoch + 4 * 60_000);
			expect(seen.map(({ notice }) => notice)).toEqual([1, 2, 3]);
			expect(fixture.deliveries).toHaveLength(1);
			fixture.releaseAsides();
			await fixture.toolEnd("bash");
			expect(warnings(fixture.manager)).toHaveLength(1);
			await fixture.clock.advanceTo(epoch + 8 * 60_000);
			expect(seen.map(({ notice }) => notice)).toEqual([1, 2, 3, 4]);
			expect(warnings(fixture.manager)).toHaveLength(2);
		});
	});

	test("tells the subagent its parent was not reached, and never reports or repeats a main session's overrun", async () => {
		await withScheduler(async (fixture) => {
			listenTo(fixture, "undelivered");
			await fixture.append(estimatedState(1, "unreached"));
			await fixture.clock.advanceTo(epoch + 60_000);
			expect(warnings(fixture.manager)[0]?.content).toContain("Your parent has NOT been notified of this overrun");
		});
		await withScheduler(
			async (fixture) => {
				const seen = listenTo(fixture);
				await fixture.append(estimatedState(1, "report-main"));
				await fixture.clock.advanceTo(epoch + 8 * 60_000);
				expect(warnings(fixture.manager)).toHaveLength(1);
				expect(seen).toEqual([]);
			},
			undefined,
			mainAgent,
		);
	});

	const more = (name: string) => ({ add: [{ phase: "Delivery", title: name, detail: "Remaining work", minutes: 5 }] });

	test.each([
		["main", mainAgent],
		["sub", subAgent],
	] as const)(
		"after an overtime warning a %s session gets only read-only tools and todo until a todo call adds an item",
		async (_kind, identity) => {
			await withScheduler(
				async (fixture) => {
					const blocked = async (tool = "bash") => (await fixture.callTool(tool))?.reason;
					const demand = `the overtime warning on "${title}" requires adding todo items`;
					await fixture.append(estimatedState(1, "gate-b1"));
					expect(await blocked()).toBeUndefined();
					await fixture.clock.advanceTo(epoch + 60_000);

					for (const tool of ["bash", "edit", "write", "eval", "wait", "ask", "yield"]) expect(await blocked(tool)).toContain(demand);
					for (const tool of ["read", "grep", "glob", "find", "todo"]) expect(await blocked(tool)).toBeUndefined();

					fixture.appendToolResult("read");
					fixture.manager.appendMessage({ role: "user", content: "continue", timestamp: fixture.clock.now });
					expect(await blocked()).toContain(demand);

					for (const input of [{ explain: [{ id: "t1", note: "Audited" }] }, { view: "all" }, {}, { add: [{ title: "No minutes" }] }]) {
						await runPersisted(fixture.bound, input);
						expect(await blocked()).toContain(demand);
					}

					await runPersisted(fixture.bound, more("Remove the bottleneck"));
					expect(await blocked()).toBeUndefined();
					expect(foldBranch(fixture.manager.getBranch()).pendingOvertimeAudit).toBeNull();

					await runPersisted(fixture.bound, { done_id: "t1", start_id: "t2" });
					await fixture.toolEnd("todo");
					await fixture.clock.advanceTo(epoch + 6 * 60_000);
					expect(await blocked()).toContain('"Remove the bottleneck" (overrun #');
					await runPersisted(fixture.bound, { drop_ids: ["t2"] });
					expect(await blocked()).toContain("pass goal together with add");
					await runPersisted(fixture.bound, { goal: { title: "g", summary: "m", acceptance: "d" }, ...more("New round") });
					expect(await blocked()).toBeUndefined();
				},
				undefined,
				identity,
				undefined,
				true,
			);
		},
	);

	test("open items, start, estimate, done and drop do not lift the overtime block", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(10, "ops-b1"));
				await runPersisted(fixture.bound, {
					add: ["Second", "Third", "Fourth"].map((name) => ({ phase: "Delivery", title: name, detail: "d", minutes: 30 })),
				});
				await fixture.clock.advanceTo(epoch + 10 * 60_000);
				for (const input of [{ start_id: "t2" }, { estimate: [{ id: "t3", minutes: 20 }] }, { done_id: "t2" }, { drop_ids: ["t3"] }]) {
					expect((await runPersisted(fixture.bound, input)).isError).toBeUndefined();
					expect((await fixture.callTool("bash"))?.reason).toContain("requires adding todo items");
				}
			},
			undefined,
			mainAgent,
			undefined,
			true,
		);
	});

	test("a valid todo add earlier in the same message lifts the overtime block, other todo calls do not", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(1, "same-message"));
				await fixture.clock.advanceTo(epoch + 60_000);
				await fixture.callTool("todo", { explain: [{ id: "t1", note: "Audited" }] });
				expect((await fixture.callTool("bash"))?.block).toBe(true);
				await fixture.callTool("todo", { add: [{ phase: "Delivery", title: "Too long", detail: "d", minutes: 9999 }] });
				expect((await fixture.callTool("bash"))?.block).toBe(true);
				await fixture.callTool("todo", more("Next"));
				await fixture.callTool("todo", { view: "all" });
				expect(await fixture.callTool("bash")).toBeUndefined();
				await fixture.emit({ type: "turn_start", turnIndex: 1, timestamp: fixture.clock.now });
				expect((await fixture.callTool("bash"))?.block).toBe(true);
			},
			undefined,
			mainAgent,
			undefined,
			true,
		);
	});

	test.each([
		["overtime", undefined],
		["editGate", "requires adding todo items"],
	])("the overtime block follows effects.overtime, not effects.editGate: %s off", async (effect, expected) => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(1, "off-b1"));
				fixture.manager.appendCustomMessageEntry(OVERTIME_TYPE, "overtime", true, {
					budgetId: "off-b1",
					title,
					estimatedMinutes: 1,
					elapsedMs: 60_000,
				});
				const reason = (await fixture.callTool("bash"))?.reason;
				if (expected === undefined) expect(reason).toBeUndefined();
				else expect(reason).toContain(expected);
			},
			projectDir(JSON.stringify({ effects: { [effect]: false } })),
			mainAgent,
			undefined,
			true,
		);
	});

	test("stateless subagents and sessions without todo schedule no overtime and are never blocked by one, while todo-only main sessions still track overtime", async () => {
		const role = (name: string) => (id: string) => subAgent(id, name);
		for (const name of ["flow:worker", "task:readonly", "ssot:reviewer"]) {
			await withScheduler(
				async (fixture) => {
					await fixture.append(estimatedState(1, `stateless-${name}`));
					expect(fixture.clock.deadlines).toEqual([]);
					await fixture.clock.advanceTo(epoch + 120_000);
					expect(warnings(fixture.manager)).toEqual([]);
					fixture.manager.appendCustomMessageEntry(OVERTIME_TYPE, "inherited", true, {
						budgetId: "inherited",
						title,
						estimatedMinutes: 1,
						elapsedMs: 60_000,
					});
					expect(await fixture.callTool("wait")).toBeUndefined();
				},
				undefined,
				role(name),
				["read", "edit"],
				true,
			);
		}

		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(1, "no-todo-main"));
				expect(fixture.clock.deadlines).toEqual([]);
				await fixture.clock.advanceTo(epoch + 120_000);
				expect(warnings(fixture.manager)).toEqual([]);
			},
			undefined,
			mainAgent,
			["read", "edit"],
		);

		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(1, "todo-only-main"));
				expect(fixture.clock.deadlines).toEqual([epoch + 60_000]);
				await fixture.clock.advanceTo(epoch + 60_000);
				expect(warnings(fixture.manager)).toHaveLength(1);
			},
			undefined,
			mainAgent,
			["read", "todo"],
		);
	});

	test("suppresses redundant same-boundary planning dumps when overtime just fired, then resumes overdue directives on the next turn", async () => {
		await withScheduler(
			async (fixture) => {
				await fixture.append(estimatedState(1, "coarrive-b1"));
				const firstPrompt = (await fixture.emit({
					type: "before_agent_start",
					prompt: "go",
					reason: "prompt",
					systemPrompt: [],
				})) as { message?: { customType: string; content: string; display: false; attribution: "agent" } } | undefined;
				if (firstPrompt?.message !== undefined) {
					fixture.manager.appendCustomMessageEntry(
						firstPrompt.message.customType,
						firstPrompt.message.content,
						firstPrompt.message.display,
						undefined,
						firstPrompt.message.attribution,
					);
				}

				await fixture.clock.advanceTo(epoch + 60_000);
				expect(warnings(fixture.manager)).toHaveLength(1);

				const sameTurnTool = (await fixture.toolEnd("wait")) as { additionalContext?: string } | undefined;
				expect(sameTurnTool).toBeUndefined();

				const sameTurnPrompt = (await fixture.emit({
					type: "before_agent_start",
					prompt: "woken",
					reason: "prompt",
					systemPrompt: [],
				})) as { message?: { content: string } } | undefined;
				expect(sameTurnPrompt).toBeUndefined();

				await fixture.emit({ type: "turn_start", turnIndex: 1, timestamp: epoch + 60_000 });
				await fixture.clock.advanceTo(epoch + 120_000);
				const nextTurnTool = (await fixture.toolEnd("read")) as { additionalContext?: string } | undefined;
				expect(nextTurnTool?.additionalContext).toContain("Overdue active item(s) (1):");
			},
			undefined,
			mainAgent,
			["edit", "todo"],
			true,
		);
	});
});

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((child) => [child, ...nodesIn(child.children())]);
}

function clockOf(ms: number): string {
	const date = new Date(ms);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function renderWarning(fixture: SchedulerFixture, warning: Warning): unknown {
	const renderer = fixture.renderers.get(OVERTIME_TYPE);
	if (renderer === undefined) throw new Error("Expected a registered overtime renderer");
	return renderer(
		{
			role: "custom",
			customType: warning.customType,
			content: warning.content,
			display: warning.display,
			details: warning.details,
			timestamp: Date.parse(warning.timestamp),
		},
		{ expanded: false },
		createNoOpUIContext().theme,
	);
}

describe("overtime warning renderer", () => {
	test("a delivered warning renders as a reminder checklist of the overdue item and its overtime moment, never the system reminder", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.clock.advanceTo(epoch + 60_000);
			const [warning] = warnings(fixture.manager);
			if (warning === undefined) throw new Error("Expected the overtime warning");
			expect(warning.content).toContain(`<system-reminder source="${OVERTIME_TYPE}">`);
			const rendered = renderWarning(fixture, warning);
			const nodes = nodesIn(rendered);
			expect(nodes.map((child) => child.kind)).toEqual(["checklist"]);
			const list = nodes[0];
			if (list === undefined || list.kind !== "checklist") throw new Error("Expected a checklist");
			const props = (list as UiNode<"checklist">).props();
			expect(props.mode).toBe("reminder");
			expect(props.role).toBe("omp.notice.todo");
			expect(props.note).toBe(`overtime since ${clockOf(epoch + 60_000)}`);
			expect(props.phases.flatMap((phase) => phase.items)).toEqual([
				{ id: "p0.0", text: title, status: "active", note: "estimate 1 min · spent 1 min" },
			]);
			expect(JSON.stringify(props)).not.toContain("system-reminder");
		});
	});

	test("the overtime text follows the omomp language at render time", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.clock.advanceTo(epoch + 60_000);
			const [warning] = warnings(fixture.manager);
			if (warning === undefined) throw new Error("Expected the overtime warning");
			process.env.OMOMP_LANG = "zh";
			try {
				const list = nodesIn(renderWarning(fixture, warning))[0] as UiNode<"checklist">;
				expect(list.props().note).toBe(`${clockOf(epoch + 60_000)} 起超时`);
				expect(list.props().phases[0]?.items[0]?.note).toBe("预计 1 分钟 · 已用 1 分钟");
			} finally {
				process.env.OMOMP_LANG = "en";
			}
		});
	});

	test("a warning saved before the due time was recorded takes its own timestamp as the overtime moment", async () => {
		await withScheduler(async (fixture) => {
			const at = epoch + 5 * 60_000;
			const rendered = fixture.renderers.get(OVERTIME_TYPE)?.(
				{
					role: "custom",
					customType: OVERTIME_TYPE,
					content: "unused",
					display: true,
					details: { budgetId: "legacy", title: "Legacy item", estimatedMinutes: 2, elapsedMs: 150_000 },
					timestamp: at,
				},
				{ expanded: false },
				createNoOpUIContext().theme,
			);
			const list = nodesIn(rendered)[0] as UiNode<"checklist">;
			expect(list.props().note).toBe(`overtime since ${clockOf(at)}`);
			expect(list.props().phases[0]?.items[0]?.note).toBe("estimate 2 min · spent 3 min");
		});
	});

	test("in a terminal the warning paints as the host's warning notice box with the item and its overtime", async () => {
		await withScheduler(async (fixture) => {
			await fixture.append(estimatedState());
			await fixture.clock.advanceTo(epoch + 60_000);
			const [warning] = warnings(fixture.manager);
			if (warning === undefined) throw new Error("Expected the overtime warning");
			const rows = paintRows(
				() =>
					renderOvertime({
						role: "custom",
						customType: warning.customType,
						content: warning.content,
						display: warning.display,
						details: warning.details,
						timestamp: Date.parse(warning.timestamp),
					}),
				80,
			);
			const plain = rows.map((row) => Bun.stripANSI(row));
			expect(plain[0]).toBe("");
			expect(plain.slice(1).every((row) => Bun.stringWidth(row) === 80)).toBe(true);
			expect(rows.slice(1).every((row) => row.includes("\x1b[7m"))).toBe(true);
			const text = plain.join("\n");
			expect(text).toContain(`Todo overtime since ${clockOf(epoch + 60_000)}`);
			expect(text).toContain(title);
			expect(text).toContain("estimate 1 min · spent 1 min");
		});
	});
});
