import { describe, expect, test } from "bun:test";
import { isUiNode, type JSXNode, type UiNode } from "@oh-my-pi/pi-tui";
import { liveState } from "../src/commit.ts";
import { type SnapshotItem, type TodoNgSnapshot, toSnapshot } from "../src/state.ts";
import {
	applyExplainForm,
	applyGoalForm,
	explainFormHtml,
	goalFormHtml,
	goalFromForm,
	type HudController,
	hudController,
	hudNode,
	itemIds,
	panelPicker,
	uiUnavailableNode,
} from "../src/ui.ts";
import { appendTodoChange, fillBranch, fixture, messageEntry } from "./ui-fixture.ts";

const DIR = "/tmp/ui-offset-test";

function tree(value: JSXNode): unknown {
	if (isUiNode(value)) {
		const props: Record<string, unknown> = {};
		for (const [name, prop] of Object.entries(value.props())) props[name] = prop;
		return { kind: value.kind, props, children: value.children().map(tree) };
	}
	if (Array.isArray(value)) return value.map(tree);
	if (typeof value === "function") return tree(value());
	return value ?? null;
}

function drawn(jsx: JSXNode): string {
	return JSON.stringify(tree(jsx));
}

function propsOf(node: UiNode): Record<string, unknown> {
	return Object.fromEntries(Object.entries(node.props()));
}

function clickOf(node: UiNode): string | undefined {
	const actions = propsOf(node).actions;
	if (typeof actions !== "object" || actions === null || !("click" in actions)) return undefined;
	const click = actions.click;
	return typeof click === "string" ? click : undefined;
}

function nodeOf(jsx: JSXNode): UiNode {
	if (!isUiNode(jsx)) throw new Error(`expected one node, received ${typeof jsx}`);
	return jsx;
}

function nodesOf(jsx: JSXNode): UiNode[] {
	if (isUiNode(jsx)) return [jsx, ...jsx.children().flatMap(nodesOf)];
	if (Array.isArray(jsx)) return jsx.flatMap(nodesOf);
	if (typeof jsx === "function") return nodesOf(jsx());
	return [];
}

function byRole(jsx: JSXNode, role: string): UiNode[] {
	return nodesOf(jsx).filter((node) => propsOf(node).role === role);
}

function itemOf(id: string): SnapshotItem {
	return { id, title: `Task ${id}`, explanation: null, status: "pending", estimate: { kind: "missing" }, commit: null };
}

function snapshotOf(...ids: string[]): TodoNgSnapshot {
	return { goal: { objective: "Ship", measure: "Green", doneWhen: "Merged" }, phases: [{ name: "Delivery", items: ids.map(itemOf) }] };
}

function makeHud(name: string, grow = true): HudController {
	const fx = fixture(`${DIR}/${name}-${process.pid}`);
	if (grow) fillBranch(fx.raw, 600);
	return hudController(
		() => toSnapshot(liveState(fx.session)),
		() => {},
	);
}

