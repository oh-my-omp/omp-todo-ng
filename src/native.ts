import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { isClosedTodo } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import { tr } from "../omomp-shared/i18n.ts";
import { node } from "./node.ts";
import { previewTodoArgs, type TodoCallPreview } from "./protocol.ts";
import { callPreviewLines, compactTodoLabel, detailsSchema, forDisplay, type ReadTodoDetails, resultView } from "./render.ts";
import { commitRecordText, type SnapshotItem, type TodoNgSnapshot, type TodoStatus } from "./state.ts";

export function uiTimeEstimate(item: Pick<SnapshotItem, "estimate">): string {
	return item.estimate.kind === "estimated"
		? `${tr("Estimate", "预计")}: ${item.estimate.minutes} ${tr("min", "分钟")}`
		: tr("(no time estimate yet: add one with estimate)", "（尚无时间估计：请使用 estimate 添加）");
}

function checklistStatus(status: TodoStatus): "pending" | "active" | "done" | "dropped" {
	switch (status) {
		case "pending":
			return "pending";
		case "in_progress":
			return "active";
		case "completed":
			return "done";
		case "abandoned":
			return "dropped";
		default: {
			const unreachable: never = status;
			throw new Error(`Unexpected todo status: ${String(unreachable)}`);
		}
	}
}

function explanationNote(item: SnapshotItem): string {
	return `${tr("Explanation", "说明")}: ${item.explanation === null ? tr("[explanation missing]", "[缺少说明]") : forDisplay(item.explanation)}`;
}

function fullNote(item: SnapshotItem): string {
	return `${explanationNote(item)}${item.commit === null ? "" : `\n${tr("Commit", "提交")}: ${forDisplay(commitRecordText(item.commit))}`}`;
}

function snapshotPhases(snapshot: TodoNgSnapshot) {
	return snapshot.phases.map((phase) => ({
		id: phase.name,
		title: forDisplay(phase.name),
		collapsed: false,
		items: phase.items.map((item) => ({
			id: item.id,
			text: forDisplay(item.title),
			status: checklistStatus(item.status),
			note: `${uiTimeEstimate(item)}\n${fullNote(item)}`,
		})),
	}));
}

function goalKv(goal: TodoNgSnapshot["goal"], fields: "objective" | "all" = "all"): JSXNode {
	const missing = tr("[goal missing]", "[缺少目标]");
	const value = (text: string | undefined): string => (text === undefined ? missing : forDisplay(text));
	const objective = { k: tr("Objective", "目标"), v: value(goal?.objective) };
	return node(
		"kv",
		{
			role: "todo-ng.goal",
			items:
				fields === "objective"
					? [objective]
					: [
							objective,
							{ k: tr("Measure", "衡量方式"), v: value(goal?.measure) },
							{ k: tr("Done when", "完成条件"), v: value(goal?.doneWhen) },
						],
		},
		"goal",
	);
}

export function explainAction(id: string): string {
	return `todo-ng.explain:${id}`;
}

/**
 * The label of a `/todo-ng` panel button. A terminal paints no `tone` on rows or text, so there the selected label
 * carries the accent itself; Tern paints the selected `omp.btn` row from its tone and keeps the label plain.
 */
export function buttonLabel(text: string, selected: boolean): JSXNode {
	return node("text", { spans: [selected && !nativeRendering() ? { t: text, s: "accent" } : { t: text }] });
}

export function describeSnapshot(snapshot: TodoNgSnapshot, editable = false, selectedId?: string): JSXNode[] {
	const body: JSXNode[] = [
		goalKv(snapshot.goal),
		node("checklist", { role: "todo-ng.list", mode: "full", phases: snapshotPhases(snapshot) }, "list"),
	];
	if (snapshot.phases.every((phase) => phase.items.length === 0))
		body.push(node("text", { text: tr("Todo list is empty.", "待办列表为空。") }));
	if (editable) {
		for (const phase of snapshot.phases) {
			for (const item of phase.items) {
				const label = `${tr("Edit explanation", "编辑说明")}: ${forDisplay(item.title)}`;
				const selected = selectedId === item.id;
				body.push(
					node(
						"row",
						{
							role: "omp.btn",
							actions: { click: explainAction(item.id) },
							title: label,
							tone: selected ? "accent" : undefined,
							children: buttonLabel(label, selected),
						},
						explainAction(item.id),
					),
				);
			}
		}
	}
	return body;
}

export const HUD_OPEN_ACTION = "todo-ng.open";

