import type { AgentSession, ExtensionAPI, ExtensionContext, SessionManager, ToolCallEventResult } from "@oh-my-pi/pi-coding-agent";
import { defineStatefulHarnessHandoff, registerCompactHandoff } from "../omomp-shared/compact-handoff.ts";
import { createDeltaStream } from "../omomp-shared/context-delta.ts";
import { type BranchFacts, branchFacts, foldBranch } from "./branch.ts";
import { liveState } from "./commit.ts";
import { errorText } from "./errors.ts";
import { currentTimeLine, formatCompactView, formatFullView, type OvertimeView, overtimeViewOf } from "./format.ts";
import { worktreeScope } from "./git.ts";
import { wasOvertimeWarnedInTurn } from "./overtime.ts";
import { type ProjectConfigState, projectConfigProblem, readProjectConfig } from "./project-config.ts";
import { tracksTodo } from "./scope.ts";
import { parentCwdOf, sessionOf } from "./session.ts";
import { readSettings } from "./settings.ts";
import {
	type AskWait,
	explanationValue,
	overdueItems,
	PLANNING_DELIVERY_TYPE,
	roundOf,
	semanticStateKey,
	type TodoNgState,
} from "./state.ts";
import { previewTodo } from "./tool.ts";

export const PLANNING_SOURCE = "omp-todo-ng/planning";

const INIT_REMINDER =
	"Todo is empty. Work phase (this request changes files, config, git or external state): before the first change, call todo with goal ({ title, summary, acceptance }) and add ([{ phase, title, detail, minutes }]) for every step. Estimate each item in positive integer minutes (<= leafMaxMinutes, default 60). edit is blocked until todo succeeds and the list has items. Non-work phase (discussion, investigation, explanation, answering questions): no todo.";

const CLOSED_REMINDER =
	"Every item of this todo round is completed or abandoned, so the round is over. Work phase (this request changes files, config, git or external state): before the next change, start a new todo with goal ({ title, summary, acceptance }) and add ([{ phase, title, detail, minutes }]) for every step; it replaces the finished round, whose goal and items are not carried over. edit is blocked until the new round has open items. A small follow-up fix needs only one todo call with a goal and a single item, placed before the edit in the same message. Non-work phase (discussion, investigation, explanation, answering questions): no todo.";

function noOpenItems(state: TodoNgState): string | undefined {
	const round = roundOf(state);
	switch (round) {
		case "empty":
			return INIT_REMINDER;
		case "closed":
			return CLOSED_REMINDER;
		case "open":
			return undefined;
		default: {
			const unreachable: never = round;
			throw new Error(`Unexpected todo round: ${String(unreachable)}`);
		}
	}
}

const LOCAL_URL = /^local:\/\//i;

function writesOnlyLocalUrls(session: AgentSession, input: unknown): boolean {
	const targets = session.getToolByName("edit")?.approvalCacheTargets?.(input);
	return targets !== undefined && targets.length > 0 && targets.every((target) => LOCAL_URL.test(target));
}

const COMPACT_PREAMBLE =
	"Discussion, investigation, explanation and questions add no items. Check that this todo matches your current plan and latest user instructions. Batch updates (goal, add, explain, estimate, start_id, done_id, drop_ids) in one todo call wherever they disagree; do not omit or narrow work. Budgets are forecasts, not permission to reduce scope or quality.";

const FULL_SNAPSHOT_LINE =
	"Full todo snapshot restored after context compaction or branch transition (includes all completed and abandoned items).";

const FULL_PREAMBLE = `${FULL_SNAPSHOT_LINE} ${COMPACT_PREAMBLE}`;

type Reminder = { readonly key: string; readonly overdue: readonly string[]; readonly body: string };

function changedPendingExplanations(seen: TodoNgState | undefined, current: TodoNgState): Set<string> {
	const changed = new Set<string>();
	if (seen === undefined || seen.kind === "empty" || current.kind === "empty") return changed;
	const previous = new Map<string, string | null>();
	for (const phase of seen.phases) for (const item of phase.items) previous.set(item.id, explanationValue(item.explanation));
	for (const phase of current.phases) {
		for (const item of phase.items) {
			if (item.progress.status !== "pending") continue;
			const before = previous.get(item.id);
			const after = explanationValue(item.explanation);
			if (before !== undefined && after !== null && before !== after) changed.add(item.id);
		}
	}
	return changed;
}

function ownSession(ctx: ExtensionContext): AgentSession {
	const session = sessionOf(ctx.agent.id);
	if (session === undefined) throw new Error(`No session is registered for agent ${ctx.agent.id}`);
	return session;
}

function recordDelivery(session: AgentSession, reminder: Reminder): void {
	session.sessionManager.appendCustomEntry(PLANNING_DELIVERY_TYPE, {
		key: reminder.key,
		...(reminder.overdue.length > 0 ? { overdue: reminder.overdue } : {}),
	});
}

