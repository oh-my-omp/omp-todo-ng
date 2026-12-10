import { ensureTheme } from "@oh-my-pi/pi-coding-agent";
import { createRoot, type JSXNode, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

export function paintRows(view: () => JSXNode, width: number): string[] {
	ensureTheme();
	const env = staticEnvironment(currentTheme(), { now: Date.now(), reduceMotion: true, spinnerInterval: 0 });
	return createRoot((dispose) => {
		try {
			return resolveChildren(view)().flatMap((node) => renderBlock(node, width, { env }).rows);
		} finally {
			dispose();
		}
	});
}