export type HudHandlers = {
	readonly onToggle: (collapsed: boolean) => void;
	readonly onOpen: () => void;
};

const NO_HUD_HANDLERS: HudHandlers = { onToggle: () => {}, onOpen: () => {} };

export function describeTodoHud(snapshot: TodoNgSnapshot, expanded = false, handlers: HudHandlers = NO_HUD_HANDLERS): JSXNode {
	let total = 0;
	let closed = 0;
	let active: string | undefined;
	let pending: string | undefined;
	for (const phase of snapshot.phases) {
		for (const item of phase.items) {
			total++;
			switch (item.status) {
				case "completed":
				case "abandoned":
					closed++;
					break;
				case "in_progress":
					active ??= forDisplay(item.title);
					break;
				case "pending":
					pending ??= forDisplay(item.title);
					break;
				default: {
					const unreachable: never = item.status;
					throw new Error(`Unexpected todo status: ${String(unreachable)}`);
				}
			}
		}
	}
	if (total === 0) return null;
	const label = active ?? pending ?? (closed === total ? tr("All done", "全部完成") : tr("Todos", "待办"));
	return node(
		"row",
		{
			role: "omp.hud.activity",
			aria: tr("Todo NG progress", "Todo NG 进度"),
			align: "center",
			gap: "sm",
			onAction: (act) => {
				if (act === HUD_OPEN_ACTION) handlers.onOpen();
			},
			children: node(
				"col",
				{
					role: "omp.hud.todo",
					aria: tr("Todo NG pill", "Todo NG 待办条"),
					gap: "none",
					children: [
						node(
							"card",
							{
								role: "todo-ng.disclosure",
								aria: tr("Todo NG disclosure", "Todo NG 展开项"),
								head: `${label} ${closed}/${total}`,
								variant: "bare",
								collapsible: true,
								collapsed: !expanded,
								onToggle: (collapsed) => handlers.onToggle(collapsed),
								children: node("checklist", { role: "todo-ng.visual", mode: "hud", phases: snapshotPhases(snapshot) }, "visual"),
							},
							"control",
						),
						expanded
							? node(
									"col",
									{
										role: "todo-ng.popover",
										aria: tr("Todo NG popover", "Todo NG 弹出面板"),
										children: node(
											"col",
											{
												role: "todo-ng.details",
												gap: "sm",
												children: [
													describeSnapshot(snapshot),
													node(
														"row",
														{
															role: "omp.btn",
															actions: { click: HUD_OPEN_ACTION },
															children: node("text", { text: tr("Edit goal / explanations", "编辑目标/说明") }),
														},
														"edit",
													),
												],
											},
											"details",
										),
									},
									"popover",
								)
							: undefined,
					],
				},
				"pill",
			),
		},
		"todo-ng.hud",
	);
}

type RenderOptions = Pick<ToolRenderResultOptions, "expanded" | "isPartial">;

type HeadStatus = "running" | "succeeded" | "failed";

function statusGlyph(status: HeadStatus): JSXNode {
	switch (status) {
		case "running":
			return node("spinner", {}, "status");
		case "succeeded":
			return node("icon", { name: "status.success", tone: "success" }, "status");
		case "failed":
			return node("icon", { name: "status.error", tone: "error" }, "status");
		default: {
			const unreachable: never = status;
			throw new Error(`Unexpected head status: ${String(unreachable)}`);
		}
	}
}

function callSummary(call: TodoCallPreview): string {
	const parts: string[] = [];
	if (call.goal?.title !== undefined) parts.push(forDisplay(call.goal.title));
	if (call.add.length > 0) parts.push(`add ${call.add.length}`);
	if (call.start_id !== undefined) parts.push(`start ${forDisplay(call.start_id)}`);
	if (call.explain.length > 0) parts.push(`explain ${call.explain.length}`);
	if (call.estimate.length > 0) parts.push(`estimate ${call.estimate.length}`);
	if (call.done_id !== undefined) parts.push(`done ${forDisplay(call.done_id)}`);
	if (call.drop_ids.length > 0) parts.push(`drop ${call.drop_ids.length}`);
	if (parts.length === 0 && call.complete) parts.push(`view ${forDisplay(call.view ?? "all")}`);
	return parts.join(" · ");
}

