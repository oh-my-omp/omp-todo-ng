import { afterEach, describe, expect, test } from "bun:test";
import "@oh-my-pi/pi-coding-agent/ui/tools/index";
import { printRows } from "@oh-my-pi/pi-coding-agent/ui/print-rows";
import type { ToolResult, ToolView, ToolViewState } from "@oh-my-pi/pi-coding-agent/ui/tools/contract";
import { type LegacyTerm, legacyPresenter } from "@oh-my-pi/pi-coding-agent/ui/tools/legacy";
import { toolPresenter } from "@oh-my-pi/pi-coding-agent/ui/tools/registry";
import { resolveChildren, setNativeRenderingForTest, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { TODO_TOOL_DEFINITION } from "../index.ts";
import type { TodoNgSnapshot } from "../src/state.ts";
import type { TodoNgDetails } from "../src/tool.ts";

const PREVIEW_MARKER = "Preview only — not committed.";

const initArgs = {
	goal: {
		title: "Stop the double render",
		summary: "One card per call",
		acceptance: "Native and ANSI verified",
	},
	add: [
		{ phase: "Implementation", title: "Read the merge path", detail: "Follow the host view merge", minutes: 25 },
		{ phase: "Implementation", title: "Set the flag", detail: "Declare mergeCallAndResult on the tool", minutes: 10 },
	],
};

const snapshot: TodoNgSnapshot = {
	goal: { objective: "Stop the double render", measure: "One card per call", doneWhen: "Native and ANSI verified" },
	phases: [
		{
			name: "Implementation",
			items: [
				{
					id: "t1",
					title: "Read the merge path",
					explanation: "Follow the host view merge",
					status: "in_progress",
					estimate: { kind: "estimated", budgetId: "b1", minutes: 25 },
					commit: null,
				},
				{
					id: "t2",
					title: "Set the flag",
					explanation: "Declare mergeCallAndResult on the tool",
					status: "pending",
					estimate: { kind: "estimated", budgetId: "b2", minutes: 10 },
					commit: null,
				},
			],
		},
	],
};

const result: ToolResult<TodoNgDetails> = {
	content: [{ type: "text", text: "Todo list initialized." }],
	details: {
		op: "init",
		operations: ["init"],
		phases: [
			{
				name: "Implementation",
				tasks: [
					{ content: "Read the merge path", status: "in_progress" },
					{ content: "Set the flag", status: "pending" },
				],
			},
		],
		storage: "session",
		todoMore: true,
		more: snapshot,
	},
};

const streaming: ToolViewState = { expanded: false, isPartial: true, argsComplete: false, executionStarted: false };
const settled: ToolViewState = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

const hostTodo = toolPresenter("todo");
if (hostTodo === undefined) throw new Error("Expected the host todo presenter to be registered");
const presenter = legacyPresenter(TODO_TOOL_DEFINITION, hostTodo);

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
}

function isKind<K extends UiKind>(node: UiNode, kind: K): node is UiNode<K> {
	return node.kind === kind;
}

function ofKind<K extends UiKind>(value: unknown, kind: K): UiNode<K>[] {
	return nodesIn(value).filter((node): node is UiNode<K> => isKind(node, kind));
}

function withRole(view: ToolView | undefined, role: string): UiNode[] {
	return nodesIn(view?.body).filter((node) => node.props().role === role);
}

function itemTexts(view: ToolView | undefined): unknown[] {
	return ofKind(view?.body, "checklist").flatMap((node) => node.props().phases.flatMap((phase) => phase.items.map((item) => item.text)));
}

function painted(view: ToolView | undefined): string[] {
	return printRows(() => view?.body, 100);
}

const count = (values: readonly string[], needle: string): number => values.filter((value) => value.includes(needle)).length;

type HeadShape = {
	readonly status: { readonly kind: string; readonly name?: string; readonly tone?: string };
	readonly label: unknown;
	readonly summary: unknown;
};

function headOf(view: ToolView | undefined): HeadShape {
	const heads = withRole(view, "todo-ng.head");
	expect(heads).toHaveLength(1);
	const [status, label, summary] = resolveChildren(heads[0]?.children())();
	if (status === undefined || label === undefined) throw new Error("Expected a status glyph and a label in the head row");
	const props = status.props();
	return {
		status: { kind: status.kind, name: "name" in props ? props.name : undefined, tone: props.tone },
		label: label.props(),
		summary: summary?.props(),
	};
}

