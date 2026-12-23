import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerTodoUrl } from "../src/todo-url.ts";
import { hostLogger, hostSession, runPersisted } from "./host.ts";

const root = mkdtempSync(join(tmpdir(), "todo-ng-url-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => AgentRegistry.resetGlobalForTests());

const plan = (title: string) => ({
	goal: { title: `Goal of ${title}`, summary: "m", acceptance: "d" },
	add: [
		{ phase: "P", title, detail: `Detail of ${title}`, minutes: 5 },
		{ phase: "P", title: "Later", detail: "Afterwards", minutes: 5 },
	],
});

async function read(url: string): Promise<string> {
	const { content } = await InternalUrlRouter.instance().resolve(url);
	if (typeof content !== "string") throw new Error("expected text");
	return content;
}

async function liveAgent(id: string, title: string | undefined): Promise<void> {
	const session = hostSession(SessionManager.inMemory(root));
	if (title !== undefined) await runPersisted(session, plan(title));
	AgentRegistry.global().register({
		id,
		displayName: "task:low",
		kind: "sub",
		parentId: "Main",
		status: "running",
		session: Object.setPrototypeOf(session, AgentSession.prototype) as AgentSession,
	});
}

async function finishedAgent(id: string, title: string): Promise<void> {
	const manager = SessionManager.create(root, join(root, id));
	const session = hostSession(manager);
	await runPersisted(session, plan(title));
	await manager.ensureOnDisk();
	await manager.flush();
	const sessionFile = manager.getSessionFile();
	if (sessionFile === undefined) throw new Error("expected a session file");
	await manager.close();
	AgentRegistry.global().register({
		id,
		displayName: "task:low",
		kind: "sub",
		parentId: "Main",
		status: "parked",
		session: null,
		sessionFile,
	});
}

registerTodoUrl({ logger: hostLogger() });

describe("todo://", () => {
	test("reads a running agent's list and a finished one's from its transcript file", async () => {
		await liveAgent("Runner", "Build it");
		await finishedAgent("Done", "Ship it");
		for (const [id, title] of [
			["Runner", "Build it"],
			["done", "Ship it"],
		]) {
			const text = await read(`todo://${id}`);
			expect(text).toContain(`Objective: Goal of ${title}`);
			expect(text).toContain(`[in_progress] "${title}"`);
			expect(text).toContain(`Explanation: Detail of ${title}`);
			expect(text).toContain('[pending] "Later"');
		}
	});

	test("lists agents with their progress and current item", async () => {
		await liveAgent("Runner", "Build it");
		await liveAgent("Fresh", undefined);
		const index = await read("todo://");
		expect(index).toMatch(/- Runner \(task:low, running, child of Main\): 0\/2 done; now "Build it" \(started .*due by /);
		expect(index).toContain("- Fresh (task:low, running, child of Main): no todo");
	});

	test("names an unknown agent and refuses a sub-path", async () => {
		await liveAgent("Runner", "Build it");
		expect(read("todo://Nobody")).rejects.toThrow('No agent "Nobody" is registered');
		expect(read("todo://Runner/items")).rejects.toThrow("takes only an agent id");
	});
});
