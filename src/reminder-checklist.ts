import type { MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { node } from "./node.ts";
import { forDisplay } from "./render.ts";

export type RenderedMessage = Parameters<MessageRenderer>[0];

export type ReminderRow = {
	readonly text: string;
	readonly status: "pending" | "active";
	readonly note?: string;
};

export function reminderChecklist(rows: readonly ReminderRow[], note: string): JSXNode {
	return node("checklist", {
		role: "todo-ng.reminder",
		mode: "reminder",
		note,
		phases: [
			{
				id: "p0",
				title: "",
				collapsed: false,
				items: rows.map((row, index) => ({
					id: `p0.${index}`,
					text: forDisplay(row.text),
					status: row.status,
					...(row.note === undefined ? {} : { note: forDisplay(row.note) }),
				})),
			},
		],
	});
}