function firstTermPart(view: ToolView | undefined): UiNode {
	const term = view?.term as Partial<LegacyTerm> | undefined;
	const [node] = resolveChildren(term?.parts?.[0])();
	if (node === undefined) throw new Error("Expected the hooks to draw a terminal part");
	return node;
}

const bare: ToolResult<TodoNgDetails> = {
	content: [{ type: "text", text: "Todo list initialized." }],
	details: {
		op: "init",
		operations: ["init"],
		phases: [{ name: "Imported", tasks: [{ content: "Plain task", status: "pending" }] }],
		storage: "session",
		todoMore: true,
		more: {
			goal: null,
			phases: [
				{
					name: "Imported",
					items: [{ id: "t1", title: "Plain task", explanation: null, status: "pending", estimate: { kind: "missing" }, commit: null }],
				},
			],
		},
	},
};

const failed: ToolResult<TodoNgDetails> = { ...result, content: [{ type: "text", text: "done_id t9 does not exist" }], isError: true };

afterEach(() => setNativeRenderingForTest(false));

describe("terminal todo card", () => {
	test("a streaming call draws the head row with a spinner, the label and the goal first, and folds the preview until expanded", () => {
		const collapsed = presenter.call?.(initArgs, streaming);
		expect(firstTermPart(collapsed).props().role).toBe("todo-ng.card");
		expect(headOf(collapsed)).toEqual({
			status: { kind: "spinner", name: undefined, tone: undefined },
			label: expect.objectContaining({ spans: [{ t: "Todo", s: "accent" }] }),
			summary: expect.objectContaining({ text: "Stop the double render · add 2", tone: "muted" }),
		});
		expect(withRole(collapsed, "todo-ng.preview")).toHaveLength(0);

		const expanded = presenter.call?.(initArgs, { ...streaming, expanded: true });
		const previews = withRole(expanded, "todo-ng.preview");
		expect(previews).toHaveLength(1);
		expect(ofKind(previews, "text").map((node) => node.props().text)).toContain(PREVIEW_MARKER);
		expect(withRole(expanded, "todo-ng.panel")).toHaveLength(0);
	});

	test("once a result exists the head row comes first, with a success glyph and progress, then our panel", () => {
		expect(presenter.merge).toBe(true);
		const view = presenter.result?.(result, settled, initArgs);

		expect(firstTermPart(view).props().role).toBe("todo-ng.card");
		expect(headOf(view)).toEqual({
			status: { kind: "icon", name: "status.success", tone: "success" },
			label: expect.objectContaining({ spans: [{ t: "Todo", s: "accent" }] }),
			summary: expect.objectContaining({ text: "0/2 · Stop the double render · add 2", tone: "muted" }),
		});
		expect(withRole(view, "todo-ng.preview")).toHaveLength(0);
		expect(withRole(view, "todo-ng.panel")).toHaveLength(1);
		expect(withRole(view, "todo-ng.list")).toHaveLength(1);
		expect(ofKind(withRole(view, "todo-ng.goal"), "kv").map((node) => node.props().items)).toEqual([
			[{ k: "Objective", v: "Stop the double render" }],
		]);
		expect(itemTexts(view)).toEqual(["Read the merge path · 25m", "Set the flag · 10m"]);
	});

	test("a failed call draws the head row with an error glyph and the error text", () => {
		const view = presenter.result?.(failed, settled, { done_id: "t9" });

		expect(headOf(view).status).toEqual({ kind: "icon", name: "status.error", tone: "error" });
		expect(headOf(view).summary).toEqual(expect.objectContaining({ text: "done t9" }));
		const errors = ofKind(view?.body, "text").filter((node) => node.props().role === "todo-ng.error");
		expect(errors.map((node) => ({ tone: node.props().tone, text: node.props().text }))).toEqual([
			{ tone: "error", text: "done_id t9 does not exist" },
		]);
	});
});

