import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { type Static, Type } from "@oh-my-pi/omptype/typebox";
import { z } from "@oh-my-pi/omptype/zod";
import { resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { liveState } from "../src/commit.ts";
import { describeTodoHud } from "../src/native.ts";
import { type TodoNgSnapshot, toSnapshot } from "../src/state.ts";
import { readBundle } from "../src/tern-plugin-install.ts";
import { panelView } from "../src/ui.ts";
import { fillBranch, fixture } from "./ui-fixture.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const TERN_DIR = path.join(ROOT, "tern");
const MANIFEST_FILE = path.join(TERN_DIR, "plugin.toml");
const STYLESHEET = path.join(TERN_DIR, "todo-ng.css");
const HOST_SOURCE = path.join(ROOT, "node_modules", "@oh-my-pi", "pi-coding-agent", "src");
const RELEASE_WORKFLOW = path.join(ROOT, ".github", "workflows", "omomp-release.yml");
const PLUGIN_ID = "^[a-z][a-z0-9-]{0,31}$";
const MANIFEST_CAP_BYTES = 64 * 1024;
const STYLES_CAP_BYTES = 256 * 1024;
const OWN_ROLE_PREFIX = "todo-ng.";

const MANIFEST = Type.Object(
	{
		schema: Type.Literal(1),
		id: Type.String({ pattern: PLUGIN_ID }),
		name: Type.String(),
		version: Type.String(),
		description: Type.Optional(Type.String()),
		icon: Type.Optional(Type.String()),
		host: Type.Optional(Type.String()),
		window: Type.Optional(Type.String()),
		styles: Type.Optional(Type.Array(Type.String())),
		locales: Type.Optional(Type.String()),
		default_locale: Type.Optional(Type.String()),
		l10n: Type.Optional(
			Type.Record(
				Type.String(),
				Type.Object({
					name: Type.Optional(Type.String()),
					description: Type.Optional(Type.String()),
					blocks: Type.Optional(Type.Record(Type.String(), Type.Object({ title: Type.Optional(Type.String()) }))),
				}),
			),
		),
		blocks: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ pattern: PLUGIN_ID }),
						title: Type.String(),
						icon: Type.Optional(Type.String()),
						files: Type.Optional(Type.Array(Type.String())),
						palette: Type.Optional(Type.Boolean()),
						fullscreen: Type.Optional(Type.Boolean()),
					},
					{ additionalProperties: false },
				),
			),
		),
		lenses: Type.Optional(
			Type.Array(
				Type.Object(
					{ id: Type.String({ pattern: PLUGIN_ID }), match: Type.Array(Type.String(), { minItems: 1 }) },
					{ additionalProperties: false },
				),
			),
		),
	},
	{ additionalProperties: false },
);

type Manifest = Static<typeof MANIFEST>;

const packageSchema = z.object({ version: z.string() });

const releaseSchema = z.object({
	jobs: z.object({ release: z.object({ steps: z.array(z.object({ run: z.string().optional() })) }) }),
});

const SNAPSHOT: TodoNgSnapshot = {
	goal: { objective: "Ship the bundle", measure: "Tern loads it", doneWhen: "Styles apply" },
	phases: [
		{
			name: "Work",
			items: [
				{ id: "t1", title: "Write CSS", explanation: null, status: "in_progress", estimate: { kind: "missing" }, commit: null },
				{ id: "t2", title: "Check roles", explanation: null, status: "pending", estimate: { kind: "missing" }, commit: null },
			],
		},
	],
};

function insidePackage(entry: string): boolean {
	if (entry === "" || path.isAbsolute(entry) || /^[A-Za-z]:|^[\\/]/.test(entry)) return false;
	return entry.split(/[\\/]/).every((part) => part !== "..");
}

function fileSize(file: string): number | undefined {
	const stat = statSync(file, { throwIfNoEntry: false });
	return stat?.isFile() ? stat.size : undefined;
}

function manifest(): Manifest {
	const parsed = MANIFEST.safeParse(Bun.TOML.parse(readFileSync(MANIFEST_FILE, "utf8")));
	if (!parsed.success) throw new Error(`tern/plugin.toml breaks the schema-1 keys: ${parsed.error.message}`);
	return parsed.data;
}

function textProblems(value: Manifest): string[] {
	const problems: string[] = [];
	const nameLength = [...value.name].length;
	if (nameLength < 1 || nameLength > 64) problems.push("name must be 1-64 characters");
	const entries = [
		["host", value.host],
		["window", value.window],
	] as const;
	if (entries.every(([, entry]) => entry === undefined)) problems.push("needs a host or window entry");
	for (const [key, entry] of entries) {
		if (entry === undefined) continue;
		if (!insidePackage(entry)) problems.push(`${key} "${entry}" must be a relative path inside the plugin`);
		if (!/\.luau?$/.test(entry)) problems.push(`${key} "${entry}" must be a .luau or .lua file`);
	}
	for (const style of value.styles ?? []) {
		if (!insidePackage(style)) problems.push(`style "${style}" must be a relative path inside the plugin`);
	}
	if (value.blocks !== undefined && value.host === undefined) problems.push("blocks need a host entry");
	if (value.lenses !== undefined && value.host === undefined) problems.push("lenses need a host entry");
	return problems;
}

