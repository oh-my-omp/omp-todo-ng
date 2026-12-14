import { dlopen, FFIType } from "bun:ffi";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { foldBranch } from "../src/branch.ts";
import type { TodoSession } from "../src/commit.ts";
import { repositoryRoot, worktreeScope } from "../src/git.ts";
import type { ModelRef } from "../src/models.ts";
import { type CommitRecord, type TodoNgSnapshot, toSnapshot } from "../src/state.ts";
import type { ParentCwd, TodoNgDetails } from "../src/tool.ts";
import { hostSession, runPersisted } from "./host.ts";

const goal = {
	title: "Commit the work each item completes",
	summary: "git holds a commit for the item, and the item records it",
	acceptance: "The checkout is clean and the item carries the commit git accepted",
};
const created: string[] = [];

const isolatedGit = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "maintenance.auto",
	GIT_CONFIG_VALUE_0: "false",
} as const;
const gitEnv: Record<string, string | undefined> = { ...process.env, ...isolatedGit };
const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
	getenv: { args: [FFIType.cstring], returns: FFIType.cstring },
	setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
	unsetenv: { args: [FFIType.cstring], returns: FFIType.i32 },
});
const cString = (text: string): Buffer => Buffer.from(`${text}\0`);
const hostLibcEnv = Object.keys(isolatedGit).map((name) => [name, libc.symbols.getenv(cString(name))] as const);

beforeAll(() => {
	for (const [name, value] of Object.entries(isolatedGit)) libc.symbols.setenv(cString(name), cString(value), 1);
});

afterAll(async () => {
	for (const dir of created) await rm(dir, { recursive: true, force: true });
	for (const [name, value] of hostLibcEnv) {
		if (value === null) libc.symbols.unsetenv(cString(name));
		else libc.symbols.setenv(cString(name), cString(value), 1);
	}
});

async function gitOutput(cwd: string, args: readonly string[]): Promise<string> {
	const result = await Bun.$`git -C ${cwd} ${args}`.env(gitEnv).quiet().nothrow();
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
	return result.stdout.toString();
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	return (await gitOutput(cwd, args)).trim();
}

async function repository(files: Record<string, string>): Promise<string> {
	const cwd = await mkdtemp(join(tmpdir(), "todo-ng-git-"));
	created.push(cwd);
	await git(cwd, "init", "-q", "-b", "main");
	await git(cwd, "config", "user.email", "todo-ng@example.invalid");
	await git(cwd, "config", "user.name", "Todo NG Tests");
	await git(cwd, "config", "commit.gpgsign", "false");
	for (const [name, body] of Object.entries(files)) await Bun.write(join(cwd, name), body);
	await git(cwd, "add", "-A");
	await git(cwd, "commit", "-q", "-m", "initial");
	return cwd;
}

type Commit = { readonly message: string; readonly paths?: string[] };

type Harness = {
	cwd: string;
	session: TodoSession;
	call: (raw: unknown) => Promise<AgentToolResult<TodoNgDetails>>;
	plan: (...titles: string[]) => Promise<void>;
	done: (id: string, commit?: Commit) => Promise<AgentToolResult<TodoNgDetails>>;
	snapshot: () => TodoNgSnapshot;
	edit: (file: string, content: string) => Promise<void>;
};

type FixtureOptions = { readonly model?: ModelRef; readonly parentCwd?: ParentCwd; readonly journaled?: boolean };

async function sessionManagerFor(cwd: string, journaled: boolean): Promise<SessionManager> {
	if (!journaled) return SessionManager.inMemory(cwd);
	const dir = await mkdtemp(join(tmpdir(), "todo-ng-sessions-"));
	created.push(dir);
	return SessionManager.create(cwd, dir);
}