function headRow(status: HeadStatus, summary: readonly string[]): JSXNode {
	const text = summary.filter((part) => part.length > 0).join(" · ");
	return node(
		"row",
		{
			role: "todo-ng.head",
			gap: "sm",
			align: "center",
			children: [
				statusGlyph(status),
				node("text", { spans: [{ t: tr("Todo", "待办"), s: "accent" }], wrap: "none" }, "label"),
				text.length === 0 ? undefined : node("text", { text, tone: "muted", wrap: "none", truncate: "end", shrink: 1 }, "summary"),
			],
		},
		"head",
	);
}

function progressText(details: ReadTodoDetails): string {
	const items = details.more.phases.flatMap((phase) => phase.items);
	if (items.length === 0) return "";
	return `${items.filter(isClosedTodo).length}/${items.length}`;
}

function carriesMoreThanHost(snapshot: TodoNgSnapshot): boolean {
	if (snapshot.goal !== null) return true;
	return snapshot.phases.some((phase) =>
		phase.items.some((item) => item.explanation !== null || item.estimate.kind === "estimated" || item.commit !== null),
	);
}

function card(head: JSXNode, body: readonly JSXNode[]): JSXNode {
	return node("col", { role: "todo-ng.card", gap: "sm", children: [head, ...body] });
}

export function renderTodoCall(args: unknown): JSXNode | undefined {
	const call = previewTodoArgs(args);
	const preview = node(
		"col",
		{
			role: "todo-ng.preview",
			gap: "sm",
			children: callPreviewLines(call).map((text, index) => node("text", { text, wrap: "word" }, `line-${index}`)),
		},
		"preview",
	);
	if (nativeRendering()) return preview;
	return card(headRow("running", [callSummary(call)]), [preview]);
}

function errorText(result: AgentToolResult<unknown>): string {
	const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	if (text.length > 0) return forDisplay(text);
	return result.isError ? tr("Todo operation failed", "待办操作失败") : tr("Invalid todo-ng result details", "Todo NG 结果详情无效");
}

export function renderTodoResult(result: AgentToolResult<unknown>, options: RenderOptions, args?: unknown): JSXNode | undefined {
	const parsed = detailsSchema.safeParse(result.details);
	const native = nativeRendering();
	if (result.isError || !parsed.success) {
		if (native) return undefined;
		return card(headRow("failed", [callSummary(previewTodoArgs(args ?? {}))]), [
			node("text", { role: "todo-ng.error", tone: "error", text: errorText(result), wrap: "word" }, "error"),
		]);
	}
	const expanded = options.expanded && !options.isPartial;
	const panel = node("col", { role: "todo-ng.panel", gap: "sm", children: resultPanel(parsed.data, expanded) }, "panel");
	if (native) return carriesMoreThanHost(parsed.data.more) ? panel : undefined;
	return card(headRow("succeeded", [progressText(parsed.data), callSummary(previewTodoArgs(args ?? {}))]), [panel]);
}

function resultPanel(details: ReadTodoDetails, expanded: boolean): JSXNode[] {
	const { more } = details;
	const phases = more.phases.filter((phase) => phase.items.length > 0);
	if (phases.length === 0) return [node("text", { text: tr("Todo list is empty.", "待办列表为空。"), wrap: "word" }, "empty")];
	const view = resultView(details, expanded);
	if (view.kind === "delta") {
		const children: JSXNode[] = [];
		if (view.goalChanged) children.push(goalKv(more.goal));
		if (view.phases.length > 0) {
			const deltaPhases = view.phases.map((phase, p) => ({
				id: `p${p}`,
				title: forDisplay(phase.name),
				collapsed: false,
				items: phase.items.map((item, t) => ({
					id: `p${p}.${t}`,
					text: compactTodoLabel(item),
					status: checklistStatus(item.status),
					note: view.explained.has(item.id) ? explanationNote(item) : undefined,
				})),
			}));
			children.push(node("checklist", { role: "todo-ng.list", mode: "full", phases: deltaPhases }, "list"));
		}
		return children;
	}
	const goal = goalKv(more.goal, expanded ? "all" : "objective");
	const fullPhases = phases.map((phase, p) => ({
		id: `p${p}`,
		title: forDisplay(phase.name),
		collapsed: !expanded && phase.items.every(isClosedTodo),
		items: phase.items.map((item, t) => ({
			id: `p${p}.${t}`,
			text: compactTodoLabel(item),
			status: checklistStatus(item.status),
			note: expanded ? fullNote(item) : undefined,
		})),
	}));
	return [goal, node("checklist", { role: "todo-ng.list", mode: "full", phases: fullPhases }, "list")];
}
