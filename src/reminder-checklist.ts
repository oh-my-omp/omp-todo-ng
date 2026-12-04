import type { MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { node } from "./node.ts";
import { forDisplay } from "./render.ts";

export type RenderedMessage = Parameters<MessageRenderer>[0];

export type ReminderRow = {
	readonly text: string;
	readonly status: "pending" | "active";
	readonly note?: string;
};

export type ReminderText = {
	readonly note: string;
	readonly header: string;
};

export function reminderChecklist(rows: readonly ReminderRow[], { note, header }: ReminderText): JSXNode {
	const theme = currentTheme();
	const unchecked = theme.symbols.symbol("checkbox.unchecked");
	const list = rows
		.flatMap((row) => [`  ${unchecked} ${forDisplay(row.text)}`, ...(row.note === undefined ? [] : [`    ${forDisplay(row.note)}`])])
		.join("\n");
	return node("checklist", {
		role: "omp.notice.todo",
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
		term: {
			box: { icon: "status.warning", header, body: [theme.style("em", list)] },
			severity: "warning",
			leadingSpace: true,
		},
	});
}
