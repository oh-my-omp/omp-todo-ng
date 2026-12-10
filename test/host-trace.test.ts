import { beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { type AgentFile, type OmpRun, PROVIDER, type RpcFrame, runOmp } from "./omp-rpc.ts";
import { type ScriptedTurn, type ServedRequest, startScriptedProvider } from "./scripted-provider.ts";

const EXTENSION = path.resolve(import.meta.dir, "..", "index.ts");
const TAMPER_REMINDER = path.join(import.meta.dir, "fixtures", "tamper-reminder.ts");
const TAMPER_RESTORE = path.join(import.meta.dir, "fixtures", "tamper-restore.ts");
const MAIN = "script";
const CHILD = "child";
const AUX = "aux";
const RUN_TIMEOUT_MS = 60_000;
const STOP_MARK = "You stopped with";
const GOAL = { title: "Stop reminder trace", summary: "hello.txt exists", acceptance: "File written" };
const INLINE_AGENT: AgentFile = {
	name: "inline",
	markdown: [
		"---",
		"name: inline",
		"description: Runs the assignment on the parent's turn",
		'model: "@task"',
		"blocking: true",
		"---",
		"Complete the assignment.",
		"",
	].join("\n"),
};

const MAIN_SCRIPT: readonly ScriptedTurn[] = [
	{
		text: "",
		calls: [
			{
				name: "todo",
				arguments: {
					goal: GOAL,
					add: [{ phase: "Work", title: "Write hello.txt", detail: "Create the file with the word hello", minutes: 5 }],
				},
			},
		],
	},
	{ text: "", calls: [{ name: "task", arguments: { agent: INLINE_AGENT.name, task: "Show the todo view", solutionSpace: "none" } }] },
	{ text: "Pausing here." },
	{
		text: "",
		calls: [{ name: "todo", arguments: { add: [{ phase: "Work", title: "Verify hello.txt", detail: "Read the file back", minutes: 5 }] } }],
	},
	{ text: "Pausing again." },
	{ text: "Stopping." },
];

const CHILD_SCRIPT: readonly ScriptedTurn[] = [
	{ text: "", calls: [{ name: "todo", arguments: { view: "", drop_ids: [] } }] },
	{ text: "done" },
];

const EXPECTED_REMINDERS = [
	{ open: 1, present: ["  - [t1] Write hello.txt\n    Create the file with the word hello"], absent: ["[t2]"] },
	{
		open: 2,
		present: ["  - [t1] Write hello.txt\n    Create the file with the word hello", "  - [t2] Verify hello.txt\n    Read the file back"],
		absent: [],
	},
] as const;

type Oracle = "prefix" | "reminder" | "restore";

type Violation = { readonly oracle: Oracle; readonly at: string; readonly detail: string };

type Trace = { readonly run: OmpRun; readonly main: readonly ServedRequest[]; readonly child: readonly ServedRequest[] };

const wireMessageSchema = z.object({
	role: z.string(),
	content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() })), z.null()]).optional(),
});

const reminderEventSchema = z.object({ type: z.literal("todo_reminder"), attempt: z.number(), maxAttempts: z.number() });

function wireText(message: unknown): string {
	const parsed = wireMessageSchema.safeParse(message);
	if (!parsed.success) return "";
	const { content } = parsed.data;
	if (typeof content === "string") return content;
	return (content ?? []).map((part) => part.text ?? "").join("\n");
}

function firstChangedLine(before: string, after: string): string {
	const left = before.split("\n");
	const right = after.split("\n");
	const index = left.findIndex((line, at) => line !== right[at]);
	const at = index < 0 ? left.length : index;
	return `${JSON.stringify(left[at] ?? "")} -> ${JSON.stringify(right[at] ?? "")}`;
}