async function fixture(cwd: string, options: FixtureOptions = {}): Promise<Harness> {
	const sessionManager = await sessionManagerFor(cwd, options.journaled ?? true);
	const session = hostSession(sessionManager, options.model);
	const call = (raw: unknown) => runPersisted(session, raw, undefined, options.parentCwd);
	return {
		cwd,
		session,
		call,
		plan: async (...titles) => {
			const result = await call({ goal, add: titles.map((title) => ({ title, detail: `Work on ${title}`, minutes: 5 })) });
			if (result.isError === true) throw new Error(`plan failed: ${textOf(result)}`);
		},
		done: (id, commit) => call({ done_id: id, ...(commit === undefined ? {} : { commit }) }),
		snapshot: (): TodoNgSnapshot => toSnapshot(foldBranch(sessionManager.getBranch()).state),
		edit: async (file, content) => {
			const path = join(cwd, file);
			const before = (await Bun.file(path).exists()) ? await Bun.file(path).text() : null;
			await Bun.write(path, content);
			const artifacts = sessionManager.getArtifactsDir();
			if (artifacts !== null)
				ChangeJournal.at(artifacts).recordChange({ agent: MAIN_AGENT_ID, tool: "edit", path, before, after: content });
		},
	};
}

function itemOf(snapshot: TodoNgSnapshot, title: string) {
	const item = snapshot.phases.flatMap((phase) => phase.items).find((candidate) => candidate.title === title);
	if (item === undefined) throw new Error(`Expected task ${title}`);
	return item;
}

const textOf = (result: { content: { type: string; text?: string }[] }): string =>
	result.content.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("\n");

function commitOf(harness: Harness, title: string): CommitRecord {
	const commit = itemOf(harness.snapshot(), title).commit;
	if (commit === null) throw new Error(`Expected a commit on ${title}`);
	return commit;
}

function reply(harness: Harness, provider: string, model: string, stopReason: AssistantMessage["stopReason"] = "stop"): void {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "anthropic-messages",
		provider,
		model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
	harness.session.sessionManager.appendMessage(message);
}

const trailers = (cwd: string, revision: string): Promise<string> =>
	git(cwd, "log", "-1", "--format=%(trailers:key=Model,valueonly)", revision);

