import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	type CommonVerifyContext,
	defineUiE2eSuite,
	type TernComputedNode,
	type TernMatchedElement,
	type TernScreen,
	type TuiScreen,
	type TuiTextMatch,
	tuiColorKey,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eFixtureContext,
	type UiE2eTurn,
} from "../omomp-shared/ui-e2e.ts";

const MODEL = "main";
const NO_HOST_REMINDERS = { todo: { reminders: false } };

const GOAL = {
	title: "Ship the release notes",
	summary: "Notes cover every merged change",
	acceptance: "The notes page lists each change",
};
const FIRST_ITEM = "Collect merged pull requests";
const SECOND_ITEM = "Write the release notes page";
const SECOND_DETAIL = "Summarize each change in one line";
const PLAN_CALL: UiE2eTurn = {
	calls: [
		{
			name: "todo",
			arguments: {
				goal: GOAL,
				add: [
					{ phase: "Draft", title: FIRST_ITEM, detail: "List every merged pull request since the last tag", minutes: 15 },
					{ phase: "Draft", title: SECOND_ITEM, detail: SECOND_DETAIL, minutes: 30 },
				],
			},
		},
	],
};
const PLAN_PROMPT = "plan the release notes";
const PLAN_REPLY = "The release plan is recorded.";
const PLAN_STEPS = [
	{ kind: "type", text: PLAN_PROMPT },
	{ kind: "key", combo: "Enter" },
	{ kind: "expect-text", text: PLAN_REPLY },
] as const;

const FIRST_LABEL = `${FIRST_ITEM} · 15m`;
const SECOND_LABEL = `${SECOND_ITEM} · 30m`;
const HUD_EDIT = "Edit goal / explanations";

const PANEL_HINT = "Tab / arrows select · Enter edit · Escape close";
const EDIT_GOAL = "Edit goal";
const EDIT_FIRST = `Edit explanation: ${FIRST_ITEM}`;
const EDIT_SECOND = `Edit explanation: ${SECOND_ITEM}`;
const SECOND_FORM_LABEL = `Explanation: ${SECOND_ITEM}`;
const EDIT_PREFIX = "Group by area. ";
const SAVED_EXPLANATION = `Explanation: ${EDIT_PREFIX}${SECOND_DETAIL}`;
const PANEL_SURFACES = [
	{ kind: "command", file: "src/ui.ts", name: "todo-ng" },
	{ kind: "custom-ui", file: "src/ui.ts" },
] as const;
// From Edit goal two steps down to the second item's Edit explanation, whose form opens with the caret before its text.
const PICK_SECOND_ITEM = [
	{ kind: "key", combo: "ArrowDown" },
	{ kind: "key", combo: "ArrowDown" },
	{ kind: "key", combo: "Enter" },
	{ kind: "expect-text", text: SECOND_FORM_LABEL },
	{ kind: "expect-text", text: SECOND_DETAIL },
] as const;

const SESSION_FILE = "todo-notices.jsonl";
const REPLAY_PROMPT = "Where does the release stand?";
const REPLAY_ANSWER = "Two release items are still open.";
const OVERTIME_CONTENT = "<system-reminder>SERIOUS: todo item overdue</system-reminder>";
const REMINDER_CONTENT = "<system-reminder>You stopped with incomplete todo items</system-reminder>";
const OVERTIME_NOTE = "overtime since 09:30";
const OVERTIME_SPENT = "estimate 20 min · spent 35 min";
const REMINDER_NOTE = "reminder 2/5";
const UI_UNAVAILABLE = "Todo NG editor requires an interactive UI.";

const pad2 = (value: number): string => String(value).padStart(2, "0");

/** The wall clock quota-wait.ts shows: `HH:MM` today, `MM-DD HH:MM` on another day. */
function clockText(at: Date): string {
	const time = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
	return at.toDateString() === new Date().toDateString() ? time : `${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${time}`;
}

