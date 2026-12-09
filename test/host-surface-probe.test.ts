import { describe, expect, test } from "bun:test";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import * as codingAgent from "@oh-my-pi/pi-coding-agent";
import * as agentRegistry from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";

const SESSION_METHODS = {
	getTodoPhases: "function",
	setTodoPhases: "function",
	refreshRpcHostTools: "function",
	getPlanModeState: "function",
	getEnabledToolNames: "function",
	setActiveToolsByName: "function",
	getActiveToolNames: "function",
	getAllToolNames: "function",
	getAllToolInfos: "function",
	getToolByName: "function",
} as const satisfies Readonly<Record<string, MemberKind>>;

const SESSION_GETTERS = ["model", "wakeSources"] as const;

const AGENT_METHODS = { addBeforeModelCallHook: "function" } as const satisfies Readonly<Record<string, MemberKind>>;

const REGISTRY_METHODS = { get: "function", register: "function", unregister: "function" } as const satisfies Readonly<
	Record<string, MemberKind>
>;

function gaps(owner: string, target: object, expected: Readonly<Record<string, MemberKind>>): string[] {
	const found = describeProbeGaps(owner, probeMembers(target, expected));
	return found === "" ? [] : found.split("\n");
}

function getterGaps(owner: string, target: object, members: readonly string[]): string[] {
	return members.flatMap((member) => {
		for (let at: object | null = target; at !== null; at = Object.getPrototypeOf(at)) {
			const descriptor = Object.getOwnPropertyDescriptor(at, member);
			if (descriptor === undefined) continue;
			return typeof descriptor.get === "function" ? [] : [`${owner}.${member}: expected getter, found ${typeof descriptor.value}`];
		}
		return [`${owner}.${member}: expected getter, found undefined`];
	});
}

function sessionGaps(prototype: object): string[] {
	return [
		...gaps("AgentSession.prototype", prototype, SESSION_METHODS),
		...getterGaps("AgentSession.prototype", prototype, SESSION_GETTERS),
	];
}

describe("host surface todo-ng reaches past the extension API", () => {
	test("every module, prototype member and registry method exists in the installed omp", () => {
		expect([
			...gaps("@oh-my-pi/pi-coding-agent", codingAgent, { AgentSession: "function" }),
			...gaps("@oh-my-pi/pi-coding-agent/registry/agent-registry", agentRegistry, { AgentRegistry: "function" }),
			...gaps("@oh-my-pi/pi-agent-core", agentCore, { Agent: "function" }),
			...sessionGaps(codingAgent.AgentSession.prototype),
			...gaps("Agent.prototype", agentCore.Agent.prototype, AGENT_METHODS),
			...gaps("AgentRegistry", agentRegistry.AgentRegistry, { global: "function" }),
			...gaps("AgentRegistry.global()", agentRegistry.AgentRegistry.global(), REGISTRY_METHODS),
		]).toEqual([]);
	});

	test("a missing or retyped member is reported by owner, name and found kind", () => {
		const drifted = Object.create(codingAgent.AgentSession.prototype, {
			refreshRpcHostTools: { value: undefined },
			getTodoPhases: { value: "getTodoPhases" },
			wakeSources: { value: [] },
		});
		expect(sessionGaps(drifted)).toEqual([
			"AgentSession.prototype.getTodoPhases: expected function, found string",
			"AgentSession.prototype.refreshRpcHostTools: expected function, found undefined",
			"AgentSession.prototype.wakeSources: expected getter, found object",
		]);
		expect(gaps("AgentRegistry.global()", { get: () => undefined, register: () => undefined }, REGISTRY_METHODS)).toEqual([
			"AgentRegistry.global().unregister: expected function, found undefined",
		]);
		expect(gaps("Agent.prototype", { addBeforeModelCallHook: 1 }, AGENT_METHODS)).toEqual([
			"Agent.prototype.addBeforeModelCallHook: expected function, found number",
		]);
	});
});