describe("the git association of a completion", () => {
	test("a message commits this agent's changes and records the commit git accepted", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		await harness.edit("b.txt", "new\n");
		const result = await harness.done("t1", { message: "Implement the change" });

		expect(result.isError).not.toBe(true);
		const head = await git(harness.cwd, "rev-parse", "HEAD");
		expect(commitOf(harness, "Implement")).toEqual({ sha: head, message: "Implement the change", scope: { kind: "all" } });
		expect(await git(harness.cwd, "log", "-1", "--format=%s")).toBe("Implement the change");
		expect(textOf(result)).toContain(head.slice(0, 7));
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("");
		expect(itemOf(harness.snapshot(), "Implement").status).toBe("completed");
	}, 60_000);

	test("a message leaves another writer's staged and unstaged changes where they are", async () => {
		const harness = await fixture(await repository({ "mine.txt": "one\n", "other.txt": "one\n", "loose.txt": "one\n" }));
		await harness.plan("Edit mine");
		await harness.edit("mine.txt", "mine\n");
		await Bun.write(join(harness.cwd, "other.txt"), "other\n");
		await git(harness.cwd, "add", "other.txt");
		await Bun.write(join(harness.cwd, "loose.txt"), "loose\n");

		const result = await harness.done("t1", { message: "Commit mine" });
		expect(result.isError).not.toBe(true);
		expect(await git(harness.cwd, "show", "--name-only", "--format=", "HEAD")).toBe("mine.txt");
		expect((await gitOutput(harness.cwd, ["status", "--porcelain"])).split("\n").filter(Boolean)).toEqual([" M loose.txt", "M  other.txt"]);
	}, 60_000);

	test("only another writer's changes neither refuse a completion without commit nor give a commit anything to commit", async () => {
		const harness = await fixture(await repository({ "mine.txt": "one\n", "other.txt": "one\n" }));
		await harness.plan("Read", "Skim");
		const head = await git(harness.cwd, "rev-parse", "HEAD");
		await Bun.write(join(harness.cwd, "other.txt"), "other\n");

		const bare = await harness.done("t1");
		expect(bare.isError).not.toBe(true);
		expect(itemOf(harness.snapshot(), "Read").status).toBe("completed");
		const message = await harness.done("t2", { message: "Nothing of mine" });
		expect(message.isError).not.toBe(true);
		expect(itemOf(harness.snapshot(), "Skim").commit).toBeNull();
		expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M other.txt");
	}, 60_000);

	test("this agent's uncommitted work refuses a completion that carries no commit", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("Implement");
		const head = await git(harness.cwd, "rev-parse", "HEAD");
		await harness.edit("a.txt", "two\n");

		const result = await harness.done("t1");
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("uncommitted work");
		expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
		expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M a.txt");
	}, 60_000);

	test("a call rejected for another field leaves no commit and the work uncommitted", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("Implement");
		const head = await git(harness.cwd, "rev-parse", "HEAD");
		await harness.edit("a.txt", "two\n");

		const result = await harness.call({ done_id: "t1", commit: { message: "Implement the change" }, start_id: "ghost" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("ghost");
		expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
		expect(itemOf(harness.snapshot(), "Implement").commit).toBeNull();
		expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M a.txt");
	}, 60_000);

	test("commit without done_id and commit on an already completed task are refused without committing", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("Read", "Implement");
		await harness.done("t1");
		const head = await git(harness.cwd, "rev-parse", "HEAD");
		await harness.edit("a.txt", "two\n");

		const orphan = await harness.call({ commit: { message: "Orphan" } });
		expect(orphan.isError).toBe(true);
		expect(textOf(orphan)).toContain("done_id");
		const again = await harness.done("t1", { message: "Late commit" });
		expect(again.isError).toBe(true);
		expect(textOf(again)).toContain("already completed");
		expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M a.txt");
	}, 60_000);

	test("done_id names one task; an array is refused", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("First", "Second");
		const result = await harness.call({ done_id: ["t1", "t2"] });
		expect(result.isError).toBe(true);
		expect(itemOf(harness.snapshot(), "First").status).not.toBe("completed");
	}, 60_000);

	test("scoped paths commit every change in those paths and leave the rest uncommitted", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n", "b.txt": "one\n", "c.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		await harness.edit("b.txt", "two\n");
		await Bun.write(join(harness.cwd, "c.txt"), "other's\n");
		await git(harness.cwd, "add", "c.txt");

		const result = await harness.done("t1", { message: "Change a and c", paths: ["a.txt", "c.txt"] });
		expect(result.isError).not.toBe(true);
		const committed = await git(harness.cwd, "show", "--name-only", "--format=%s", "HEAD");
		expect(committed).toBe("Change a and c\n\na.txt\nc.txt");
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M b.txt");
		expect(commitOf(harness, "Implement")).toEqual({
			sha: await git(harness.cwd, "rev-parse", "HEAD"),
			message: "Change a and c",
			scope: { kind: "paths", files: ["a.txt", "c.txt"] },
		});
	}, 60_000);

	test("scoped paths leave a staged change outside them staged", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n", "staged.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		await Bun.write(join(harness.cwd, "staged.txt"), "theirs\n");
		await git(harness.cwd, "add", "staged.txt");

		const result = await harness.done("t1", { message: "Change only a", paths: ["a.txt"] });
		expect(result.isError).not.toBe(true);
		expect(await git(harness.cwd, "show", "--name-only", "--format=", "HEAD")).toBe("a.txt");
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M  staged.txt");
	}, 60_000);

	test("scoped paths name a directory or a glob as well as files", async () => {
		const harness = await fixture(await repository({ "src/a.txt": "one\n", "docs/b.md": "one\n", "c.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("src/a.txt", "two\n");
		await harness.edit("docs/b.md", "two\n");
		await harness.edit("c.txt", "two\n");

		const result = await harness.done("t1", { message: "Change src and docs", paths: ["src", "docs/*.md"] });
		expect(result.isError).not.toBe(true);
		expect(await git(harness.cwd, "show", "--name-only", "--format=", "HEAD")).toBe("docs/b.md\nsrc/a.txt");
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M c.txt");
	}, 60_000);

	describe("scoped paths over a file that also holds lines this agent did not write", () => {
		const lines = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";

		test("lines changed before this agent's first edit refuse the paths form, and the commit without paths takes only this agent's lines", async () => {
			const harness = await fixture(await repository({ "a.txt": lines }));
			await harness.plan("Implement");
			const head = await git(harness.cwd, "rev-parse", "HEAD");
			await Bun.write(join(harness.cwd, "a.txt"), lines.replace("eight\n", "eight theirs\n"));
			await harness.edit("a.txt", lines.replace("one\n", "one mine\n").replace("eight\n", "eight theirs\n"));

			const refused = await harness.done("t1", { message: "Change a", paths: ["a.txt"] });
			expect(refused.isError).toBe(true);
			expect(textOf(refused)).toContain("commit.paths names a.txt, which also holds changes this agent did not make");
			expect(textOf(refused)).toContain("omit commit.paths to commit only this agent's changes");
			expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
			expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);

			const committed = await harness.done("t1", { message: "Change only my line" });
			expect(committed.isError).not.toBe(true);
			expect(await git(harness.cwd, "show", "HEAD:a.txt")).toBe(lines.replace("one\n", "one mine\n").trimEnd());
			expect(await git(harness.cwd, "status", "--porcelain")).toBe("M a.txt");
			expect(commitOf(harness, "Implement").scope).toEqual({ kind: "all" });
		}, 60_000);

		test("another agent's recorded lines refuse the paths form and name that agent", async () => {
			const harness = await fixture(await repository({ "a.txt": lines }));
			await harness.plan("Implement");
			const head = await git(harness.cwd, "rev-parse", "HEAD");
			const mine = lines.replace("one\n", "one mine\n");
			await harness.edit("a.txt", mine);
			const theirs = mine.replace("eight\n", "eight theirs\n");
			const artifacts = harness.session.sessionManager.getArtifactsDir();
			if (artifacts === null) throw new Error("Expected a journaled session");
			ChangeJournal.at(artifacts).recordChange({
				agent: "2-Other",
				parent: "9-Elsewhere",
				tool: "edit",
				path: join(harness.cwd, "a.txt"),
				before: mine,
				after: theirs,
			});
			await Bun.write(join(harness.cwd, "a.txt"), theirs);

			const refused = await harness.done("t1", { message: "Change a", paths: ["a.txt"] });
			expect(refused.isError).toBe(true);
			expect(textOf(refused)).toContain("commit.paths names a.txt");
			expect(textOf(refused)).toContain("2-Other");
			expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
			expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);
			expect(await git(harness.cwd, "status", "--porcelain")).toBe("M a.txt");
		}, 60_000);
	});

	describe("scoped paths resolve as git pathspecs from the session directory", () => {
		const files = {
			"src/a.ts": "one\n",
			"src/deep/b.ts": "one\n",
			"c.ts": "one\n",
			"docs/d.md": "one\n",
		};

		async function scoped(spec: string, options: { readonly cwd?: string } = {}) {
			const root = await repository(files);
			const harness = await fixture(options.cwd === undefined ? root : join(root, options.cwd));
			await harness.plan("Implement");
			for (const file of Object.keys(files)) await harness.edit(relative(harness.cwd, join(root, file)), "two\n");
			await harness.edit(relative(harness.cwd, join(root, "src/new.ts")), "new\n");
			const result = await harness.done("t1", { message: "Commit the scope", paths: [spec] });
			expect(result.isError).not.toBe(true);
			const committed = (await git(root, "show", "--name-only", "--format=", "HEAD")).split("\n").sort();
			const status = await gitOutput(root, ["status", "--porcelain"]);
			const remaining = status.split("\n").filter((line) => line !== "");
			return { root, committed, remaining, harness };
		}

		test("`.` at the repository root commits every change, including untracked files", async () => {
			const { committed, remaining } = await scoped(".");
			expect(committed).toEqual(["c.ts", "docs/d.md", "src/a.ts", "src/deep/b.ts", "src/new.ts"]);
			expect(remaining).toEqual([]);
		}, 60_000);

		test("`./` is the same as `.`", async () => {
			const { committed } = await scoped("./");
			expect(committed).toEqual(["c.ts", "docs/d.md", "src/a.ts", "src/deep/b.ts", "src/new.ts"]);
		}, 60_000);

		test("`.` in a subdirectory commits that directory's changes and leaves the rest", async () => {
			const { committed, remaining } = await scoped(".", { cwd: "src" });
			expect(committed).toEqual(["src/a.ts", "src/deep/b.ts", "src/new.ts"]);
			expect(remaining).toEqual([" M c.ts", " M docs/d.md"]);
		}, 60_000);

		test("a relative path and a `../` path resolve against a subdirectory session", async () => {
			const inside = await scoped("deep", { cwd: "src" });
			expect(inside.committed).toEqual(["src/deep/b.ts"]);
			const outside = await scoped("../docs", { cwd: "src" });
			expect(outside.committed).toEqual(["docs/d.md"]);
		}, 60_000);

		test("an absolute path is the path itself", async () => {
			const root = await repository(files);
			const harness = await fixture(join(root, "src"));
			await harness.plan("Implement");
			await harness.edit("a.ts", "two\n");
			await harness.edit("../c.ts", "two\n");
			const result = await harness.done("t1", { message: "Commit c", paths: [join(await realpath(root), "c.ts")] });
			expect(result.isError).not.toBe(true);
			expect(await git(root, "show", "--name-only", "--format=", "HEAD")).toBe("c.ts");
			expect(await git(root, "status", "--porcelain")).toBe("M src/a.ts");
		}, 60_000);

		test("`*.ts` matches across directory levels", async () => {
			const { committed, remaining } = await scoped("*.ts");
			expect(committed).toEqual(["c.ts", "src/a.ts", "src/deep/b.ts", "src/new.ts"]);
			expect(remaining).toEqual([" M docs/d.md"]);
		}, 60_000);

		test("`src/*.ts` matches the files below src at any depth", async () => {
			const { committed, remaining } = await scoped("src/*.ts");
			expect(committed).toEqual(["src/a.ts", "src/deep/b.ts", "src/new.ts"]);
			expect(remaining).toEqual([" M c.ts", " M docs/d.md"]);
		}, 60_000);
	});

	test("paths that match nothing are refused and change nothing", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		const head = await git(harness.cwd, "rev-parse", "HEAD");

		const result = await harness.done("t1", { message: "Change a missing file", paths: ["missing.txt"] });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("missing.txt");
		expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
		expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M a.txt");
	}, 60_000);

	test("a clean checkout and a directory outside git leave the commit inert", async () => {
		const clean = await fixture(await repository({ "a.txt": "one\n" }));
		await clean.plan("Verify");
		const cleanHead = await git(clean.cwd, "rev-parse", "HEAD");
		const inert = await clean.done("t1", { message: "Nothing to commit here" });
		expect(inert.isError).not.toBe(true);
		expect(itemOf(clean.snapshot(), "Verify").commit).toBeNull();
		expect(await git(clean.cwd, "rev-parse", "HEAD")).toBe(cleanHead);

		const outside = await mkdtemp(join(tmpdir(), "todo-ng-plain-"));
		created.push(outside);
		const plain = await fixture(outside);
		await plain.plan("Verify");
		const none = await plain.done("t1", { message: "No repository to commit in" });
		expect(none.isError).not.toBe(true);
		expect(itemOf(plain.snapshot(), "Verify").commit).toBeNull();
	}, 60_000);

	test("a committed completion survives the branch and the host projection", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		const result = await harness.done("t1", { message: "Implement the change" });

		const details = result.details as TodoNgDetails;
		expect(details.more).toEqual(harness.snapshot());
		expect(itemOf(harness.snapshot(), "Implement").commit?.sha).toMatch(/^[0-9a-f]{40}$/);
	}, 60_000);
});

