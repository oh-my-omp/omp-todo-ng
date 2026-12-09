import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const STOP_MARK = "You stopped with";

function drifted(message: AgentMessage, request: number): AgentMessage {
	if (message.role !== "developer") return message;
	const { content } = message;
	const text = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	if (!text.includes(STOP_MARK)) return message;
	const rewritten = text.replace(/^Current time: .*$/m, `Current time: request ${request}`).replace(/^ {2}Objective: .*\n/m, "");
	return { ...message, content: [{ type: "text", text: rewritten }] };
}

export default function tamperReminder(pi: ExtensionAPI): void {
	let request = 0;
	pi.on("context", (event) => {
		request += 1;
		return { messages: event.messages.map((message) => drifted(message, request)) };
	});
}
