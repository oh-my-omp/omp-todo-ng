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
const GOAL = { title: "Overtime trace", summary: "Overrun triggers audit and blocks wait", acceptance: "Both items closed cleanly" };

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
	{
		calls: [
			{
				name: "todo",
				arguments: {
					add: [{ phase: "Work", title: "Split remainder", detail: "Continue remaining work", minutes: 1 }],
				},
			},
			{ name: "wait", arguments: {} },
		],
	},
	{ calls: [{ name: "wait", arguments: {} }] },
	{ calls: [{ name: "read", arguments: { path: "probe.txt" } }] },
	{ calls: [{ name: "wait", arguments: {} }] },
	{
		calls: [{ name: "todo", arguments: { done_id: "t1", start_id: "t2" } }],
	},
	{ calls: [{ name: "wait", arguments: {} }] },
	{ calls: [{ name: "read", arguments: { path: "probe.txt" } }] },
	{ calls: [{ name: "todo", arguments: { done_id: "t2" } }] },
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

describe("real omp overtime protocol, wait gate and repeat escalation", () => {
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

	test("delivers presumed-guilty OVERTIME FAILURE without same-boundary planning noise, blocks wait until read succeeds, then escalates REPEAT #2", () => {
		const { main } = traced();
		const turn2 = wireTexts(main[1]);
		const firstOvertime = turn2.filter((msg) => msg.text.includes("OVERTIME FAILURE:"));
		expect(firstOvertime).toHaveLength(1);
		expect(firstOvertime[0]?.text).toContain('todo item "Finish slow check" missed its');
		expect(firstOvertime[0]?.text).toContain("Presume the plan or execution approach is at fault.");
		expect(firstOvertime[0]?.text).toContain("calling todo alone does not unlock wait");
		const planningOnTurn2 = turn2.slice(wireTexts(main[0]).length).filter((msg) => msg.text.includes('source="omp-todo-ng/planning"'));
		expect(planningOnTurn2).toEqual([]);

		const turn3New = wireTexts(main[2]).slice(turn2.length);
		expect(turn3New.some((msg) => msg.role === "tool" && msg.text.includes('wait is blocked after overtime on "Finish slow check"'))).toBe(
			true,
		);

		const turn4New = wireTexts(main[3]).slice(wireTexts(main[2]).length);
		expect(turn4New.some((msg) => msg.role === "tool" && msg.text.includes('wait is blocked after overtime on "Finish slow check"'))).toBe(
			true,
		);

		const turn6New = wireTexts(main[5]).slice(wireTexts(main[4]).length);
		expect(turn6New.some((msg) => msg.role === "tool" && msg.text.includes("wait is blocked after overtime"))).toBe(false);

		const turn7New = wireTexts(main[6]).slice(wireTexts(main[5]).length);
		const secondOvertime = turn7New.filter((msg) => msg.text.includes("REPEAT OVERTIME FAILURE (#2;"));
		expect(secondOvertime).toHaveLength(1);
		expect(secondOvertime[0]?.text).toContain('previous: "Finish slow check"');
		expect(secondOvertime[0]?.text).toContain('todo item "Split remainder" missed its');
		expect(secondOvertime[0]?.text).toContain("ESCALATION: This is overrun #2.");

		const turn8New = wireTexts(main[7]).slice(wireTexts(main[6]).length);
		expect(
			turn8New.some((msg) => msg.role === "tool" && msg.text.includes('wait is blocked after overtime on "Split remainder" (overrun #2)')),
		).toBe(true);
	});
});