describe("HUD", () => {
	test("an empty session draws a hidden slot under the plugin's own role, not the host activity role", () => {
		const hud = makeHud("hud-empty", false);
		const slot = nodeOf(hud.node());
		expect({ kind: slot.kind, role: propsOf(slot).role, hidden: propsOf(slot).hidden }).toEqual({
			kind: "row",
			role: "todo-ng.hud",
			hidden: true,
		});
		expect(byRole(hudNode(undefined, false), "omp.hud.activity")).toEqual([]);
	});

	test("the pill sits in a clickable todo-ng.toggle row whose click opens and closes the popover", () => {
		const hud = makeHud("hud-toggle");
		const row = nodeOf(hud.node());
		expect(propsOf(row).role).toBe("omp.hud.activity");
		const [pill] = byRole(row, "omp.hud.todo");
		if (pill === undefined) throw new Error("no pill column");
		const [toggle] = byRole(pill, "todo-ng.toggle");
		if (toggle === undefined) throw new Error("no toggle row");
		expect({ kind: toggle.kind, click: clickOf(toggle) }).toEqual({ kind: "row", click: "todo-ng.toggle" });
		expect(byRole(toggle, "todo-ng.visual").map((visual) => [visual.kind, propsOf(visual).mode])).toEqual([["checklist", "hud"]]);
		expect(nodesOf(row).filter((node) => node.kind === "card")).toEqual([]);
		const event = { type: "action" as const, key: "todo-ng.hud", act: "todo-ng.toggle", mods: [] };
		row.handlers.onAction?.("todo-ng.toggle", event);
		expect(hud.expanded()).toBe(true);
		const open = nodeOf(hud.node());
		expect(byRole(open, "todo-ng.popover")).toHaveLength(1);
		open.handlers.onAction?.("todo-ng.toggle", event);
		expect(hud.expanded()).toBe(false);
		expect(byRole(hud.node(), "todo-ng.popover")).toEqual([]);
	});

	test("a todo change reaches the pill after a repaint", () => {
		const fx = fixture(`${DIR}/hud-grow-${process.pid}`);
		fillBranch(fx.raw, 600);
		const hud = hudController(
			() => toSnapshot(liveState(fx.session)),
			() => {},
		);
		expect(drawn(hud.node())).not.toContain("Brand new task");
		appendTodoChange(fx.raw, "Brand new task");
		hud.refresh();
		const after = drawn(hud.node());
		expect(after).toContain("Brand new task");
		expect(after).not.toContain('"hidden":true');
	});

	test("a repaint without a todo change keeps the same live node", () => {
		const fx = fixture(`${DIR}/hud-plain-${process.pid}`);
		fillBranch(fx.raw, 600);
		const hud = hudController(
			() => toSnapshot(liveState(fx.session)),
			() => {},
		);
		const first = hud.node();
		messageEntry(fx.raw, 10_001);
		hud.refresh();
		const kept = hud.node();
		expect(kept).toBe(first);
		expect(isUiNode(kept) && !kept.disposed).toBe(true);
	});

	test("expansion adds the popover and collapsing removes it", () => {
		const hud = makeHud("hud-expand");
		expect(drawn(hud.node())).not.toContain("todo-ng.popover");
		hud.handlers.onToggle(false);
		expect(hud.expanded()).toBe(true);
		const expanded = drawn(hud.node());
		expect(expanded).toContain("todo-ng.popover");
		expect(expanded).toContain("todo-ng.open");
		hud.handlers.onToggle(true);
		expect(hud.expanded()).toBe(false);
		expect(drawn(hud.node())).not.toContain("todo-ng.popover");
	});

	test("the popover edit action collapses the pill and opens the panel", () => {
		let opened = 0;
		const hud = hudController(
			() => snapshotOf("t1"),
			() => {
				opened += 1;
			},
		);
		hud.handlers.onToggle(false);
		expect(drawn(hud.node())).toContain("todo-ng.popover");
		hud.handlers.onOpen();
		expect(opened).toBe(1);
		expect(hud.expanded()).toBe(false);
		expect(drawn(hud.node())).not.toContain("todo-ng.popover");
	});
});