describe("Tern todo card", () => {
	test("a streaming call keeps the host's native call view", () => {
		setNativeRenderingForTest(true);
		const view = presenter.call?.(initArgs, streaming);
		expect(view).toEqual(expect.objectContaining({ head: hostTodo.call?.(initArgs, streaming)?.head }));
		expect(withRole(view, "todo-ng.preview")).toHaveLength(0);
		expect(withRole(view, "todo-ng.head")).toHaveLength(0);
	});

	test("a result the host card holds whole keeps the host's native checklist body", () => {
		setNativeRenderingForTest(true);
		const view = presenter.result?.(bare, settled, { add: [{ title: "Plain task" }] });
		const host = hostTodo.result?.(bare, settled, { add: [{ title: "Plain task" }] });

		expect(view?.head).toEqual(host?.head);
		expect(nodesIn(view?.body).map((node) => node.kind)).toEqual(nodesIn(host?.body).map((node) => node.kind));
		expect(ofKind(view?.body, "checklist").map((node) => ({ role: node.props().role, mode: node.props().mode }))).toEqual([
			{ role: undefined, mode: "full" },
		]);
	});

	test("a goal and explanations fill the body with the same kinds under the host head, without a head row of ours", () => {
		setNativeRenderingForTest(true);
		const view = presenter.result?.(result, { ...settled, expanded: true }, initArgs);

		expect(view?.head?.target).toBe("0/2");
		expect(withRole(view, "todo-ng.head")).toHaveLength(0);
		expect(ofKind(view?.body, "kv").map((node) => node.props().items.map((item) => item.k))).toEqual([
			["Objective", "Measure", "Done when"],
		]);
		const notes = ofKind(view?.body, "checklist").flatMap((node) =>
			node.props().phases.flatMap((phase) => phase.items.map((item) => item.note)),
		);
		expect(notes).toEqual([
			expect.stringContaining("Follow the host view merge"),
			expect.stringContaining("Declare mergeCallAndResult on the tool"),
		]);
	});

	test("a failed call keeps the host's native error body", () => {
		setNativeRenderingForTest(true);
		const view = presenter.result?.(failed, settled, { done_id: "t9" });
		const host = hostTodo.result?.(failed, settled, { done_id: "t9" });

		expect(view?.tone).toBe("error");
		expect(view?.head).toEqual(host?.head);
		expect(nodesIn(view?.body).map((node) => node.kind)).toEqual(nodesIn(host?.body).map((node) => node.kind));
		expect(withRole(view, "todo-ng.error")).toHaveLength(0);
	});
});

describe("one card per todo call", () => {
	test("an incremental update shows only the delta until expanded", () => {
		const deltaArgs = { done_id: "t1" };
		const [first, second] = snapshot.phases[0]?.items ?? [];
		if (first === undefined || second === undefined) throw new Error("Expected two snapshot items");
		const deltaResult: ToolResult<TodoNgDetails> = {
			content: [{ type: "text", text: "Updated." }],
			details: {
				op: "done",
				operations: ["done"],
				changes: [{ op: "done", id: "t1", title: "Read the merge path", commit: null }],
				completedTasks: [{ phase: "Implementation", content: "Read the merge path" }],
				phases: [
					{
						name: "Implementation",
						tasks: [
							{ content: "Read the merge path", status: "completed" },
							{ content: "Set the flag", status: "in_progress" },
						],
					},
				],
				storage: "session",
				todoMore: true,
				more: {
					goal: snapshot.goal,
					phases: [
						{
							name: "Implementation",
							items: [
								{ ...first, status: "completed" },
								{ ...second, status: "in_progress" },
							],
						},
					],
				},
			},
		};

		const collapsed = presenter.result?.(deltaResult, settled, deltaArgs);
		expect(collapsed?.head?.target).toBe("1/2");
		expect(itemTexts(collapsed)).toEqual(["Read the merge path · 25m"]);
		expect(ofKind(collapsed?.body, "kv")).toHaveLength(0);
		const collapsedLines = painted(collapsed);
		expect(count(collapsedLines, "Read the merge path · 25m")).toBe(1);
		expect(count(collapsedLines, "Set the flag · 10m")).toBe(0);
		expect(count(collapsedLines, "Objective: Stop the double render")).toBe(0);

		const expanded = presenter.result?.(deltaResult, { ...settled, expanded: true }, deltaArgs);
		expect(expanded?.head?.target).toBe("1/2");
		expect(itemTexts(expanded)).toEqual(["Read the merge path · 25m", "Set the flag · 10m"]);
		expect(ofKind(expanded?.body, "kv")).toHaveLength(1);
		const expandedLines = painted(expanded);
		expect(count(expandedLines, "Read the merge path · 25m")).toBe(1);
		expect(count(expandedLines, "Set the flag · 10m")).toBe(1);
		expect(expandedLines.map(stripEscapes).filter((line) => /^Objective\s+Stop the double render$/.test(line.trim()))).toHaveLength(1);
	});
});
