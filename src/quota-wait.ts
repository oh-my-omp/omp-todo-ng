import { type AssistantMessage, calculateRateLimitBackoffMs, isUsageLimitOutcome, parseRateLimitReason } from "@oh-my-pi/pi-ai";
import { extractRetryHint } from "@oh-my-pi/pi-utils";
import { tr } from "../omomp-shared/i18n.ts";

export const QUOTA_RESET_MARGIN_MS = 60_000;

export type QuotaResetSource = "hint" | "estimate";

export type QuotaWait = { readonly kind: "quota"; readonly resetAt: number; readonly source: QuotaResetSource };

export type CutOffWait = { readonly kind: "grace" } | QuotaWait;

const GRACE: CutOffWait = { kind: "grace" };

export function cutOffWait(message: AssistantMessage, now: number): CutOffWait {
	const errorMessage = message.errorMessage;
	if (message.stopReason !== "error" || message.errorStatus !== 429 || errorMessage === undefined) return GRACE;
	if (!isUsageLimitOutcome(429, errorMessage)) return GRACE;
	const hint = extractRetryHint(undefined, errorMessage);
	return hint === undefined
		? { kind: "quota", resetAt: now + calculateRateLimitBackoffMs(parseRateLimitReason(errorMessage)), source: "estimate" }
		: { kind: "quota", resetAt: now + hint, source: "hint" };
}

export const quotaDeadline = (wait: QuotaWait): number => wait.resetAt + QUOTA_RESET_MARGIN_MS;

const pad = (value: number): string => String(value).padStart(2, "0");

function clock(ms: number, now: number): string {
	const date = new Date(ms);
	const today = new Date(now);
	const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
	return sameDay ? time : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

export function quotaStatusLine(wait: QuotaWait, now: number): string {
	const at = clock(quotaDeadline(wait), now);
	return tr(`Todo ${at}`, `待办 ${at}`);
}

export function quotaNoticeLine(wait: QuotaWait, cancelKey: string, cancelCommand: string, now: number): string {
	const resets = clock(wait.resetAt, now);
	const reason =
		wait.source === "hint"
			? tr(`account quota 429, resets ${resets}`, `账户配额 429，将于 ${resets} 重置`)
			: tr(`account quota 429, reset estimated ${resets}`, `账户配额 429，预计于 ${resets} 重置`);
	const at = clock(quotaDeadline(wait), now);
	return tr(
		`Todo reminder scheduled for ${at} (${reason}) · ${cancelKey} or /${cancelCommand} to cancel`,
		`待办提醒计划于 ${at} 发送（${reason}）· 按 ${cancelKey} 或 /${cancelCommand} 取消`,
	);
}
