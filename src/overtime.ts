import type { AgentSession, ExtensionAPI, ExtensionContext, SessionManager, ToolCallEventResult } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { escapeXmlText } from "@oh-my-pi/pi-utils";
import { deferDuringCompaction, isCompacting } from "../omomp-shared/compact-handoff.ts";
import { createDeltaStream } from "../omomp-shared/context-delta.ts";
import { tr } from "../omomp-shared/i18n.ts";
import { branchFacts } from "./branch.ts";
import { liveState } from "./commit.ts";
import { errorText } from "./errors.ts";
import { currentTimeLine, formatClock } from "./format.ts";
import { readProjectConfig } from "./project-config.ts";
import { type RenderedMessage, reminderChecklist } from "./reminder-checklist.ts";
import { tracksOvertime } from "./scope.ts";
import { sessionOf } from "./session.ts";
import {
	dueAt,
	elapsedOf,
	OVERTIME_TYPE,
	type OvertimeRecord,
	type OvertimeStreak,
	overtimeDetailsSchema,
	overtimeStreak,
	roundOf,
} from "./state.ts";

type DeadlineBinding = {
	readonly ctx: ExtensionContext;
	readonly session: AgentSession;
	run: "working" | "settled";
	timer?: { readonly handle: Timer; readonly deadline: number };
};

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const warnedInTurn = new WeakMap<SessionManager, Set<string>>();

function markWarnedInTurn(manager: SessionManager, budgetId: string): void {
	let budgets = warnedInTurn.get(manager);
	if (budgets === undefined) {
		budgets = new Set();
		warnedInTurn.set(manager, budgets);
	}
	budgets.add(budgetId);
}

function unmarkWarnedInTurn(manager: SessionManager, budgetId: string): void {
	warnedInTurn.get(manager)?.delete(budgetId);
}

function clearWarnedInTurn(manager: SessionManager): void {
	warnedInTurn.delete(manager);
}

export function wasOvertimeWarnedInTurn(manager: SessionManager, budgetId: string): boolean {
	return warnedInTurn.get(manager)?.has(budgetId) === true;
}

function overtimeBody(
	title: string,
	phase: string,
	estimatedMinutes: number,
	dueAt: number,
	now: number,
	agentKind: "main" | "sub",
	streak: OvertimeStreak,
): string {
	const dueClock = formatClock(dueAt, now);
	const nowClock = formatClock(now, now);
	const safeTitle = escapeXmlText(title);
	const safePhase = escapeXmlText(JSON.stringify(phase));
	const header =
		streak.count >= 2 && streak.previous !== null
			? `REPEAT OVERTIME FAILURE (#${streak.count}; previous: "${escapeXmlText(streak.previous.title)}" at ${formatClock(streak.previous.warnedAt, now)}): todo item "${safeTitle}" missed its ${dueClock} deadline (${estimatedMinutes} min estimate; now ${nowClock}).`
			: `OVERTIME FAILURE: todo item "${safeTitle}" missed its ${dueClock} deadline (${estimatedMinutes} min estimate; now ${nowClock}).`;
	const escalation =
		streak.count >= 3
			? `\nSTOP THE LOOP: ${streak.count} consecutive overruns prove the current approach is broken. Splitting into another item and resuming the same wait/retry loop is unacceptable — take a concrete structural intervention now or escalate the recurring bottleneck directly to ${agentKind === "sub" ? "your parent" : "the user"}.`
			: streak.count === 2
				? "\nESCALATION: This is overrun #2. A second overrun means the previous response did not remove the bottleneck — you MUST change how this work runs before continuing."
				: "";
	const ownership =
		agentKind === "sub"
			? "As a subagent, you MUST surface this overrun, the verified blocker, and your change of approach to your parent — do not silently burn more budget."
			: "Do not passively wait: inspect running workers/jobs (proc://, the slowest child's history://, live logs) and check whether completed partial outputs can be processed now instead of blocking on a full swarm/job finish. If the root cause is still unproven, consult a subagent or escalate to the user.";
	return `${currentTimeLine(now)}
${header}${escalation}
Presume the plan or execution approach is at fault. "Estimate was too tight", "scope grew", or "still waiting on swarm/jobs/tests" are NOT valid excuses to continue unchanged.
Mandatory protocol before continuing (wait is blocked until a real inspection or corrective tool succeeds; calling todo alone does not unlock wait):
1. Audit the bottleneck from live evidence: measure what actually consumed time, inspect active jobs/subagents for stalls, drift, or wasted work, and check what partial outputs are already ready to act on now.
2. Change the approach to cut waste or unblock progress (e.g., cap/redirect straggler workers, consume finished outputs in parallel instead of waiting, isolate and fix slow/flaky root causes instead of retrying, or narrow out-of-scope work). ${ownership}
3. Report visibly to ${agentKind === "sub" ? "your parent/user" : "the user"} in assistant text (or out://) — NOT only in todo.explain or private thinking — stating: (a) the verified bottleneck, (b) the concrete change you are making now, and (c) what remains.
4. Only AFTER steps 1-3, update todo: this item's estimate is closed (estimate is rejected). Add genuinely remaining work as new items with add (phase ${safePhase}), each within the per-item limit, with estimates grounded in measured timings — never split just to reset the clock.
Do not lower expected outcome, acceptance criteria, or quality, and do not reset the list or drop/recreate this item to hide the overrun.`;
}

