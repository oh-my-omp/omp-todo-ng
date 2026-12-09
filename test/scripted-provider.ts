import { z } from "@oh-my-pi/omptype/zod";

export type ScriptedCall = { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> };

export type ScriptedTurn = { readonly text: string; readonly calls?: readonly ScriptedCall[] };

const completionRequestSchema = z.object({
	model: z.string(),
	stream: z.boolean().optional(),
	messages: z.array(z.unknown()),
	tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});

export type CompletionRequest = z.infer<typeof completionRequestSchema>;

export type ServedRequest = { readonly model: string; readonly scripted: boolean; readonly body: CompletionRequest };

export type ScriptedProvider = {
	readonly baseUrl: string;
	readonly requests: readonly ServedRequest[];
	stop(): void;
};

const UNSCRIPTED_REPLY: ScriptedTurn = { text: "ok" };

function chunk(model: string, delta: Readonly<Record<string, unknown>>, finish: string | null): Record<string, unknown> {
	return {
		id: "chatcmpl-scripted",
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

function streamOf(model: string, turn: ScriptedTurn, callPrefix: string): string {
	const calls = turn.calls ?? [];
	const chunks = [chunk(model, { role: "assistant", content: "" }, null)];
	if (turn.text !== "") chunks.push(chunk(model, { content: turn.text }, null));
	for (const [index, call] of calls.entries()) {
		chunks.push(
			chunk(
				model,
				{
					tool_calls: [
						{
							index,
							id: `${callPrefix}_${index}`,
							type: "function",
							function: { name: call.name, arguments: JSON.stringify(call.arguments) },
						},
					],
				},
				null,
			),
		);
	}
	const last = chunk(model, {}, calls.length > 0 ? "tool_calls" : "stop");
	last.usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
	chunks.push(last);
	return `${chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("")}data: [DONE]\n\n`;
}

function completionOf(model: string, turn: ScriptedTurn, callPrefix: string): Record<string, unknown> {
	const calls = turn.calls ?? [];
	const toolCalls = calls.map((call, index) => ({
		id: `${callPrefix}_${index}`,
		type: "function",
		function: { name: call.name, arguments: JSON.stringify(call.arguments) },
	}));
	return {
		id: "chatcmpl-scripted",
		object: "chat.completion",
		created: 0,
		model,
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: turn.text, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
				finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
			},
		],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
}

export function startScriptedProvider(scripts: Readonly<Record<string, readonly ScriptedTurn[]>>): ScriptedProvider {
	const queues = new Map(Object.entries(scripts).map(([model, turns]) => [model, [...turns]]));
	const served = new Map<string, number>();
	const requests: ServedRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions")) {
				return new Response("not served by the scripted provider", { status: 404 });
			}
			const body = completionRequestSchema.parse(await request.json());
			const scripted = queues.get(body.model)?.shift();
			const index = (served.get(body.model) ?? 0) + 1;
			served.set(body.model, index);
			requests.push({ model: body.model, scripted: scripted !== undefined, body });
			const turn = scripted ?? UNSCRIPTED_REPLY;
			const callPrefix = `call_${body.model}_${index}`;
			if (body.stream !== true) return Response.json(completionOf(body.model, turn, callPrefix));
			return new Response(streamOf(body.model, turn, callPrefix), { headers: { "content-type": "text/event-stream" } });
		},
	});
	return {
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		requests,
		stop: () => {
			server.stop(true);
		},
	};
}
