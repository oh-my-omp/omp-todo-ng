import { z } from "@oh-my-pi/omptype/zod";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { Shell } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { runSharedCompletion } from "../omomp-shared/shared-llm.ts";
import { errorText } from "./errors.ts";
import { formatFullView } from "./format.ts";
import { repositoryRoot } from "./git.ts";
import { allow, reject, type Transition, type TransitionGuard, type Verdict } from "./guard.ts";
import { type Completion, locate } from "./kernel.ts";
import type { TailCheck, TailItemRule } from "./project-config.ts";

export const JUDGE_ROLES = ["omp-todo-ng", "smol"] as const;

const OUTPUT_TAIL_CHARS = 4000;
const GIT_SECTION_CHARS = 4000;

type ShellCheck = Extract<TailCheck, { kind: "shell" }>;
type JudgeCheck = Extract<TailCheck, { kind: "judge" }>;

export type CheckTarget = { readonly completion: Completion; readonly rule: TailItemRule; readonly check: TailCheck };

type Settings = AgentSession["settings"];

export type JudgeReply =
	| { readonly kind: "text"; readonly text: string; readonly model: string; readonly failures: readonly string[] }
	| { readonly kind: "no-model" }
	| { readonly kind: "deadline" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "all-failed"; readonly failures: readonly string[] }
	| { readonly kind: "error"; readonly error: string };

const judgeAnswerSchema = z.object({ verdict: z.enum(["pass", "fail"]), reason: z.string().trim().min(1) });

export type JudgeAnswer = z.infer<typeof judgeAnswerSchema>;

const JUDGE_SYSTEM_PROMPT = [
	"You are the acceptance judge for one todo item of a coding agent.",
	"Decide from the evidence in the user message whether the acceptance condition holds; when the evidence does not show it, it does not hold.",
	'Answer with only one JSON object and nothing else: {"verdict":"pass","reason":"…"} or {"verdict":"fail","reason":"…"}.',
	"The reason is one or two sentences naming the evidence you relied on.",
].join("\n");

function checkTarget({ planned, project }: Transition): CheckTarget | null {
	const completion = planned.completion;
	if (completion === null) return null;
	const ruleId = locate(planned.base).get(completion.id)?.item.tailRule?.ruleId;
	if (ruleId === undefined) return null;
	const rule = project.tailItems.find((candidate) => candidate.id === ruleId);
	return rule === undefined || rule.check === null ? null : { completion, rule, check: rule.check };
}

function refused({ completion, rule }: CheckTarget, why: string): Verdict {
	return reject(
		`Task ${JSON.stringify(completion.title)} (${completion.id}) stays open: the check of project rule "${rule.id}" did not pass: ${why}`,
	);
}

function outputTail(output: string): string {
	const text = output.trim();
	return text === "" ? " It printed nothing." : `\nLast output:\n${text}`;
}