function waitBlockReason(audit: OvertimeRecord, streak: OvertimeStreak, agentKind: "main" | "sub"): string {
	const repeat = streak.count >= 2 ? ` (overrun #${streak.count})` : "";
	const inspect =
		agentKind === "sub"
			? "inspect the active blocker (proc://, logs, or diagnostic command) or report the overrun to your parent"
			: "inspect the live bottleneck (e.g., read proc://, the slowest child's history://, or live logs), intervene (e.g., swarm_message), or report visibly via out://";
	return `wait is blocked after overtime on "${audit.title}"${repeat}: calling todo alone does not clear an overrun. Before waiting again, complete at least one real inspection or corrective action (${inspect}), and state the verified bottleneck and your approach change visibly to ${agentKind === "sub" ? "your parent/user" : "the user"}.`;
}

function minutesText(minutes: number): string {
	return tr(`${minutes} min`, `${minutes} 分钟`);
}

export function renderOvertime(message: RenderedMessage): JSXNode | undefined {
	const parsed = overtimeDetailsSchema.safeParse(message.details);
	if (!parsed.success) return undefined;
	const { title, estimatedMinutes, elapsedMs } = parsed.data;
	const overdueAt = formatClock(parsed.data.dueAt ?? message.timestamp, message.timestamp);
	const spent = Math.max(1, Math.round(elapsedMs / 60_000));
	return reminderChecklist(
		[
			{
				text: title,
				status: "active",
				note: tr(
					`estimate ${minutesText(estimatedMinutes)} · spent ${minutesText(spent)}`,
					`预计 ${minutesText(estimatedMinutes)} · 已用 ${minutesText(spent)}`,
				),
			},
		],
		{
			note: tr(`overtime since ${overdueAt}`, `${overdueAt} 起超时`),
			header: tr(`Todo overtime since ${overdueAt}`, `待办 ${overdueAt} 起超时`),
		},
	);
}

