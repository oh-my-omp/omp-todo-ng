import type { ExtensionAPI, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter, type ProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { type AgentRef, AgentRegistry, agentTranscriptStorage } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { registerInternalScheme } from "../omomp-shared/internal-url.ts";
import { type BranchFacts, branchFacts, foldBranch } from "./branch.ts";
import { liveState } from "./commit.ts";
import { errorText } from "./errors.ts";
import { formatFullView, itemTimeSummary } from "./format.ts";
import { isOpen } from "./state.ts";

type TodoView = Pick<BranchFacts, "state" | "waits">;

export function leafBranch(entries: readonly SessionEntry[]): SessionEntry[] {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: SessionEntry[] = [];
	let entry = entries.at(-1);
	while (entry !== undefined) {
		branch.push(entry);
		byId.delete(entry.id);
		entry = entry.parentId === null ? undefined : byId.get(entry.parentId);
	}
	return branch.reverse();
}

async function todoOf(ref: AgentRef): Promise<TodoView | undefined> {
	const { session } = ref;
	if (session !== null && isLocalAgentSession(session)) {
		return { state: liveState(session), waits: branchFacts(session.sessionManager).waits };
	}
	if (ref.sessionFile === null) return undefined;
	const entries = await loadEntriesFromFile(ref.sessionFile, agentTranscriptStorage(ref));
	return foldBranch(leafBranch(entries.filter((entry): entry is SessionEntry => entry.type !== "session")));
}

const describeRef = (ref: AgentRef): string =>
	`${ref.id} (${ref.displayName}, ${ref.status}${ref.parentId === undefined ? "" : `, child of ${ref.parentId}`})`;

function progressOf(view: TodoView | undefined, now: number): string {
	if (view === undefined) return "no transcript yet";
	if (view.state.kind === "empty") return "no todo";
	const items = view.state.phases.flatMap((phase) => phase.items);
	const active = items
		.filter((item) => item.progress.status === "in_progress")
		.map((item) => `${JSON.stringify(item.title)} (${itemTimeSummary(item, now, view.waits)})`);
	const closed = items.filter((item) => !isOpen(item.progress.status)).length;
	return `${closed}/${items.length} done${active.length === 0 ? "" : `; now ${active.join(", ")}`}`;
}

async function indexLine(ref: AgentRef, now: number): Promise<string> {
	if (ref.status === "parked" || ref.status === "aborted") return `- ${describeRef(ref)}`;
	try {
		return `- ${describeRef(ref)}: ${progressOf(await todoOf(ref), now)}`;
	} catch (error) {
		return `- ${describeRef(ref)}: unreadable: ${errorText(error)}`;
	}
}

const listed = (): AgentRef[] =>
	AgentRegistry.global()
		.list()
		.filter((ref) => ref.kind !== "advisor");

function refOf(id: string): AgentRef {
	const refs = listed();
	const lower = id.toLowerCase();
	const ref = refs.find((candidate) => candidate.id === id) ?? refs.find((candidate) => candidate.id.toLowerCase() === lower);
	if (ref !== undefined) return ref;
	throw new Error(`No agent "${id}" is registered; read todo:// for the agents that are.`);
}

const handler: ProtocolHandler = {
	scheme: "todo",
	spec: { backing: "virtual", selectors: "lines", immutable: true },
	promptDoc: () =>
		"todo://<id>: an agent's todo list, running or finished: goal, items, explanations, deadlines and overdue marks, read without interrupting it. Bare todo:// lists agents with their progress.",
	complete: async () => listed().map((ref) => ({ value: ref.id, description: ref.displayName })),
	async resolve(url, context) {
		const id = url.rawHost || url.hostname;
		const path = url.rawPathname ?? url.pathname;
		if (path !== "" && path !== "/") throw new Error(`todo:// takes only an agent id, as in todo://${id}; got ${url.href}`);
		if (context?.sessionFile !== undefined)
			await ensurePersistedRoster(AgentRegistry.global(), context.sessionFile, context.sessionStorage);
		const now = Date.now();
		if (id === "") {
			const lines = await Promise.all(listed().map((ref) => indexLine(ref, now)));
			return {
				url: url.href,
				contentType: "text/plain",
				content: ["Agents and their todo; read todo://<id> for one list.", ...lines].join("\n"),
			};
		}
		const ref = refOf(id);
		const view = await todoOf(ref);
		const content =
			view === undefined
				? `Agent ${describeRef(ref)} has no transcript yet.`
				: formatFullView(view.state, now, view.waits, { preamble: `Todo of agent ${describeRef(ref)}, read-only.` });
		return { url: url.href, contentType: "text/plain", content };
	},
};

export function registerTodoUrl(pi: Pick<ExtensionAPI, "logger">): void {
	const outcome = registerInternalScheme(InternalUrlRouter.instance(), "omp-todo-ng", handler);
	if (outcome.kind !== "registered") pi.logger.warn("todo-ng could not register todo://", { reason: outcome.reason });
}
