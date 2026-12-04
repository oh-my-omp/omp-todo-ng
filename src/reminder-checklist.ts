import type { MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { node } from "./node.ts";

export type RenderedMessage = Parameters<MessageRenderer>[0];

export type ReminderRow = {
	readonly text: string;
	readonly status: "pending" | "active";
	readonly note?: string;
};

export function displayText(text: string): string {
	return replaceTabs(sanitizeText(text));
}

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
					text: displayText(row.text),
					status: row.status,
					...(row.note === undefined ? {} : { note: displayText(row.note) }),
				})),
			},
		],
	});
}
