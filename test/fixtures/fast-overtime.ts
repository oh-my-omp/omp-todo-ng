import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { TODO_NG_NOTES_TYPE, todoNotesSchema } from "../../src/state.ts";

export default function fastOvertime(pi: ExtensionAPI): void {
	const shifted = new Set<string>();
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "todo" || event.isError) return;
		const entries = ctx.sessionManager.getBranch();
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (entry?.type !== "custom" || entry.customType !== TODO_NG_NOTES_TYPE) continue;
			const parsed = todoNotesSchema.safeParse(entry.data);
			if (!parsed.success) return;
			let changed = false;
			const items = parsed.data.items.map((item) => {
				if (
					item.progress.status !== "in_progress" ||
					item.progress.runningSince === null ||
					item.estimate.kind !== "estimated" ||
					shifted.has(item.estimate.budgetId)
				) {
					return item;
				}
				shifted.add(item.estimate.budgetId);
				changed = true;
				const offsetMs = (item.estimate.minutes + 1) * 60_000;
				return {
					...item,
					progress: {
						...item.progress,
						startedAt: (item.progress.startedAt ?? item.progress.runningSince) - offsetMs,
						runningSince: item.progress.runningSince - offsetMs,
					},
				};
			});
			if (changed) pi.appendEntry(TODO_NG_NOTES_TYPE, { goal: parsed.data.goal, items });
			return;
		}
	});
}