function prefixViolations(requests: readonly ServedRequest[]): Violation[] {
	const violations: Violation[] = [];
	for (const [index, request] of requests.entries()) {
		const previous = requests[index - 1];
		if (previous === undefined) continue;
		if (!Bun.deepEquals(previous.body.tools, request.body.tools)) {
			violations.push({ oracle: "prefix", at: `request ${index + 1} tools`, detail: "the tool list changed" });
		}
		const before = previous.body.messages;
		const after = request.body.messages;
		const changed = before.findIndex((message, at) => !Bun.deepEquals(message, after[at]));
		if (changed >= 0) {
			violations.push({
				oracle: "prefix",
				at: `request ${index + 1} message ${changed}`,
				detail: firstChangedLine(wireText(before[changed]), wireText(after[changed])),
			});
		}
	}
	return violations;
}

function reminderEvents(frames: readonly RpcFrame[]): z.infer<typeof reminderEventSchema>[] {
	return frames.flatMap((frame) => {
		const parsed = reminderEventSchema.safeParse(frame);
		return parsed.success ? [parsed.data] : [];
	});
}

function reminderViolations(trace: Trace): Violation[] {
	const events = reminderEvents(trace.run.frames);
	const last = trace.main.at(-1);
	const reminders = (last?.body.messages ?? []).map(wireText).filter((text) => text.includes(STOP_MARK));
	const violations: Violation[] = [];
	if (events.length !== EXPECTED_REMINDERS.length || reminders.length !== EXPECTED_REMINDERS.length) {
		violations.push({
			oracle: "reminder",
			at: "final request",
			detail: `expected ${EXPECTED_REMINDERS.length} host reminders, saw ${events.length} todo_reminder events and ${reminders.length} reminder messages`,
		});
	}
	for (const [index, expected] of EXPECTED_REMINDERS.entries()) {
		const text = reminders[index] ?? "";
		const event = events[index];
		const at = `reminder ${index + 1}`;
		const fail = (detail: string): void => {
			violations.push({ oracle: "reminder", at, detail });
		};
		if (!/^<system-reminder>\nCurrent time: \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n/.test(text)) fail("does not open with the current time line");
		if (!text.includes(`${STOP_MARK} ${expected.open} incomplete todo item(s):\n- Work\n`))
			fail(`does not list ${expected.open} open item(s)`);
		for (const item of expected.present) if (!text.includes(item)) fail(`misses ${JSON.stringify(item)}`);
		for (const item of expected.absent) if (text.includes(item)) fail(`carries ${JSON.stringify(item)} from a later entry`);
		if (!text.includes("due by ")) fail("misses the target completion time");
		if (text.includes("Estimate:")) fail("carries a raw estimate instead of the target completion time");
		if (!text.includes(`  Objective: ${GOAL.title}\n`)) fail("misses the goal objective");
		if (event === undefined || !text.endsWith(`(Reminder ${event.attempt}/${event.maxAttempts})\n</system-reminder>`)) {
			fail("does not keep the host's reminder numbering");
		}
	}
	return violations;
}

function restoreViolations(child: readonly ServedRequest[]): Violation[] {
	const violations: Violation[] = [];
	const first = child[0];
	if (first === undefined) return [{ oracle: "restore", at: "subagent", detail: "the subagent made no model call" }];
	if (!(first.body.tools ?? []).some((tool) => tool.function.name === "todo")) {
		violations.push({ oracle: "restore", at: "subagent request 1", detail: "the first model call does not carry todo" });
	}
	const result = (child[1]?.body.messages ?? []).flatMap((message) => {
		const parsed = wireMessageSchema.safeParse(message);
		return parsed.success && parsed.data.role === "tool" ? [wireText(message)] : [];
	});
	if (result.length !== 1 || !result[0]?.includes("Todo list is empty.")) {
		violations.push({ oracle: "restore", at: "subagent request 2", detail: `the todo call did not run: ${JSON.stringify(result)}` });
	}
	return violations;
}