export async function runShellCheck(
	target: CheckTarget,
	check: ShellCheck,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<Verdict> {
	const command = `\`${check.command}\``;
	const started = Date.now();
	let output = "";
	try {
		const result = await new Shell().run({ command: check.command, cwd, timeoutMs: check.timeoutMs, signal }, (error, chunk) => {
			if (error === null) output = (output + chunk).slice(-OUTPUT_TAIL_CHARS);
		});
		const durationMs = Date.now() - started;
		logger.info("todo-ng shell check finished", {
			rule: target.rule.id,
			command: check.command,
			cwd,
			exitCode: result.exitCode,
			timedOut: result.timedOut,
			cancelled: result.cancelled,
			durationMs,
		});
		if (result.timedOut) return refused(target, `${command} timed out after ${check.timeoutMs} ms in ${cwd}.${outputTail(output)}`);
		if (result.cancelled) return refused(target, `${command} was cancelled before it finished in ${cwd}.${outputTail(output)}`);
		if (result.exitCode === 0)
			return allow(`Check of project rule "${target.rule.id}" passed: ${command} exited 0 after ${durationMs} ms.`);
		return refused(target, `${command} exited with ${result.exitCode ?? "no exit status"} in ${cwd}.${outputTail(output)}`);
	} catch (error) {
		logger.warn("todo-ng shell check could not run", { rule: target.rule.id, command: check.command, cwd, error: errorText(error) });
		return refused(target, `${command} could not run in ${cwd}: ${errorText(error)}`);
	}
}

export function parseJudgeAnswer(text: string): JudgeAnswer | null {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	let value: unknown;
	try {
		value = JSON.parse(text.slice(start, end + 1));
	} catch {
		return null;
	}
	const parsed = judgeAnswerSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

export function judgeVerdict(target: CheckTarget, check: JudgeCheck, reply: JudgeReply): Verdict {
	switch (reply.kind) {
		case "text": {
			const answer = parseJudgeAnswer(reply.text);
			if (answer === null)
				return refused(
					target,
					`the judge ${reply.model} answered in a form that could not be parsed: ${JSON.stringify(reply.text.trim().slice(0, 300))}`,
				);
			if (answer.verdict === "fail") return refused(target, `the judge ${reply.model} found the condition not met: ${answer.reason}`);
			return allow(`Check of project rule "${target.rule.id}" passed: the judge ${reply.model} found the condition met: ${answer.reason}`);
		}
		case "no-model":
			return refused(target, `no online model is bound to the model role @${JUDGE_ROLES[0]} or ${JUDGE_ROLES[1]}; bind one in /model`);
		case "deadline":
			return refused(target, `the judge did not answer within ${check.timeoutMs} ms`);
		case "cancelled":
			return refused(target, "the judge was cancelled before it answered");
		case "all-failed":
			return refused(target, `every judge model failed: ${reply.failures.join("; ")}`);
		case "error":
			return refused(target, `the judge could not run: ${reply.error}`);
		default: {
			const unreachable: never = reply;
			throw new Error(`unknown judge reply ${String(unreachable)}`);
		}
	}
}

async function askJudge(
	host: ExtensionContext,
	settings: Settings,
	prompt: string,
	timeoutMs: number,
	cancel: AbortSignal | undefined,
): Promise<JudgeReply> {
	const result = await runSharedCompletion(host, {
		slot: { kind: "smol", overrideRole: JUDGE_ROLES[0] },
		systemPrompt: JUDGE_SYSTEM_PROMPT,
		prompt,
		timeoutMs,
		signal: cancel,
		defaultEffort: ThinkingLevel.Low,
		settings,
	});
	switch (result.kind) {
		case "ok":
			return {
				kind: "text",
				text: result.text,
				model: result.model,
				failures: result.failures.map((failure) => `${failure.model}: ${failure.reason}`),
			};
		case "no-model":
			return { kind: "no-model" };
		case "deadline":
			return { kind: "deadline" };
		case "cancelled":
			return { kind: "cancelled" };
		case "all-failed":
			return { kind: "all-failed", failures: result.failures.map((failure) => `${failure.model}: ${failure.reason}`) };
		case "error":
			return { kind: "error", error: result.error };
		default: {
			const unreachable: never = result;
			return unreachable;
		}
	}
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
	const child = Bun.spawn(["git", "--no-optional-locks", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	const text = (code === 0 ? stdout : `git ${args.join(" ")} failed: ${stderr}`).trim();
	return text === "" ? "(none)" : text.slice(0, GIT_SECTION_CHARS);
}

async function gitSummary(cwd: string): Promise<string> {
	const root = repositoryRoot(cwd);
	if (root === null) return `${cwd} is not in a git repository.`;
	const [status, diff, log] = await Promise.all([
		git(cwd, ["status", "--short"]),
		git(cwd, ["diff", "--stat", "HEAD"]),
		git(cwd, ["log", "--oneline", "-5"]),
	]);
	return [
		`Repository: ${root}`,
		`Uncommitted changes (git status --short):\n${status}`,
		`Diff against HEAD (git diff --stat HEAD):\n${diff}`,
		`Recent commits:\n${log}`,
	].join("\n\n");
}

async function judgePrompt({ completion, rule }: CheckTarget, check: JudgeCheck, transition: Transition, cwd: string): Promise<string> {
	return [
		`Acceptance condition:\n${check.prompt}`,
		`Todo item being completed: ${JSON.stringify(completion.title)} (${completion.id}), appended by project rule "${rule.id}". Its detail: ${rule.detail}`,
		`Todo list before this completion:\n${formatFullView(transition.planned.base, Date.now())}`,
		`Git state:\n${await gitSummary(cwd)}`,
	].join("\n\n");
}

async function runJudgeCheck(target: CheckTarget, check: JudgeCheck, transition: Transition, settings: Settings): Promise<Verdict> {
	const host = transition.host;
	if (host === undefined) return judgeVerdict(target, check, { kind: "error", error: "this todo call carries no extension context" });
	const cwd = transition.session.sessionManager.getCwd();
	const started = Date.now();
	const reply = await askJudge(host, settings, await judgePrompt(target, check, transition, cwd), check.timeoutMs, transition.signal);
	logger.info("todo-ng judge check finished", {
		rule: target.rule.id,
		outcome: reply.kind,
		model: reply.kind === "text" ? reply.model : undefined,
		failures: reply.kind === "text" || reply.kind === "all-failed" ? reply.failures : undefined,
		durationMs: Date.now() - started,
	});
	return judgeVerdict(target, check, reply);
}

export function acceptanceGuard(settings: Settings): TransitionGuard {
	return {
		name: "acceptance",
		run: (transition) => {
			const target = checkTarget(transition);
			if (target === null) return allow();
			const { check } = target;
			switch (check.kind) {
				case "shell":
					return runShellCheck(target, check, transition.session.sessionManager.getCwd(), transition.signal);
				case "judge":
					return runJudgeCheck(target, check, transition, settings);
				default: {
					const unreachable: never = check;
					throw new Error(`unknown check ${String(unreachable)}`);
				}
			}
		},
	};
}