describe("a session without a change record", () => {
	test("a message without paths fails, points at commit.paths and leaves the checkout alone", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }), { journaled: false });
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		await Bun.write(join(harness.cwd, "b.txt"), "new\n");
		await git(harness.cwd, "add", "b.txt");
		const head = await git(harness.cwd, "rev-parse", "HEAD");

		const result = await harness.done("t1", { message: "Implement the change" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("commit.paths");
		expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
		expect(await git(harness.cwd, "rev-parse", "HEAD")).toBe(head);
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M a.txt\nA  b.txt");
	}, 60_000);

	test("a completion without commit in a dirty checkout is refused with the paths form alone", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }), { journaled: false });
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");

		const result = await harness.done("t1");
		expect(result.isError).toBe(true);
		expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
	}, 60_000);

	test("a completion without commit in a clean checkout completes", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }), { journaled: false });
		await harness.plan("Read");
		const result = await harness.done("t1");
		expect(result.isError).not.toBe(true);
		expect(itemOf(harness.snapshot(), "Read").status).toBe("completed");
	}, 60_000);

	test("the paths form still commits", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n", "b.txt": "one\n" }), { journaled: false });
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		await harness.edit("b.txt", "two\n");

		const result = await harness.done("t1", { message: "Change only a", paths: ["a.txt"] });
		expect(result.isError).not.toBe(true);
		expect(await git(harness.cwd, "show", "--name-only", "--format=", "HEAD")).toBe("a.txt");
		expect(await git(harness.cwd, "status", "--porcelain")).toBe("M b.txt");
	}, 60_000);
});

