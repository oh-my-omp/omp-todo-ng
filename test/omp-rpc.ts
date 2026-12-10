import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const OMP = path.join(ROOT, "node_modules", ".bin", "omp");
const EXIT_GRACE_MS = 10_000;

export const PROVIDER = "scripted";

export type RpcFrame = Readonly<Record<string, unknown>>;

export type AgentFile = { readonly name: string; readonly markdown: string };

export type OmpRunSpec = {
	readonly baseUrl: string;
	readonly models: readonly string[];
	readonly mainModel: string;
	readonly config: Readonly<Record<string, unknown>>;
	readonly extensions: readonly string[];
	readonly agents: readonly AgentFile[];
	readonly prompt: string;
	readonly settled: (frames: readonly RpcFrame[]) => boolean;
	readonly timeoutMs: number;
};

export type OmpRun = {
	readonly frames: readonly RpcFrame[];
	readonly settled: boolean;
	readonly exitCode: number | null;
	readonly stderr: string;
};

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelsConfig(baseUrl: string, models: readonly string[]): Record<string, unknown> {
	return {
		providers: {
			[PROVIDER]: {
				baseUrl,
				api: "openai-completions",
				auth: "none",
				authHeader: false,
				models: models.map((id) => ({
					id,
					name: id,
					reasoning: false,
					input: ["text"],
					contextWindow: 200_000,
					maxTokens: 8_192,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
				})),
			},
		},
	};
}

export async function runOmp(spec: OmpRunSpec): Promise<OmpRun> {
	const root = mkdtempSync("/tmp/todo-ng-trace-");
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	const cwd = path.join(root, "work");
	const sessions = path.join(root, "sessions");
	const agents = path.join(agentDir, "agents");
	for (const dir of [agentDir, agents, cwd, sessions]) mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(agentDir, "models.yml"), `${JSON.stringify(modelsConfig(spec.baseUrl, spec.models), null, 2)}\n`);
	writeFileSync(path.join(agentDir, "config.yml"), `${JSON.stringify(spec.config, null, 2)}\n`);
	for (const agent of spec.agents) writeFileSync(path.join(agents, `${agent.name}.md`), agent.markdown);
	const child = Bun.spawn(
		[
			process.execPath,
			OMP,
			"--mode",
			"rpc",
			"--no-extensions",
			...spec.extensions.flatMap((extension) => ["-e", extension]),
			"--no-title",
			"--session-dir",
			sessions,
			"--model",
			`${PROVIDER}/${spec.mainModel}`,
		],
		{
			cwd,
			env: { PATH: process.env.PATH ?? "", HOME: home, PI_CODING_AGENT_DIR: agentDir, OMOMP_LANG: "en" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text();
	const frames: RpcFrame[] = [];
	const watchers = new Set<() => void>();
	const until = (test: (seen: readonly RpcFrame[]) => boolean, timeoutMs: number): Promise<boolean> => {
		if (test(frames)) return Promise.resolve(true);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => {
			watchers.delete(check);
			resolve(false);
		}, timeoutMs);
		const check = (): void => {
			if (!test(frames)) return;
			clearTimeout(timer);
			watchers.delete(check);
			resolve(true);
		};
		watchers.add(check);
		return promise;
	};
	const reader = (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const part of child.stdout) {
			buffer += decoder.decode(part, { stream: true });
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line === "") continue;
				const parsed: unknown = JSON.parse(line);
				if (isFrame(parsed)) frames.push(parsed);
			}
			for (const watcher of [...watchers]) watcher();
		}
	})();
	try {
		const ready = await until((seen) => seen.some((frame) => frame.type === "ready"), spec.timeoutMs);
		if (ready) {
			child.stdin.write(`${JSON.stringify({ id: "trace-prompt", type: "prompt", message: spec.prompt })}\n`);
			child.stdin.flush();
		}
		const settled = ready && (await until(spec.settled, spec.timeoutMs));
		child.stdin.end();
		const grace = Promise.withResolvers<null>();
		const timer = setTimeout(() => grace.resolve(null), EXIT_GRACE_MS);
		const exited = await Promise.race([child.exited, grace.promise]);
		clearTimeout(timer);
		if (exited === null) child.kill("SIGKILL");
		await reader;
		return { frames, settled, exitCode: exited, stderr: await stderr };
	} finally {
		child.kill("SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
}
