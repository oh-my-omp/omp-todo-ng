import { describe, expect, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { branchFacts, spansOf } from "../src/branch.ts";
import { liveState } from "../src/commit.ts";
import { hostSession, runPersisted } from "./host.ts";

const plan = {
	goal: { title: "G", summary: "m", acceptance: "d" },
	add: [
		{ phase: "P", title: "First", detail: "d", minutes: 5 },
		{ phase: "P", title: "Second", detail: "d", minutes: 5 },
	],
};

function fixture() {
	const manager = SessionManager.inMemory("/tmp/spans");
	const session = hostSession(manager);
	const say = (content: string): string => manager.appendMessage({ role: "user", content, synthetic: true, timestamp: Date.now() });
	const spans = (id: string) => {
		const state = liveState(session);
		const item = state.kind === "list" ? state.phases.flatMap((phase) => phase.items).find((each) => each.id === id) : undefined;
		if (item === undefined) throw new Error(`no item ${id}`);
		return spansOf(branchFacts(manager), item);
	};
	return { manager, session, say, spans };
}

describe("the transcript spans of an item", () => {
	test("open at the message that starts it, close at the one that pauses it, and reopen when it resumes", async () => {
		const { session, say, spans } = fixture();
		const a = say("a");
		await runPersisted(session, plan);
		expect(spans("t1")).toEqual([{ start: a, end: null }]);
		expect(spans("t2")).toEqual([]);
		const b = say("b");
		await runPersisted(session, { start_id: "t2" });
		say("work on the second item");
		const c = say("c");
		await runPersisted(session, { start_id: "t1" });
		expect(spans("t1")).toEqual([
			{ start: a, end: b },
			{ start: c, end: null },
		]);
		expect(spans("t2")).toEqual([{ start: b, end: c }]);
		const d = say("d");
		await runPersisted(session, { done_id: "t1" });
		expect(spans("t1").at(-1)).toEqual({ start: c, end: d });
		expect(spans("t2").at(-1)).toEqual({ start: d, end: null });
	});

	test("do not carry over to a new round that reuses the id", async () => {
		const { session, say, spans } = fixture();
		say("a");
		await runPersisted(session, plan);
		await runPersisted(session, { drop_ids: ["t1", "t2"] });
		const b = say("b");
		await runPersisted(session, { ...plan, add: [{ phase: "P", title: "Third", detail: "d", minutes: 5 }] });
		expect(spans("t1")).toEqual([{ start: b, end: null }]);
	});

	test("follow the branch when the session rewinds", async () => {
		const { manager, session, say } = fixture();
		const a = say("a");
		await runPersisted(session, plan);
		const kept = manager.getLeafId();
		if (kept === null) throw new Error("expected a leaf");
		say("abandoned");
		await runPersisted(session, { start_id: "t2" });
		manager.branch(kept);
		expect(branchFacts(manager).tracks.get("t1")?.spans).toEqual([{ start: a, end: null }]);
	});
});