async function colocateJujutsu(cwd: string): Promise<void> {
	await Bun.write(join(cwd, ".jj", ".gitignore"), "/*\n");
	await Bun.write(join(cwd, ".jj", "repo", "store", "type"), "git");
	await Bun.write(join(cwd, ".jj", "repo", "store", "git_target"), "../../../.git");
	await Bun.write(join(cwd, ".jj", "working_copy", "checkout"), "");
}

describe("a Git checkout colocated with Jujutsu", () => {
	const note =
		"is a Git checkout colocated with Jujutsu, where git commits would duplicate Jujutsu's working-copy change: this completion committed nothing; commit with `jj commit` or `jj split`.";

	test("a completion without commit over this agent's uncommitted work completes with the Jujutsu note", async () => {
		const cwd = await repository({ "a.txt": "one\n" });
		await colocateJujutsu(cwd);
		const harness = await fixture(cwd);
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");

		const result = await harness.done("t1");
		expect(result.isError).not.toBe(true);
		expect(textOf(result)).toContain(note);
		expect(textOf(result)).not.toContain("Cannot read the working tree");
		expect(itemOf(harness.snapshot(), "Implement").status).toBe("completed");
		expect(await git(cwd, "status", "--porcelain")).toBe("M a.txt");
	}, 60_000);

	for (const commit of [{ message: "Change a" }, { message: "Change a", paths: ["a.txt"] }]) {
		test(`a completion with commit ${JSON.stringify(commit)} commits nothing and records no commit`, async () => {
			const cwd = await repository({ "a.txt": "one\n" });
			await colocateJujutsu(cwd);
			const harness = await fixture(cwd);
			await harness.plan("Implement");
			const head = await git(cwd, "rev-parse", "HEAD");
			await harness.edit("a.txt", "two\n");

			const result = await harness.done("t1", commit);
			expect(result.isError).not.toBe(true);
			expect(textOf(result)).toContain(note);
			const item = itemOf(harness.snapshot(), "Implement");
			expect(item.status).toBe("completed");
			expect(item.commit).toBeNull();
			expect(await git(cwd, "rev-parse", "HEAD")).toBe(head);
			expect(await git(cwd, "status", "--porcelain")).toBe("M a.txt");
		}, 60_000);
	}
});

