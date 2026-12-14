import type { AgentSession, ExtensionAgentIdentity } from "@oh-my-pi/pi-coding-agent";
import type { ProjectConfigState } from "./project-config.ts";

const STATELESS_ROLES: Readonly<Record<string, true>> = {
	"task:free": true,
	"task:readonly": true,
	"mentor:default": true,
	"swarm:orchestrator": true,
	"ssot:reviewer": true,
};

function statelessRole(agent: ExtensionAgentIdentity): boolean {
	return agent.kind === "sub" && (agent.name.startsWith("flow:") || STATELESS_ROLES[agent.name] === true);
}

export function tracksTodo(session: AgentSession, agent: ExtensionAgentIdentity, project: ProjectConfigState): boolean {
	if (statelessRole(agent)) return false;
	const enabled = session.getEnabledToolNames();
	if (!enabled.includes("edit")) return false;
	if (enabled.includes("todo")) return true;
	return agent.kind === "sub" && (project.kind === "invalid" || project.config.effects.editGate);
}

export function tracksOvertime(session: AgentSession, agent: ExtensionAgentIdentity, project: ProjectConfigState): boolean {
	if (statelessRole(agent)) return false;
	if (tracksTodo(session, agent, project)) return true;
	return session.getEnabledToolNames().includes("todo") || session.getActiveToolNames().includes("todo");
}