function namedFiles(value: Manifest): string[] {
	return [value.host, value.window, ...(value.styles ?? [])].flatMap((file) => (file === undefined ? [] : [file]));
}

async function packedFiles(): Promise<string[]> {
	const child = Bun.spawn([process.execPath, "pm", "pack", "--dry-run"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`bun pm pack --dry-run exited ${code}: ${stderr}`);
	return stdout.split("\n").flatMap((line) => {
		const packed = /^packed \S+ (.+)$/.exec(line.trim())?.[1];
		return packed === undefined ? [] : [packed];
	});
}

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
}

function renderedNodes(): UiNode[] {
	const fx = fixture(`/tmp/tern-bundle-test-${process.pid}`);
	fillBranch(fx.raw, 600);
	return [...nodesIn(describeTodoHud(SNAPSHOT, true)), ...nodesIn(panelView(fx.session, 0, () => {}))];
}

function cssRoles(css: string): Set<string> {
	return new Set([...css.matchAll(/\[data-role="([^"]+)"\]/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]])));
}

function cssChildSteps(css: string): (readonly [string, string])[] {
	return [...css.matchAll(/\[data-role="([^"]+)"\](?=\s*>\s*\[data-role="([^"]+)"\])/g)].flatMap((match) =>
		match[1] === undefined || match[2] === undefined ? [] : [[match[1], match[2]] as const],
	);
}

function hostSource(): string {
	return [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: HOST_SOURCE })]
		.map((file) => readFileSync(path.join(HOST_SOURCE, file), "utf8"))
		.join("\n");
}

describe("the Tern bundle under tern/", () => {
	test("its manifest passes the schema-1 text rules Tern applies before install or link, including the host-or-window entry Tern demands even of a styles-only bundle", () => {
		const text = readFileSync(MANIFEST_FILE, "utf8");
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MANIFEST_CAP_BYTES);
		expect(textProblems(manifest())).toEqual([]);
	});

	test("every entry and stylesheet the manifest names is a file of the bundle, and the styles fit Tern's cap", () => {
		const value = manifest();
		expect(namedFiles(value).filter((file) => fileSize(path.join(TERN_DIR, file)) === undefined)).toEqual([]);
		const stylesBytes = (value.styles ?? []).reduce((total, style) => total + (fileSize(path.join(TERN_DIR, style)) ?? 0), 0);
		expect(stylesBytes).toBeLessThanOrEqual(STYLES_CAP_BYTES);
	});

	test("the installer reads it at the package version, with the stylesheet Tern joins from the manifest's styles", async () => {
		const pkg = packageSchema.parse(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")));
		const joined = (manifest().styles ?? []).map((style) => readFileSync(path.join(TERN_DIR, style), "utf8")).join("\n");
		expect(await readBundle()).toEqual({ version: pkg.version, css: joined });
	});

	test("every release bumps the manifest's version together with package.json", () => {
		const workflow = releaseSchema.parse(Bun.YAML.parse(readFileSync(RELEASE_WORKFLOW, "utf8")));
		const versionFiles = workflow.jobs.release.steps.flatMap((step) => {
			const flag = /--version-files\s+(?:"([^"]*)"|(\S+))/.exec(step.run ?? "");
			return (flag?.[1] ?? flag?.[2] ?? "").split(/\s+/).filter((file) => file !== "");
		});
		expect(versionFiles).toContain(path.relative(ROOT, MANIFEST_FILE));
	});

	test("the package ships the manifest and every file it names", async () => {
		const wanted = ["plugin.toml", ...namedFiles(manifest())].map((file) => path.relative(ROOT, path.join(TERN_DIR, file)));
		const packed = await packedFiles();
		expect(wanted.filter((file) => !packed.includes(file))).toEqual([]);
	});
});

describe("todo-ng.css against the nodes it styles", () => {
	const css = readFileSync(STYLESHEET, "utf8");
	const roles = cssRoles(css);

	test("every todo-ng role it selects is one the HUD pill, its popover or the /todo-ng panel renders", () => {
		const rendered = new Set(renderedNodes().map((node) => node.props().role));
		expect([...roles].filter((role) => role.startsWith(OWN_ROLE_PREFIX) && !rendered.has(role))).toEqual([]);
	});

	test("each parent > child step it draws between rendered roles is a parent and its direct child in the rendered nodes", () => {
		const nodes = renderedNodes();
		const rendered = new Set(nodes.map((node) => node.props().role));
		const steps = new Set(
			nodes.flatMap((node) => resolveChildren(node.children())().map((child) => `${node.props().role} > ${child.props().role}`)),
		);
		const drawn = cssChildSteps(css).filter(([parent, child]) => rendered.has(parent) && rendered.has(child));
		expect(drawn.map(([parent, child]) => `${parent} > ${child}`).filter((step) => !steps.has(step))).toEqual([]);
	});

	test("every host role it selects is a role the installed omp host names", () => {
		const source = hostSource();
		expect([...roles].filter((role) => !role.startsWith(OWN_ROLE_PREFIX) && !source.includes(`"${role}"`))).toEqual([]);
	});
});