describe("a HEAD that moves while the commit is built", () => {
	async function moveHeadOnce(cwd: string, file: string): Promise<void> {
		const marker = join(cwd, ".git", "head-moved");
		const hook = [
			"#!/bin/sh",
			`[ -e '${marker}' ] && exit 0`,
			`: > '${marker}'`,
			`env -u GIT_INDEX_FILE -u GIT_DIR -u GIT_WORK_TREE git -C '${cwd}' commit -q --only -m 'other writer' -- '${file}' || exit 1`,
			"",
		].join("\n");
		const path = join(cwd, ".git", "hooks", "pre-commit");
		await Bun.write(path, hook);
		await Bun.$`chmod +x ${path}`.quiet();
	}

	test("a selection that still applies lands on the new HEAD and keeps the other commit", async () => {
		const harness = await fixture(await repository({ "mine.txt": "one\n", "theirs.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("mine.txt", "mine\n");
		await Bun.write(join(harness.cwd, "theirs.txt"), "theirs\n");
		await moveHeadOnce(harness.cwd, "theirs.txt");

		const result = await harness.done("t1", { message: "Change mine" });
		expect(result.isError).not.toBe(true);
		expect(await git(harness.cwd, "log", "--format=%s")).toBe("Change mine\nother writer\ninitial");
		expect(await git(harness.cwd, "show", "--name-only", "--format=", "HEAD")).toBe("mine.txt");
		expect(itemOf(harness.snapshot(), "Implement").status).toBe("completed");
	}, 60_000);

	test("a selection that no longer applies fails naming the move and the paths, and the item stays open", async () => {
		const harness = await fixture(await repository({ "mine.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("mine.txt", "mine\n");
		await moveHeadOnce(harness.cwd, "mine.txt");

		const result = await harness.done("t1", { message: "Change mine" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/HEAD moved from [0-9a-f]+ to [0-9a-f]+, which changed mine\.txt/);
		expect(itemOf(harness.snapshot(), "Implement").status).not.toBe("completed");
	}, 60_000);
});

describe("a subagent's completion in its parent's worktree", () => {
	const forms: (Commit | undefined)[] = [undefined, { message: "Record the finding" }, { message: "Record the finding", paths: ["a.txt"] }];

	test("every completion form completes without committing or refusing, leaving others' changes alone", async () => {
		const cwd = await repository({ "a.txt": "one\n" });
		await Bun.write(join(cwd, "sub", "keep.txt"), "x\n");
		await git(cwd, "add", "-A");
		await git(cwd, "commit", "-q", "-m", "sub");
		const head = await git(cwd, "rev-parse", "HEAD");
		await Bun.write(join(cwd, "foreign.txt"), "someone else's\n");
		await Bun.write(join(cwd, "a.txt"), "two\n");
		const harness = await fixture(cwd, { parentCwd: () => join(cwd, "sub") });
		await harness.plan("Investigate 1", "Investigate 2", "Investigate 3");
		for (const [index, form] of forms.entries()) {
			const result = await harness.done(`t${index + 1}`, form);
			expect(result.isError).not.toBe(true);
			expect(itemOf(harness.snapshot(), `Investigate ${index + 1}`).status).toBe("completed");
			expect(itemOf(harness.snapshot(), `Investigate ${index + 1}`).commit).toBeNull();
		}
		expect(await git(cwd, "rev-parse", "HEAD")).toBe(head);
		expect(await git(cwd, "status", "--porcelain")).toBe("M a.txt\n?? foreign.txt");
	}, 60_000);

	test("an unresolved parent keeps the refusal and the commit", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }), { parentCwd: () => undefined });
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");

		const refused = await harness.done("t1");
		expect(refused.isError).toBe(true);
		const committed = await harness.done("t1", { message: "Implement the change" });
		expect(committed.isError).not.toBe(true);
		expect(commitOf(harness, "Implement").sha).toBe(await git(harness.cwd, "rev-parse", "HEAD"));
	}, 60_000);

	test("a parent in another linked worktree of the same repository keeps the refusal and the commit", async () => {
		const parent = await repository({ "a.txt": "one\n" });
		const isolated = await mkdtemp(join(tmpdir(), "todo-ng-linked-"));
		created.push(isolated);
		await rm(isolated, { recursive: true, force: true });
		await git(parent, "worktree", "add", "-q", "-b", "child", isolated);
		await Bun.write(join(parent, "foreign.txt"), "parent's\n");
		const harness = await fixture(isolated, { parentCwd: () => parent });
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");

		const refused = await harness.done("t1");
		expect(refused.isError).toBe(true);
		const committed = await harness.done("t1", { message: "Implement the change" });
		expect(committed.isError).not.toBe(true);
		expect(await git(isolated, "log", "-1", "--format=%s")).toBe("Implement the change");
		expect(await git(parent, "log", "-1", "--format=%s", "main")).toBe("initial");
		expect(await git(parent, "status", "--porcelain")).toBe("?? foreign.txt");
	}, 60_000);
});

describe("the repository of a session directory", () => {
	test("a subdirectory shares its checkout's root while a linked worktree and a plain directory do not", async () => {
		const main = await realpath(await repository({ "sub/keep.txt": "x\n" }));
		const linked = await realpath(await mkdtemp(join(tmpdir(), "todo-ng-linked-")));
		created.push(linked);
		await rm(linked, { recursive: true, force: true });
		await git(main, "worktree", "add", "-q", "-b", "child", linked);
		const plain = await realpath(await mkdtemp(join(tmpdir(), "todo-ng-plain-")));
		created.push(plain);
		for (let round = 0; round < 2; round++) {
			expect([repositoryRoot(main), repositoryRoot(join(main, "sub")), repositoryRoot(linked), repositoryRoot(plain)]).toEqual([
				main,
				main,
				linked,
				null,
			]);
			expect(worktreeScope(join(main, "sub"), undefined)).toEqual({ kind: "main" });
			expect(worktreeScope(join(main, "sub"), main)).toEqual({ kind: "shared", root: main });
			expect(worktreeScope(linked, main)).toEqual({ kind: "isolated" });
			expect(worktreeScope(plain, plain)).toEqual({ kind: "isolated" });
		}
	}, 60_000);

	test("a repository created or removed after a lookup is seen at the next one", async () => {
		const dir = await realpath(await mkdtemp(join(tmpdir(), "todo-ng-became-")));
		created.push(dir);
		expect(repositoryRoot(dir)).toBeNull();
		await git(dir, "init", "-q");
		expect(repositoryRoot(dir)).toBe(dir);
		expect(repositoryRoot(dir)).toBe(dir);
		await rm(join(dir, ".git"), { recursive: true, force: true });
		expect(repositoryRoot(dir)).toBeNull();
	});
});

describe("the Model trailers of a completion's commit", () => {
	test("name each model of the session since its previous todo commit once, in order of first use", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }), { model: { provider: "anthropic", id: "claude-opus-5-5" } });
		await harness.plan("First", "Second");
		reply(harness, "openai-codex", "gpt-6-luna");
		reply(harness, "anthropic", "claude-opus-5-5");
		reply(harness, "openai-codex", "gpt-6-luna");
		reply(harness, "zai", "glm-5.2", "error");
		await harness.edit("a.txt", "two\n");
		await harness.done("t1", { message: "Commit the first item" });

		expect(await git(harness.cwd, "log", "-1", "--format=%B")).toBe(
			"Commit the first item\n\nModel: openai-codex/gpt-6-luna\nModel: anthropic/claude-opus-5-5",
		);
		expect(commitOf(harness, "First").message).toBe("Commit the first item");

		reply(harness, "bansos", "muse-spark-1.3-contributor");
		await harness.edit("a.txt", "three\n");
		await harness.done("t2", { message: "Commit the second item" });
		expect(await trailers(harness.cwd, "HEAD")).toBe("bansos/muse-spark-1.3-contributor\nanthropic/claude-opus-5-5");
		expect(await git(harness.cwd, "log", "-1", "--format=%s")).toBe("Commit the second item");
	}, 60_000);

	test("a session with no model on record commits the message alone", async () => {
		const harness = await fixture(await repository({ "a.txt": "one\n" }));
		await harness.plan("Implement");
		await harness.edit("a.txt", "two\n");
		await harness.done("t1", { message: "Implement the change" });
		expect(await git(harness.cwd, "log", "-1", "--format=%B")).toBe("Implement the change");
	}, 60_000);
});
