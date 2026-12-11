/**
 * Messages from the pi-one extension (running in `pi --mode rpc` under hubd) to the GUI. They travel
 * as one JSON line on a string widget, because RPC forwards string widgets to the client.
 */
export const GUI_WIDGET = "pi-one-gui";

import type { JobInfo } from "./claude/jobs.ts";

export type GuiEvent =
	| { type: "stream"; target: "node"; slug: string; text: string; tool?: string }
	| { type: "done"; target: "node"; slug: string; error?: string; text?: string }
	| { type: "view"; title: string; lines: string[]; level?: string }
	/** All Claude Code jobs (active and recently finished), sent whenever one changes. */
	/** `at`: when it was sent (epoch ms), so a page can check its clock against the hub's. */
	| { type: "jobs"; jobs: JobInfo[]; at: number };