describe("panel picker", () => {
	test("the picker offers edit goal then one entry per item, and each label maps back to one choice", () => {
		const fx = fixture(`${DIR}/panel-picker-${process.pid}`);
		fillBranch(fx.raw, 600);
		const snapshot = toSnapshot(liveState(fx.session));
		const ids = itemIds(snapshot);
		const picker = panelPicker(snapshot, { kind: "goal" });
		expect(picker.options).toHaveLength(ids.length + 1);
		expect(picker.initialIndex).toBe(0);
		expect(picker.choiceOf(picker.options[0]?.label)).toEqual({ kind: "goal" });
		expect(picker.options.slice(1).map((option) => picker.choiceOf(option.label))).toEqual(ids.map((id) => ({ kind: "explain", id })));
	});

	test("cancelling or an unknown label closes the panel", () => {
		const picker = panelPicker(snapshotOf("t1"), { kind: "goal" });
		expect(picker.choiceOf(undefined)).toEqual({ kind: "close" });
		expect(picker.choiceOf("not an option")).toEqual({ kind: "close" });
	});

	test("reopening after an explanation edit starts on that item", () => {
		const picker = panelPicker(snapshotOf("t1", "t2"), { kind: "explain", id: "t2" });
		expect(picker.initialIndex).toBe(2);
		expect(picker.choiceOf(picker.options[picker.initialIndex]?.label)).toEqual({ kind: "explain", id: "t2" });
		expect(panelPicker(snapshotOf("t1"), { kind: "explain", id: "gone" }).initialIndex).toBe(0);
	});

	test("items with the same title still get distinct labels that each select their own item", () => {
		const snapshot: TodoNgSnapshot = {
			goal: null,
			phases: [{ name: "Delivery", items: [itemOf("a"), { ...itemOf("b"), title: "Task a" }] }],
		};
		const picker = panelPicker(snapshot, { kind: "goal" });
		const labels = picker.options.map((option) => option.label);
		expect(new Set(labels).size).toBe(labels.length);
		expect(labels.slice(1).map((label) => picker.choiceOf(label))).toEqual([
			{ kind: "explain", id: "a" },
			{ kind: "explain", id: "b" },
		]);
	});

	test("external text reaches the picker on one line without tabs or control characters", () => {
		const snapshot: TodoNgSnapshot = {
			goal: { objective: "Ship\tit\nnow\u0007", measure: "m", doneWhen: "d" },
			phases: [{ name: "P", items: [{ ...itemOf("x"), title: "Fix\nthe\tbug", explanation: "line one\nline two" }] }],
		};
		const picker = panelPicker(snapshot, { kind: "goal" });
		for (const option of picker.options) {
			for (const text of [option.label, option.description ?? ""]) {
				expect([...text].filter((char) => (char.codePointAt(0) ?? 0) < 0x20)).toEqual([]);
			}
		}
	});
});

describe("ui unavailable", () => {
	test("its message renders as one warning text node", () => {
		const view = nodeOf(uiUnavailableNode());
		expect({ kind: view.kind, role: propsOf(view).role, tone: propsOf(view).tone }).toEqual({
			kind: "text",
			role: "todo-ng.ui-unavailable",
			tone: "warning",
		});
	});

	test("its text follows the omomp language at render time", () => {
		const before = process.env.OMOMP_LANG;
		try {
			process.env.OMOMP_LANG = "zh";
			const zh = propsOf(nodeOf(uiUnavailableNode())).text;
			process.env.OMOMP_LANG = "en";
			const en = propsOf(nodeOf(uiUnavailableNode())).text;
			expect([zh, en]).toEqual(["Todo NG 编辑器需要交互式界面。", "Todo NG editor requires an interactive UI."]);
		} finally {
			if (before === undefined) delete process.env.OMOMP_LANG;
			else process.env.OMOMP_LANG = before;
		}
	});
});

describe("goal and explanation forms", () => {
	test("the goal form names every field and escapes the current values", () => {
		const html = goalFormHtml({ objective: `a<b & "c"`, measure: "Green", doneWhen: "Merged" });
		expect(html).toContain('name="objective"');
		expect(html).toContain('name="measure"');
		expect(html).toContain('name="doneWhen"');
		expect(html).toContain("a&lt;b &amp; &quot;c&quot;");
		expect(html).toContain(">Green</textarea>");
		expect(html).not.toContain("a<b");
	});

	test("a missing goal renders empty fields", () => {
		const html = goalFormHtml(undefined);
		expect(html).toContain('name="objective" rows="3"></textarea>');
		expect(html).toContain('name="measure" rows="3"></textarea>');
		expect(html).toContain('name="doneWhen" rows="3"></textarea>');
	});

	test("the explanation form carries its task and current text", () => {
		const html = explainFormHtml("Task t1", "Work <done>");
		expect(html).toContain('name="explanation"');
		expect(html).toContain("Task t1");
		expect(html).toContain("Work &lt;done&gt;");
	});

	test("submitted goal data becomes a goal", () => {
		expect(goalFromForm({ objective: "Ship", measure: "Green", doneWhen: "Merged" })).toEqual({
			objective: "Ship",
			measure: "Green",
			doneWhen: "Merged",
		});
		expect(goalFromForm({ objective: "Ship", measure: "Green" })).toBeUndefined();
	});
});

