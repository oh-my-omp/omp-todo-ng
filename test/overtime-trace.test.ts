import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	modelsYaml,
	type OmpRun,
	prefixViolations,
	runOmpRpc,
	SCRIPTED_PROVIDER,
	type ScriptedTurn,
	type ServedRequest,
	startScriptedProvider,
	wireMessage,
} from "../omomp-shared/omp-trace.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const OMP = path.join(ROOT, "node_modules", ".bin", "omp");
const EXTENSION = path.join(ROOT, "index.ts");
const FAST_OVERTIME = path.join(import.meta.dir, "fixtures", "fast-overtime.ts");
const MAIN = "script";
const AUX = "aux";
const RUN_TIMEOUT_MS = 60_000;
const GOAL = {
	title: "Overtime trace",
	summary: "Overrun blocks tools until todo items are added",
	acceptance: "Both items closed cleanly",
};

const MAIN_SCRIPT: readonly ScriptedTurn[] = [
	{
		calls: [
			{
				name: "todo",
				arguments: {
					goal: GOAL,
					add: [{ phase: "Work", title: "Finish slow check", detail: "Run and inspect the slow check", minutes: 1 }],
				},
			},
		],
	},
	{ calls: [{ name: "wait", arguments: {} }] },
	{ calls: [{ name: "read", arguments: { path: "probe.txt" } }] },
	{ calls: [{ name: "bash", arguments: { command: "echo ran-too-early" } }] },
	{
		calls: [
			{
				name: "todo",
				arguments: {
					add: [{ phase: "Work", title: "Split remainder", detail: "Continue remaining work", minutes: 1 }],
				},
			},
			{ name: "bash", arguments: { command: "echo ran-after-add" } },
		],
	},
	{
		calls: [{ name: "todo", arguments: { done_id: "t1", start_id: "t2" } }],
	},
	{ calls: [{ name: "wait", arguments: {} }] },
	{
		calls: [
			{
				name: "todo",
				arguments: { add: [{ phase: "Work", title: "Last remainder", detail: "Drop when unneeded", minutes: 1 }] },
			},
		],
	},
	{ calls: [{ name: "todo", arguments: { done_id: "t2", drop_ids: ["t3"] } }] },
	{ text: "All done after real investigation." },
];

type Trace = { readonly run: OmpRun; readonly main: readonly ServedRequest[] };

let result: Trace | undefined;

function traced(): Trace {
	if (result === undefined) throw new Error("the omp overtime trace run did not finish");
	return result;
}

function wireTexts(request: ServedRequest | undefined): readonly { readonly role: string; readonly text: string }[] {
	return (request?.messages ?? []).flatMap((message) => {
		const wire = wireMessage(message);
		return wire === undefined ? [] : [wire];
	});
}

beforeAll(async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "todo-ng-overtime-trace-"));
	writeFileSync(path.join(dir, "probe.txt"), "bottleneck=slow-worker\n");
	const provider = startScriptedProvider({ kind: "by-model", turns: { [MAIN]: MAIN_SCRIPT } });
	const aux = `${SCRIPTED_PROVIDER}/${AUX}`;
	try {
		const run = await runOmpRpc({
			omp: OMP,
			cwd: dir,
			modelsYaml: modelsYaml(provider.baseUrl, [{ id: MAIN }, { id: AUX }]),
			model: `${SCRIPTED_PROVIDER}/${MAIN}`,
			config: {
				modelRoles: { default: aux, smol: aux, slow: aux, plan: aux, commit: aux, title: aux },
			},
			extensions: [EXTENSION, FAST_OVERTIME],
			steps: [{ prompt: "Run the slow check" }],
			timeoutMs: RUN_TIMEOUT_MS,
		});
		result = { run, main: provider.requests.filter((request) => request.model === MAIN) };
	} finally {
		await provider.stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, RUN_TIMEOUT_MS * 2);

describe("real omp overtime protocol, tool gate and repeat escalation", () => {
	test("settles cleanly across all scripted turns with byte-identical prompt-cache prefixes", () => {
		const { run, main } = traced();
		expect({ outcome: run.outcome, exit: run.exit, strayLines: run.strayLines, stderr: run.stderr }).toEqual({
			outcome: { kind: "settled" },
			exit: { kind: "exited", code: 0 },
			strayLines: [],
			stderr: "",
		});
		expect(run.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
		expect(main.map((request) => request.reply.kind)).toEqual(MAIN_SCRIPT.map(() => "scripted"));
		expect(prefixViolations(main)).toEqual([]);
	});

	test("delivers presumed-guilty OVERTIME FAILURE without same-boundary planning noise, blocks tools until todo adds an item, then escalates REPEAT #2", () => {
		const { main } = traced();
		const turn2 = wireTexts(main[1]);
		const firstOvertime = turn2.filter((msg) => msg.text.includes("OVERTIME FAILURE:"));
		expect(firstOvertime).toHaveLength(1);
		expect(firstOvertime[0]?.text).toContain('todo item "Finish slow check" missed its');
		expect(firstOvertime[0]?.text).toContain("Presume the plan or execution approach is at fault.");
		expect(firstOvertime[0]?.text).toContain("is blocked until a todo call adds at least one new item with add");
		const planningOnTurn2 = turn2.slice(wireTexts(main[0]).length).filter((msg) => msg.text.includes('source="omp-todo-ng/planning"'));
		expect(planningOnTurn2).toEqual([]);

		const toolTexts = (turn: number) =>
			wireTexts(main[turn])
				.slice(wireTexts(main[turn - 1]).length)
				.filter((msg) => msg.role === "tool")
				.map((msg) => msg.text)
				.join("\n");
		const demand = 'is blocked: the overtime warning on "Finish slow check" requires adding todo items';
		expect(toolTexts(2)).toContain(`wait ${demand}`);
		expect(toolTexts(3)).toContain("bottleneck=slow-worker");
		expect(toolTexts(4)).toContain(`bash ${demand}`);
		expect(toolTexts(5)).toContain("ran-after-add");
		expect(toolTexts(5)).not.toContain("is blocked:");

		const turn7New = wireTexts(main[6]).slice(wireTexts(main[5]).length);
		const secondOvertime = turn7New.filter((msg) => msg.text.includes("REPEAT OVERTIME FAILURE (#2;"));
		expect(secondOvertime).toHaveLength(1);
		expect(secondOvertime[0]?.text).toContain('previous: "Finish slow check"');
		expect(secondOvertime[0]?.text).toContain('todo item "Split remainder" missed its');
		expect(secondOvertime[0]?.text).toContain("ESCALATION: This is overrun #2.");

		expect(toolTexts(7)).toContain('wait is blocked: the overtime warning on "Split remainder" (overrun #2) requires adding todo items');
	});
});