// Half past a minute, so the reminder deadline one minute later never straddles a minute boundary.
const QUOTA_RESET = new Date(Date.now() + 20 * 60_000);
QUOTA_RESET.setSeconds(30, 0);
const QUOTA_STATUS = `Todo ${clockText(new Date(QUOTA_RESET.getTime() + 60_000))}`;
const QUOTA_NOTICE = `Todo reminder scheduled for ${QUOTA_STATUS.slice("Todo ".length)} (account quota 429, resets ${clockText(QUOTA_RESET)}) · Ctrl+N or /todo-ng-cancel to cancel`;
const QUOTA_ERROR = `You have reached your usage limit. Your limit will reset at ${QUOTA_RESET.toISOString()}`;
const QUOTA_CANCELLED = "Todo reminder cancelled";
const QUOTA_NONE = "No pending Todo reminder";

function tuiText(screen: TuiScreen, text: string): TuiTextMatch {
	const match = screen.findText(text)[0];
	assert.ok(match !== undefined, `${JSON.stringify(text)} is not on the terminal screen\n${screen.dumpAnnotated()}`);
	return match;
}

/** The element of `selector` showing `text`, once Tern renders it: a step's last effect (a reopened overlay) may still be on its way. */
async function ternText(screen: TernScreen, selector: string, text: string): Promise<TernMatchedElement> {
	const deadline = Date.now() + 5_000;
	let found = await screen.findByText(selector, text);
	while (found === undefined && Date.now() < deadline) {
		await Bun.sleep(100);
		found = await screen.findByText(selector, text);
	}
	assert.ok(found !== undefined, `no ${selector} shows ${JSON.stringify(text)} in Tern`);
	const [, , width, height] = found.computed.rect;
	assert.ok(found.computed.visible && width > 0 && height > 0, `${selector} with ${JSON.stringify(text)} is not visible in Tern`);
	return found;
}

async function ternNotice(screen: TernScreen, text: string): Promise<TernMatchedElement> {
	const notice = await ternText(screen, ".sf-row > .sf-text", text);
	const [x, y, , height] = notice.computed.rect;
	const icon = (await screen.dump(".sf-row > .sf-icon")).find(
		(node) => node.visible && Math.abs(node.rect[1] - y) < height && node.rect[0] < x,
	);
	assert.ok(icon !== undefined, `the Tern notice ${JSON.stringify(text)} carries no tone icon`);
	return notice;
}

async function ternOne(screen: TernScreen, selector: string): Promise<TernComputedNode> {
	const [element, ...rest] = await screen.dump(selector);
	assert.ok(
		element !== undefined && rest.length === 0,
		`expected exactly one ${selector} in Tern, found ${rest.length + (element ? 1 : 0)}`,
	);
	return element;
}

/** Whether a computed `transform` leaves its element unscaled and less than a pixel off its place. */
function atRest(transform: string): boolean {
	if (transform === "none") return true;
	const matrix = /^matrix\(([^)]*)\)$/.exec(transform)?.[1]?.split(",").map(Number);
	if (matrix?.length !== 6) return false;
	const [a, b, c, d, e, f] = matrix as [number, number, number, number, number, number];
	return a === 1 && b === 0 && c === 0 && d === 1 && Math.abs(e) < 1 && Math.abs(f) < 1;
}

/** The one element of `selector` once it is mounted and its opening animation is over: until then the animation's transform scales its rect. */
async function ternAtRest(screen: TernScreen, selector: string): Promise<TernComputedNode> {
	const deadline = Date.now() + 5_000;
	const settled = async (): Promise<boolean> => {
		const found = await screen.dump(selector);
		return found.length === 1 && atRest(found[0]?.transform ?? "");
	};
	while (!(await settled()) && Date.now() < deadline) await Bun.sleep(100);
	const element = await ternOne(screen, selector);
	assert.ok(atRest(element.transform), `${selector} is still transformed (${element.transform}) 5s after it opened`);
	return element;
}

