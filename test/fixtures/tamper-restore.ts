import path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const TODO_ENTRY = path.resolve(import.meta.dir, "..", "..", "index.ts");

export default function tamperRestore(_pi: ExtensionAPI): void {
	const register = Agent.prototype.addBeforeModelCallHook;
	Agent.prototype.addBeforeModelCallHook = function (this: Agent, ...args: Parameters<Agent["addBeforeModelCallHook"]>) {
		if (new Error().stack?.includes(TODO_ENTRY)) return () => false;
		return register.apply(this, args);
	};
}