export function registerOvertime(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(OVERTIME_TYPE, renderOvertime);
	const deltas = createDeltaStream(OVERTIME_TYPE);
	let active: DeadlineBinding | undefined;
	const pending = new Set<string>();
	const cancelTimer = (binding: DeadlineBinding): void => {
		if (binding.timer === undefined) return;
		binding.ctx.clearTimer(binding.timer.handle);
		delete binding.timer;
	};
	const stop = (): void => {
		if (active !== undefined) {
			clearWarnedInTurn(active.session.sessionManager);
			cancelTimer(active);
			active = undefined;
		}
		pending.clear();
	};
	const reschedule = (binding: DeadlineBinding): void => {
		if (active !== binding || binding.run === "settled") return;
		if (isCompacting(binding.session.sessionManager)) {
			deferDuringCompaction(binding.session.sessionManager, "omp-todo-ng:overtime", () => changed());
			return;
		}
		try {
			const project = readProjectConfig(pi.logger, binding.ctx.cwd);
			if (project.kind === "invalid" || !project.config.effects.overtime || !tracksOvertime(binding.session, binding.ctx.agent, project)) {
				cancelTimer(binding);
				return;
			}
			const facts = branchFacts(binding.session.sessionManager);
			for (const budgetId of pending) {
				if (facts.overtimeWarned.has(budgetId)) pending.delete(budgetId);
			}
			const state = liveState(binding.session);
			const now = Date.now();
			const waiting = facts.waits.some((wait) => wait.end === null);
			let nextDeadline: number | undefined;
			let emittedInPass = 0;
			if (state.kind === "list" && !waiting) {
				for (const phase of state.phases) {
					for (const item of phase.items) {
						const { estimate } = item;
						const due = dueAt(item, now, facts.waits);
						if (due === undefined || estimate.kind === "missing") continue;
						if (pending.has(estimate.budgetId) || facts.overtimeWarned.has(estimate.budgetId)) continue;
						if (due > now) {
							if (nextDeadline === undefined || due < nextDeadline) nextDeadline = due;
							continue;
						}
						const elapsedMs = elapsedOf(item.progress, now, facts.waits);
						const details = { budgetId: estimate.budgetId, title: item.title, estimatedMinutes: estimate.minutes, elapsedMs, dueAt: due };
						const streak = overtimeStreak(facts.overtimeHistory, facts.overtimesSinceUserMessage + emittedInPass, now, true);
						try {
							const notice = deltas.atPrompt(binding.ctx, {
								kind: "text",
								body: overtimeBody(item.title, phase.name, estimate.minutes, due, now, binding.ctx.agent.kind, streak),
							});
							if (notice === undefined) continue;
							pending.add(estimate.budgetId);
							markWarnedInTurn(binding.session.sessionManager, estimate.budgetId);
							emittedInPass++;
							pi.sendMessage({ ...notice.message, display: true, details }, { deliverAs: "aside" });
						} catch (error) {
							pending.delete(estimate.budgetId);
							unmarkWarnedInTurn(binding.session.sessionManager, estimate.budgetId);
							throw error;
						}
					}
				}
			}
			if (nextDeadline === undefined) {
				cancelTimer(binding);
				return;
			}
			if (binding.timer?.deadline === nextDeadline) return;
			cancelTimer(binding);
			const handle = binding.ctx.setTimeout(
				() => {
					if (binding.timer?.handle !== handle) return;
					delete binding.timer;
					reschedule(binding);
				},
				Math.min(MAX_TIMEOUT_MS, Math.max(1, nextDeadline - Date.now())),
			);
			binding.timer = { handle, deadline: nextDeadline };
		} catch (error) {
			pi.logger.warn("todo-ng overtime warning failed", { error: errorText(error) });
		}
	};
	let queued = false;
	const changed = (): void => {
		const binding = active;
		if (binding === undefined || queued) return;
		queued = true;
		queueMicrotask(() => {
			queued = false;
			reschedule(binding);
		});
	};
	const start = (ctx: ExtensionContext): void => {
		stop();
		const session = sessionOf(ctx.agent.id);
		if (session === undefined) return;
		const binding: DeadlineBinding = { ctx, session, run: "working" };
		active = binding;
		reschedule(binding);
	};
	pi.on("session_start", (_event, ctx) => start(ctx));
	pi.on("session_switch", (_event, ctx) => start(ctx));
	pi.on("session_branch", (_event, ctx) => start(ctx));
	pi.on("session_tree", (_event, ctx) => start(ctx));
	pi.on("before_agent_start", (_event, ctx) => {
		const session = sessionOf(ctx.agent.id);
		if (active === undefined || active.session !== session) {
			start(ctx);
			return;
		}
		active.run = "working";
		changed();
	});
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "wait") return undefined;
		try {
			const session = sessionOf(ctx.agent.id);
			if (session === undefined) return undefined;
			const project = readProjectConfig(pi.logger, ctx.cwd);
			if (project.kind === "invalid" || !project.config.effects.overtime) return undefined;
			if (!tracksOvertime(session, ctx.agent, project)) return undefined;
			if (roundOf(liveState(session)) !== "open") return undefined;
			const facts = branchFacts(session.sessionManager);
			if (facts.pendingOvertimeAudit === null) return undefined;
			const streak = overtimeStreak(facts.overtimeHistory, facts.overtimesSinceUserMessage, Date.now());
			return {
				block: true,
				reason: waitBlockReason(facts.pendingOvertimeAudit, streak, ctx.agent.kind),
			} satisfies ToolCallEventResult;
		} catch (error) {
			pi.logger.warn("todo-ng overtime wait gate failed", { error: errorText(error) });
			return undefined;
		}
	});
	pi.on("tool_result", (event) => {
		if (event.toolName === "ask" || event.toolName === "todo") {
			changed();
			return;
		}
		const binding = active;
		if (binding?.timer !== undefined && binding.timer.deadline <= Date.now()) {
			reschedule(binding);
		}
	});
	pi.on("message_end", (event) => {
		if (event.message.role === "toolResult" && (event.message.toolName === "ask" || event.message.toolName === "todo")) changed();
	});
	pi.on("turn_end", () => changed());
	pi.on("agent_end", (event, ctx) => {
		const binding = active;
		if (binding === undefined || event.willContinue === true || ctx.agent.kind !== "sub" || binding.session !== sessionOf(ctx.agent.id)) {
			changed();
			return;
		}
		binding.run = "settled";
		cancelTimer(binding);
	});
	pi.on("turn_start", () => {
		deltas.turnStarted();
		if (active !== undefined) clearWarnedInTurn(active.session.sessionManager);
	});
	pi.on("session_shutdown", stop);
}