describe("edits through the form path", () => {
	test("a goal form saves the goal the list then reports", () => {
		const fx = fixture(`${DIR}/edit-goal-${process.pid}`);
		fillBranch(fx.raw, 600);
		const outcome = applyGoalForm(fx.session, { objective: "Ship the port", measure: "Measured", doneWhen: "Merged" });
		expect(outcome).toEqual({ kind: "saved" });
		expect(toSnapshot(liveState(fx.session)).goal).toEqual({ objective: "Ship the port", measure: "Measured", doneWhen: "Merged" });
	});

	test("the HUD shows a saved goal", () => {
		const fx = fixture(`${DIR}/edit-goal-hud-${process.pid}`);
		fillBranch(fx.raw, 600);
		const hud = hudController(
			() => toSnapshot(liveState(fx.session)),
			() => {},
		);
		hud.handlers.onToggle(false);
		expect(drawn(hud.node())).toContain("Ship it");
		applyGoalForm(fx.session, { objective: "Ported objective", measure: "Measured", doneWhen: "Merged" });
		hud.refresh();
		const expanded = drawn(hud.node());
		expect(expanded).toContain("Ported objective");
		expect(expanded).not.toContain("Ship it");
	});

	test("an empty goal field is rejected and changes nothing", () => {
		const fx = fixture(`${DIR}/edit-goal-reject-${process.pid}`);
		fillBranch(fx.raw, 600);
		const before = toSnapshot(liveState(fx.session)).goal;
		const outcome = applyGoalForm(fx.session, { objective: "   ", measure: "Measured", doneWhen: "Merged" });
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected") throw new Error("expected a rejection");
		expect(outcome.message).toContain("must not be empty");
		expect(toSnapshot(liveState(fx.session)).goal).toEqual(before);
	});

	test("a form without every field is a cancelled edit", () => {
		const fx = fixture(`${DIR}/edit-goal-cancel-${process.pid}`);
		fillBranch(fx.raw, 600);
		const before = toSnapshot(liveState(fx.session)).goal;
		expect(applyGoalForm(fx.session, { measure: "Measured" })).toEqual({ kind: "cancelled" });
		expect(toSnapshot(liveState(fx.session)).goal).toEqual(before);
	});

	test("an explanation form saves the item's explanation", () => {
		const fx = fixture(`${DIR}/edit-explain-${process.pid}`);
		fillBranch(fx.raw, 600);
		const id = itemIds(toSnapshot(liveState(fx.session)))[0];
		if (id === undefined) throw new Error("fixture has no todo item");
		expect(applyExplainForm(fx.session, id, { explanation: "Explained by the test" })).toEqual({ kind: "saved" });
		const saved = toSnapshot(liveState(fx.session))
			.phases.flatMap((phase) => phase.items)
			.find((item) => item.id === id);
		expect(saved?.explanation).toBe("Explained by the test");
	});

	test("an explanation form for an unknown task is rejected", () => {
		const fx = fixture(`${DIR}/edit-explain-missing-${process.pid}`);
		fillBranch(fx.raw, 600);
		const outcome = applyExplainForm(fx.session, "no-such-task", { explanation: "Text" });
		expect(outcome.kind).toBe("rejected");
	});
});