async function traceOf(extensions: readonly string[]): Promise<Trace> {
	const provider = startScriptedProvider({ [MAIN]: MAIN_SCRIPT, [CHILD]: CHILD_SCRIPT });
	const aux = `${PROVIDER}/${AUX}`;
	try {
		const run = await runOmp({
			baseUrl: provider.baseUrl,
			models: [MAIN, CHILD, AUX],
			mainModel: MAIN,
			config: {
				modelRoles: { default: aux, smol: aux, slow: aux, plan: aux, commit: aux, title: aux, task: `${PROVIDER}/${CHILD}` },
				skills: { enabled: false },
				startup: { showSplash: false, setupWizard: false },
			},
			extensions,
			agents: [INLINE_AGENT],
			prompt: "Write hello.txt",
			settled: (frames) => frames.some((frame) => frame.type === "prompt_result"),
			timeoutMs: RUN_TIMEOUT_MS,
		});
		return {
			run,
			main: provider.requests.filter((request) => request.model === MAIN),
			child: provider.requests.filter((request) => request.model === CHILD),
		};
	} finally {
		provider.stop();
	}
}

let clean: Trace | undefined;
let tampered: Trace | undefined;

function traced(trace: Trace | undefined): Trace {
	if (trace === undefined) throw new Error("the omp runs did not finish");
	return trace;
}

beforeAll(async () => {
	[clean, tampered] = await Promise.all([traceOf([EXTENSION]), traceOf([EXTENSION, TAMPER_REMINDER, TAMPER_RESTORE])]);
}, RUN_TIMEOUT_MS * 2);

describe("real omp over a scripted provider", () => {
	test("the run settles after the scripted turns, with no unscripted model call", () => {
		const { run, main, child } = traced(clean);
		expect({ settled: run.settled, exitCode: run.exitCode, stderr: run.stderr }).toEqual({ settled: true, exitCode: 0, stderr: "" });
		expect(run.frames.find((frame) => frame.type === "prompt_result")?.status).toBe("completed");
		expect(run.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
		expect(main.map((request) => request.scripted)).toEqual(MAIN_SCRIPT.map(() => true));
		expect(child.map((request) => request.scripted)).toEqual(CHILD_SCRIPT.map(() => true));
	});

	test("rewritten stop reminders keep every request a byte-identical extension of the one before", () => {
		expect(prefixViolations(traced(clean).main)).toEqual([]);
	});

	test("each stop reminder renders the open items, goal and target times of its own entry under the host's numbering", () => {
		expect(reminderViolations(traced(clean))).toEqual([]);
	});

	test("a subagent's first model call carries a working todo tool", () => {
		expect(restoreViolations(traced(clean).child)).toEqual([]);
	});
});

describe("tampered rewrite and restore turn the oracles red", () => {
	test("a reminder rewritten per request breaks the prefix at the first reminder", () => {
		const { main } = traced(tampered);
		const reminderAt = (main[3]?.body.messages ?? []).findIndex((message) => wireText(message).includes(STOP_MARK));
		expect(reminderAt).toBeGreaterThan(0);
		expect(prefixViolations(main)).toContainEqual({
			oracle: "prefix",
			at: `request 5 message ${reminderAt}`,
			detail: expect.stringMatching(/^"Current time: request \d+" -> "Current time: request \d+"$/),
		});
	});

	test("a reminder that drops the goal fails the reminder oracle", () => {
		const violations = reminderViolations(traced(tampered));
		expect(violations).toContainEqual({ oracle: "reminder", at: "reminder 1", detail: "misses the goal objective" });
		expect(violations).toContainEqual({ oracle: "reminder", at: "reminder 2", detail: "misses the goal objective" });
	});

	test("a guard whose before-model hook never registers leaves the subagent without todo", () => {
		expect(restoreViolations(traced(tampered).child)).toContainEqual({
			oracle: "restore",
			at: "subagent request 1",
			detail: "the first model call does not carry todo",
		});
	});
});