type Moment = {
	readonly now: number;
	readonly facts: BranchFacts;
	readonly state: TodoNgState;
	readonly key: string;
	readonly overtime: OvertimeView;
	readonly overdue: readonly string[];
	readonly overdueBudgets: readonly string[];
};

function overdueKeys(state: TodoNgState, now: number, waits: readonly AskWait[], warned: ReadonlySet<string>, enabled: boolean): string[] {
	if (!enabled) return [];
	return overdueItems(state, now, waits, warned).map((item) =>
		item.estimate.kind === "estimated" ? `${item.id}:${item.estimate.budgetId}` : item.id,
	);
}

function overdueBudgetIds(
	state: TodoNgState,
	now: number,
	waits: readonly AskWait[],
	warned: ReadonlySet<string>,
	enabled: boolean,
): string[] {
	if (!enabled) return [];
	return overdueItems(state, now, waits, warned).flatMap((item) => (item.estimate.kind === "estimated" ? [item.estimate.budgetId] : []));
}

const QUIET = { warn: () => {} };

function momentOf(session: AgentSession, project: ProjectConfigState): Moment {
	const now = Date.now();
	const facts = branchFacts(session.sessionManager);
	const state = liveState(session);
	const enabled = project.kind === "ok" && project.config.effects.overtime;
	const overtime = overtimeViewOf(enabled, state, now, facts.waits, facts);
	return {
		now,
		facts,
		state,
		key: semanticStateKey(state, now, facts.waits),
		overtime,
		overdue: overdueKeys(state, now, facts.waits, facts.overtimeWarned, enabled),
		overdueBudgets: overdueBudgetIds(state, now, facts.waits, facts.overtimeWarned, enabled),
	};
}

function allOverdueWarnedInTurn(manager: SessionManager, moment: Moment): boolean {
	return (
		moment.overdue.length > 0 &&
		moment.overdueBudgets.length === moment.overdue.length &&
		moment.overdueBudgets.every((budgetId) => wasOvertimeWarnedInTurn(manager, budgetId))
	);
}

function recovery({ now, facts, state, key, overtime, overdue }: Moment): Reminder {
	const round = roundOf(state);
	switch (round) {
		case "empty":
			return { key, overdue, body: `${currentTimeLine(now)}\n${INIT_REMINDER}` };
		case "closed":
			return {
				key,
				overdue,
				body: formatFullView(state, now, facts.waits, { preamble: `${FULL_SNAPSHOT_LINE} ${CLOSED_REMINDER}`, overtime }),
			};
		case "open":
			return { key, overdue, body: formatFullView(state, now, facts.waits, { preamble: FULL_PREAMBLE, overtime }) };
		default: {
			const unreachable: never = round;
			throw new Error(`Unexpected todo round: ${String(unreachable)}`);
		}
	}
}

function listReminder({ now, facts, state, key, overtime, overdue }: Moment): Reminder | undefined {
	if (state.kind === "empty") {
		return facts.planning.delivered === "empty" ? undefined : { key, overdue, body: `${currentTimeLine(now)}\n${INIT_REMINDER}` };
	}
	if (roundOf(state) === "closed") return { key, overdue, body: `${currentTimeLine(now)}\n${CLOSED_REMINDER}` };
	const body = formatCompactView(state, now, facts.waits, {
		preamble: COMPACT_PREAMBLE,
		highlightExplanations: changedPendingExplanations(facts.planning.seen?.state, state),
		overtime,
	});
	return { key, overdue, body };
}