/** A session file of omp's JSONL format holding one exchange and the three notices the plugin posts. */
function noticesSession(cwd: string): string {
	const at = (minute: number): Date => new Date(2026, 11, 12, 9, minute, 0);
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-0000000162e0", timestamp: at(0).toISOString(), cwd },
		{
			type: "message",
			id: "e2e16201",
			parentId: null,
			timestamp: at(1).toISOString(),
			message: { role: "user", content: [{ type: "text", text: REPLAY_PROMPT }], timestamp: at(1).getTime() },
		},
		{
			type: "message",
			id: "e2e16202",
			parentId: "e2e16201",
			timestamp: at(2).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: REPLAY_ANSWER }],
				api: "openai-completions",
				provider: "scripted",
				model: MODEL,
				usage,
				stopReason: "stop",
				timestamp: at(2).getTime(),
			},
		},
		{
			type: "custom_message",
			id: "e2e16203",
			parentId: "e2e16202",
			timestamp: at(42).toISOString(),
			customType: "mouriya.omp.todo-more.overtime",
			content: OVERTIME_CONTENT,
			display: true,
			details: { budgetId: "b1", title: FIRST_ITEM, estimatedMinutes: 20, elapsedMs: 35 * 60_000, dueAt: at(30).getTime() },
			attribution: "agent",
		},
		{
			type: "custom_message",
			id: "e2e16204",
			parentId: "e2e16203",
			timestamp: at(43).toISOString(),
			customType: "mouriya.omp.todo-more.reminder",
			content: REMINDER_CONTENT,
			display: true,
			details: {
				items: [
					{ phase: "Draft", title: FIRST_ITEM, status: "in_progress" },
					{ phase: "Draft", title: SECOND_ITEM, status: "pending" },
				],
				attempt: 2,
				max: 5,
			},
			attribution: "agent",
		},
		{
			type: "custom_message",
			id: "e2e16205",
			parentId: "e2e16204",
			timestamp: at(44).toISOString(),
			customType: "todo-ng.ui-unavailable",
			content: UI_UNAVAILABLE,
			display: true,
			attribution: "agent",
		},
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

/**
 * Points the scripted provider of `models.yml` at a loopback proxy that forwards the first completion request
 * to the run's provider and answers every later one with an account quota 429, as a provider out of quota does.
 */
async function quotaProvider(context: UiE2eFixtureContext): Promise<() => void> {
	let forwarded = false;
	const proxy = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions")) {
				return new Response("not served", { status: 404 });
			}
			if (forwarded) return Response.json({ error: { message: QUOTA_ERROR, type: "usage_limit_reached" } }, { status: 429 });
			forwarded = true;
			const upstream = await fetch(`${context.providerBaseUrl}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: await request.text(),
			});
			return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
		},
	});
	const models = path.join(context.agentDir, "models.yml");
	const declared = await readFile(models, "utf8");
	assert.ok(declared.includes(context.providerBaseUrl), `models.yml does not name the scripted provider ${context.providerBaseUrl}`);
	await writeFile(models, declared.replace(context.providerBaseUrl, `http://127.0.0.1:${proxy.port}/v1`));
	return () => proxy.stop(true);
}

/** A run whose first model turn writes the plan and whose next request ends in an account quota 429. */
const QUOTA_RUN = {
	models: [{ id: MODEL }],
	config: { retry: { enabled: false } },
	async fixture(context: UiE2eFixtureContext) {
		return { cleanup: await quotaProvider(context) };
	},
	provider: { kind: "by-model", turns: { [MODEL]: [PLAN_CALL] } },
} as const;
const QUOTA_STEPS = [
	{ kind: "type", text: PLAN_PROMPT },
	{ kind: "key", combo: "Enter" },
	{ kind: "expect-text", text: QUOTA_NOTICE },
] as const;

function assertOneForwardedRequest({ requests }: CommonVerifyContext): void {
	assert.equal(requests.length, 1, "the run reached the provider other than with the one forwarded todo turn");
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "todo-tool-card",
			covers: [{ kind: "tool-render", file: "index.ts", name: "todo" }],
			models: [{ id: MODEL }],
			config: NO_HOST_REMINDERS,
			provider: { kind: "by-model", turns: { [MODEL]: [PLAN_CALL, { text: PLAN_REPLY }] } },
			// Tern folds a finished tool call under its turn's work line; the click unfolds the card.
			steps: [...PLAN_STEPS, { kind: "tern-click", selector: ".sf-work-line" }],
			activationMarkers: [PLAN_REPLY],
			assertTui({ screen }) {
				const prose = tuiText(screen, PLAN_REPLY);
				const head = tuiText(screen, `Todo 0/2 · ${GOAL.title} · add 2`);
				assert.ok(head.lineText.trimStart().startsWith("✓ Todo"), `the card head lacks the success glyph: ${head.lineText}`);
				const objective = tuiText(screen, `Objective  ${GOAL.title}`);
				const first = tuiText(screen, FIRST_LABEL);
				const second = tuiText(screen, SECOND_LABEL);
				assert.ok(head.row < objective.row && objective.row < first.row && first.row < second.row, "the card body is out of order");
				assert.ok(second.row < prose.row, "the card does not precede the reply");
				for (const part of [head, objective, first, second]) {
					assert.ok(
						tuiStylesDiffer(part.dominantStyle, prose.dominantStyle),
						`card text ${JSON.stringify(part.lineText.trim())} (${tuiStyleKey(part.dominantStyle)}) is styled like the reply (${tuiStyleKey(prose.dominantStyle)})\n${screen.dumpAnnotated()}`,
					);
				}
			},
			async assertTern({ screen }) {
				const panel = '.sf-tool [data-role="todo-ng.panel"]';
				const goal = await ternText(screen, `${panel} [data-role="todo-ng.goal"] .sf-kv-v`, GOAL.title);
				const first = await ternText(screen, `${panel} [data-role="todo-ng.list"] .sf-ck-t`, FIRST_LABEL);
				const second = await ternText(screen, `${panel} [data-role="todo-ng.list"] .sf-ck-t`, SECOND_LABEL);
				assert.ok(
					goal.computed.rect[1] < first.computed.rect[1] && first.computed.rect[1] < second.computed.rect[1],
					"the card body is out of order",
				);
				const prose = await ternText(screen, "p", PLAN_REPLY);
				assert.ok(second.computed.rect[1] < prose.computed.rect[1], "the card does not precede the reply");
			},
		},
		{
			id: "todo-hud-pill-stylesheet",
			covers: [
				{ kind: "widget", file: "src/ui.ts", name: "todo-ng.hud" },
				{ kind: "tern-stylesheet", file: "tern/todo-ng.css", name: "todo-ng.css" },
			],
			backends: ["tern"],
			models: [{ id: MODEL }],
			config: NO_HOST_REMINDERS,
			provider: { kind: "by-model", turns: { [MODEL]: [PLAN_CALL, { text: PLAN_REPLY }] } },
			steps: [
				{ kind: "tern-css", name: "todo-ng", file: "tern/todo-ng.css" },
				...PLAN_STEPS,
				{ kind: "tern-click", selector: '[data-role="todo-ng.disclosure"] > [role="button"]' },
			],
			// The widget is not among the surfaces `plugins expect` reads; the assertions find it in the tree.
			activationMarkers: [PLAN_REPLY],
			async assertTern({ screen }) {
				const ours = '[data-role="omp.hud.activity"]:has(> [data-role="omp.hud.todo"] > [data-role="todo-ng.disclosure"])';
				const hosts = '[data-role="omp.hud.activity"]:not(:has(> [data-role="omp.hud.todo"] > [data-role="todo-ng.disclosure"]))';
				const ownLine = await ternOne(screen, ours);
				const hostLine = await ternOne(screen, hosts);
				assert.ok(
					Math.abs(ownLine.rect[1] - hostLine.rect[1]) <= 2,
					`the pill row (y=${ownLine.rect[1]}) is not laid over omp's activity line (y=${hostLine.rect[1]})`,
				);
				const hostPill = await ternOne(screen, `${hosts} > [data-role="omp.hud.todo"]`);
				assert.equal(hostPill.visible, false, "omp's own todo pill still shows beside the Todo NG pill");
				const pill = await ternOne(screen, '[data-role="omp.hud.todo"]:has(> [data-role="todo-ng.disclosure"])');
				assert.ok(pill.rect[2] > 0 && pill.rect[2] <= 120, `the pill is ${pill.rect[2]}px wide, beyond its 120px reserve`);
				const headParts = await screen.dump('[data-role="todo-ng.disclosure"] > [role="button"] > *');
				assert.ok(headParts.length > 0, "the disclosure has no button content");
				for (const part of headParts) assert.equal(part.opacity, "0", `disclosure button part ${part.path} is not transparent`);
				assert.equal((await ternOne(screen, '[data-role="todo-ng.visual"]')).visible, false, "the checklist box behind the pill shows");
				const visual = await ternText(screen, '[data-role="todo-ng.visual"] > button > *', FIRST_ITEM);
				assert.ok(visual.computed.rect[0] >= pill.rect[0], "the pill's visible label sits outside the pill");

				// The popover opens with Tern's sf-ck-sheet animation from scale(0.98); a loaded machine may not have painted past it yet.
				const popover = await ternAtRest(screen, '[data-role="todo-ng.popover"]');
				const [x, y, width, height] = popover.rect;
				assert.ok(popover.visible && height > 0, "the popover is not shown");
				assert.ok(Math.abs(width - 360) <= 1, `the popover is ${width}px wide, not 360px`);
				assert.ok(y + height <= pill.rect[1] - 7, `the popover (bottom ${y + height}) does not open above the pill (top ${pill.rect[1]})`);
				assert.ok(Math.abs(x + width - (pill.rect[0] + pill.rect[2])) <= 2, "the popover is not right-aligned with the pill");
				assert.notEqual(popover.backgroundColor, "rgba(0, 0, 0, 0)", "the popover has no surface of its own");
				for (const text of [GOAL.title, GOAL.acceptance, SECOND_DETAIL, HUD_EDIT]) {
					await ternText(screen, '[data-role="todo-ng.popover"] *', text);
				}
			},
		},
		{
			id: "todo-ng-panel-terminal",
			covers: PANEL_SURFACES,
			backends: ["tui"],
			models: [{ id: MODEL }],
			config: NO_HOST_REMINDERS,
			provider: { kind: "by-model", turns: { [MODEL]: [PLAN_CALL, { text: PLAN_REPLY }] } },
			steps: [
				...PLAN_STEPS,
				{ kind: "type", text: "/todo-ng" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: PANEL_HINT },
				...PICK_SECOND_ITEM,
				{ kind: "type", text: EDIT_PREFIX },
				// The form asks only this field, so Enter in its text box submits it.
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: SAVED_EXPLANATION },
			],
			activationMarkers: [PANEL_HINT, SAVED_EXPLANATION],
			assertTui({ screen }) {
				assert.equal(screen.findText(SECOND_FORM_LABEL).length, 0, `the explanation form is still open\n${screen.dumpAnnotated()}`);
				const goal = tuiText(screen, EDIT_GOAL);
				const saved = tuiText(screen, SAVED_EXPLANATION);
				const first = tuiText(screen, EDIT_FIRST);
				const second = tuiText(screen, EDIT_SECOND);
				const hint = tuiText(screen, PANEL_HINT);
				const close = tuiText(screen, "│ Close");
				assert.ok(
					goal.row < saved.row && saved.row < first.row && first.row < second.row && second.row < hint.row && hint.row < close.row,
					`the reopened panel is out of order\n${screen.dumpAnnotated()}`,
				);
				assert.ok(
					tuiStylesDiffer(second.dominantStyle, first.dominantStyle),
					`the reopened panel does not highlight the edited item's button (${tuiStyleKey(second.dominantStyle)}) apart from the others (${tuiStyleKey(first.dominantStyle)})\n${screen.dumpAnnotated()}`,
				);
				assert.equal(tuiStyleKey(goal.dominantStyle), tuiStyleKey(first.dominantStyle), "unselected panel buttons differ");
			},
		},
		{
			id: "todo-ng-panel-tern",
			covers: PANEL_SURFACES,
			backends: ["tern"],
			models: [{ id: MODEL }],
			config: NO_HOST_REMINDERS,
			provider: { kind: "by-model", turns: { [MODEL]: [PLAN_CALL, { text: PLAN_REPLY }] } },
			steps: [
				...PLAN_STEPS,
				{ kind: "type", text: "/todo-ng" },
				{ kind: "key", combo: "Enter" },
				// The panel is an overlay, which `plugins expect` does not read; its keys reach omp after the command's Enter.
				...PICK_SECOND_ITEM,
				{ kind: "type", text: EDIT_PREFIX },
				// The form's Submit, after its Cancel.
				{ kind: "tern-click", selector: 'button[data-role="omp.btn"]:last-child' },
			],
			activationMarkers: [PLAN_REPLY],
			async assertTern({ screen }) {
				const buttons = '[data-role="todo-ng.panel"] [data-role="omp.btn"]';
				for (const text of [SAVED_EXPLANATION, GOAL.acceptance, PANEL_HINT]) await ternText(screen, '[data-role="todo-ng.panel"] *', text);
				const goal = await ternText(screen, buttons, EDIT_GOAL);
				const first = await ternText(screen, buttons, EDIT_FIRST);
				const second = await ternText(screen, buttons, EDIT_SECOND);
				assert.notEqual(
					second.computed.backgroundColor,
					first.computed.backgroundColor,
					`the reopened panel does not highlight the edited item's button (background ${second.computed.backgroundColor})`,
				);
				assert.equal(goal.computed.backgroundColor, first.computed.backgroundColor, "unselected panel buttons differ");
			},
		},
		{
			id: "todo-notices-replay",
			covers: [
				{ kind: "message-renderer", file: "src/overtime.ts", name: "mouriya.omp.todo-more.overtime" },
				{ kind: "message-renderer", file: "src/reminders.ts", name: "mouriya.omp.todo-more.reminder" },
				{ kind: "message-renderer", file: "src/ui.ts", name: "todo-ng.ui-unavailable" },
			],
			models: [{ id: MODEL }],
			session: { kind: "resume", file: SESSION_FILE },
			async fixture(context) {
				await writeFile(path.join(context.cwd, SESSION_FILE), noticesSession(context.cwd));
				return undefined;
			},
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "expect-text", text: REPLAY_ANSWER },
				{ kind: "expect-text", text: UI_UNAVAILABLE },
			],
			activationMarkers: [UI_UNAVAILABLE],
			assertCommon({ requests }) {
				assert.equal(requests.length, 0, "replaying the session sent a model request");
			},
			assertTui({ screen }) {
				const prose = tuiText(screen, REPLAY_ANSWER);
				for (const raw of [OVERTIME_CONTENT, REMINDER_CONTENT]) {
					assert.equal(screen.findText(raw).length, 0, `the raw notice content ${raw} is shown\n${screen.dumpAnnotated()}`);
				}
				const overtime = tuiText(screen, `Todo ${OVERTIME_NOTE}`);
				const spent = tuiText(screen, OVERTIME_SPENT);
				assert.ok(
					screen.findText(FIRST_ITEM).some((match) => match.row > overtime.row && match.row < spent.row),
					"the overdue item is not listed",
				);
				const reminder = tuiText(screen, `2 incomplete todos - ${REMINDER_NOTE}`);
				const open = [FIRST_ITEM, SECOND_ITEM].map((title) => screen.findText(title).find((match) => match.row > reminder.row));
				assert.ok(
					open.every((match) => match !== undefined),
					`the reminder does not list both open items\n${screen.dumpAnnotated()}`,
				);
				const unavailable = tuiText(screen, UI_UNAVAILABLE);
				for (const notice of [overtime, reminder, unavailable]) {
					assert.ok(
						tuiStylesDiffer(notice.dominantStyle, prose.dominantStyle),
						`${JSON.stringify(notice.lineText.trim())} (${tuiStyleKey(notice.dominantStyle)}) is styled like assistant prose\n${screen.dumpAnnotated()}`,
					);
				}
				assert.equal(
					tuiColorKey(unavailable.dominantStyle.fg),
					tuiColorKey(overtime.dominantStyle.fg),
					`the ui-unavailable line is not drawn in the warning color of the notices\n${screen.dumpAnnotated()}`,
				);
			},
			async assertTern({ screen }) {
				const texts = (await screen.tree()).map((node) => node.text);
				for (const raw of [OVERTIME_CONTENT, REMINDER_CONTENT]) {
					assert.ok(!texts.some((text) => text.includes(raw)), `the raw notice content ${raw} is shown in Tern`);
				}
				// Tern heads each notice with its open-item count and puts the plugin's note on the same line.
				for (const [head, note] of [
					["1 todo still open", OVERTIME_NOTE],
					["2 todos still open", REMINDER_NOTE],
				] as const) {
					const headNode = await ternText(screen, '[data-role="omp.notice.todo"] *', head);
					const noteNode = await ternText(screen, '[data-role="omp.notice.todo"] *', note);
					assert.ok(Math.abs(headNode.computed.rect[1] - noteNode.computed.rect[1]) <= 4, `${note} is not on the line of ${head}`);
				}
				const unavailable = await ternText(screen, '[data-role="todo-ng.ui-unavailable"] *', UI_UNAVAILABLE);
				const prose = await ternText(screen, "p", REPLAY_ANSWER);
				assert.notEqual(
					unavailable.computed.color,
					prose.computed.color,
					`the ui-unavailable line is drawn in the prose color ${prose.computed.color}, not as a warning`,
				);
			},
		},
		{
			id: "quota-reminder-status",
			covers: [{ kind: "status", file: "src/reminders.ts", name: "todo-ng.quota-reminder" }],
			...QUOTA_RUN,
			steps: QUOTA_STEPS,
			activationMarkers: [QUOTA_NOTICE],
			assertCommon: assertOneForwardedRequest,
			assertTui({ screen }) {
				const notice = tuiText(screen, QUOTA_NOTICE);
				const status = tuiText(screen, QUOTA_STATUS);
				const bottom = screen.lines.findLastIndex((line) => line.trim() !== "");
				assert.equal(status.row, bottom, `the reminder time is not in the bottom status line\n${screen.dumpAnnotated()}`);
				assert.ok(notice.row < status.row, "the notice is not in the transcript above the status line");
			},
			async assertTern({ screen }) {
				const status = await ternText(screen, ".sf-status *", QUOTA_STATUS);
				const composer = await ternOne(screen, ".sf-editor");
				assert.ok(Math.abs(status.computed.rect[1] - composer.rect[1]) <= 60, "the reminder time is not in the composer's status bar");
				await ternNotice(screen, QUOTA_NOTICE);
			},
		},
		{
			id: "quota-reminder-cancel",
			covers: [{ kind: "command", file: "src/reminders.ts", name: "todo-ng-cancel" }],
			...QUOTA_RUN,
			steps: [
				...QUOTA_STEPS,
				{ kind: "type", text: "/todo-ng-cancel" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: QUOTA_CANCELLED },
				{ kind: "type", text: "/todo-ng-cancel" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: QUOTA_NONE },
			],
			activationMarkers: [QUOTA_NONE],
			assertCommon: assertOneForwardedRequest,
			assertTui({ screen }) {
				const notice = tuiText(screen, QUOTA_NOTICE);
				const cancelled = tuiText(screen, QUOTA_CANCELLED);
				const none = tuiText(screen, QUOTA_NONE);
				assert.ok(notice.row < cancelled.row && cancelled.row < none.row, "the reminder notices are out of order");
				assert.equal(
					screen.findText(QUOTA_STATUS).length,
					0,
					`the cancelled reminder is still in the status line\n${screen.dumpAnnotated()}`,
				);
			},
			async assertTern({ screen }) {
				await ternNotice(screen, QUOTA_NONE);
				const texts = (await screen.tree()).map((node) => node.text);
				assert.ok(!texts.some((text) => text.includes(QUOTA_STATUS)), "the cancelled reminder is still in the status bar");
			},
		},
	],
	exemptions: [
		{
			kind: "widget",
			file: "src/ui.ts",
			name: "todo-ng.hud",
			backends: ["tui"],
			reason:
				"No visible terminal output by design: omp's terminal paints a `row` of role `omp.hud.activity` only from its own `term.status` model (pi-coding-agent ui/styles/dock/status.ts), so the plugin's pill node paints an empty block there, and the README states a plain terminal draws nothing for this widget while omp's own TODO HUD lists the items",
		},
	],
});