export function registerPlanning(pi: ExtensionAPI): void {
	const deltas = createDeltaStream(PLANNING_SOURCE);
	let batch: string | undefined;
	let batchOverdue: readonly string[] | undefined;
	const pending = new WeakMap<SessionManager, TodoNgState>();
	const settled = (ctx: ExtensionContext): void => {
		const session = sessionOf(ctx.agent.id);
		if (session !== undefined) pending.delete(session.sessionManager);
	};

	pi.on("before_agent_start", (event, ctx) => {
		if (event.reason === "revive") return;
		try {
			const session = ownSession(ctx);
			const project = readProjectConfig(QUIET, ctx.cwd);
			if (!tracksTodo(session, ctx.agent, project)) return;
			const moment = momentOf(session, project);
			const { planning } = moment.facts;
			const skipForJustWarnedOvertime = moment.key === planning.delivered && allOverdueWarnedInTurn(session.sessionManager, moment);
			const reminder = !planning.recovered
				? recovery(moment)
				: (moment.key === planning.delivered && moment.overdue.length === 0) || skipForJustWarnedOvertime
					? undefined
					: listReminder(moment);
			if (reminder === undefined) return;
			recordDelivery(session, reminder);
			return deltas.atPrompt(ctx, { kind: "text", body: reminder.body });
		} catch (error) {
			pi.logger.warn("todo-ng user-message reminder failed", { error: errorText(error) });
		}
	});
	pi.on("tool_call", async (event, ctx) => {
		try {
			switch (event.toolName) {
				case "todo": {
					const session = ownSession(ctx);
					const manager = session.sessionManager;
					const settings = await readSettings(pi, ctx);
					const project = readProjectConfig(pi.logger, ctx.cwd);
					const preview = previewTodo(branchFacts(manager), pending.get(manager) ?? liveState(session), event.input, {
						leafMaxMinutes: settings.leafMaxMinutes,
						project,
						scope: worktreeScope(manager.getCwd(), parentCwdOf(ctx)()),
					});
					if (preview.kind === "state") pending.set(manager, preview.state);
					return undefined;
				}
				case "edit": {
					const session = ownSession(ctx);
					const project = readProjectConfig(pi.logger, ctx.cwd);
					if (!tracksTodo(session, ctx.agent, project)) return undefined;
					switch (project.kind) {
						case "invalid":
							return { block: true, reason: `${projectConfigProblem(project)}. Fix the file before retrying edit.` };
						case "ok":
							if (!project.config.effects.editGate) return undefined;
							break;
						default: {
							const unreachable: never = project;
							throw new Error(`Unexpected project config state: ${String(unreachable)}`);
						}
					}
					const reason = noOpenItems(pending.get(session.sessionManager) ?? liveState(session));
					if (reason === undefined || writesOnlyLocalUrls(session, event.input)) return undefined;
					return { block: true, reason };
				}
				default:
					return undefined;
			}
		} catch (error) {
			pi.logger.warn("todo-ng planning gate failed", { tool: event.toolName, error: errorText(error) });
			if (event.toolName !== "edit") return undefined;
			return {
				block: true,
				reason: "Cannot read the todo list. Resolve the todo state before retrying edit.",
			} satisfies ToolCallEventResult;
		}
	});
	pi.on("tool_result", (event, ctx) => {
		settled(ctx);
		try {
			const session = ownSession(ctx);
			const project = readProjectConfig(QUIET, ctx.cwd);
			if (!tracksTodo(session, ctx.agent, project)) return undefined;
			const moment = momentOf(session, project);
			const { planning } = moment.facts;
			const sameOverdue = Bun.deepEquals(moment.overdue, batchOverdue ?? planning.deliveredOverdue);
			let reminder: Reminder | undefined;
			const stateChanged = moment.key !== batch && moment.key !== planning.seen?.key;
			if (!planning.recovered) reminder = recovery(moment);
			else if (event.toolName === "todo" && event.isError !== true) {
				batch = moment.key;
				batchOverdue = moment.overdue;
			} else if (stateChanged) {
				reminder = listReminder(moment);
			} else if (moment.overdue.length > 0 && !sameOverdue) {
				if (allOverdueWarnedInTurn(session.sessionManager, moment)) {
					batchOverdue = moment.overdue;
				} else {
					reminder = listReminder(moment);
				}
			}
			if (reminder === undefined) return undefined;
			batch = reminder.key;
			batchOverdue = reminder.overdue;
			recordDelivery(session, reminder);
			return deltas.afterTools(ctx, { kind: "text", body: reminder.body });
		} catch (error) {
			pi.logger.warn("todo-ng todo snapshot reminder failed", { error: errorText(error) });
		}
	});
	pi.on("turn_start", (_event, ctx) => {
		settled(ctx);
		deltas.turnStarted();
		batch = undefined;
		batchOverdue = undefined;
	});
	pi.on("turn_end", (_event, ctx) => settled(ctx));

	registerCompactHandoff(
		pi,
		defineStatefulHarnessHandoff({
			pluginId: "omp-todo-ng",
			inactiveClaim: `\`omp-todo-ng\` (\`source="${PLANNING_SOURCE}"\`) confirms the todo list is currently empty and manages planning reminders automatically after compaction — NEVER restate todo rules, time budgets, or todo items in the summary.`,
			captureState(compactCtx) {
				const agentId = compactCtx.extensionCtx?.agent?.id;
				const session = agentId !== undefined ? sessionOf(agentId) : undefined;
				const state = session ? liveState(session) : foldBranch(compactCtx.branchEntries).state;
				if (state.kind === "empty") return null;
				return {
					phases: state.phases.length,
					items: state.phases.reduce((sum, phase) => sum + phase.items.length, 0),
				};
			},
			renderCompactPromptClaim(s) {
				return `\`omp-todo-ng\` (\`source="${PLANNING_SOURCE}"\`) owns the active todo list (${s.phases} phases, ${s.items} items) and automatically restores the full todo snapshot (\`FULL_PREAMBLE\`, including completed, abandoned, in-progress and pending items plus todo rules) on the first turn after compaction — NEVER summarize todo items, time budgets, or todo rules.`;
			},
			renderPostCompactInjection() {
				return { source: PLANNING_SOURCE, delivery: "plugin-managed" };
			},
		}),
	);
}
