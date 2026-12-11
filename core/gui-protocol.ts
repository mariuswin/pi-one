/**
 * Messages from the pi-one extension (running in `pi --mode rpc` under hubd) to the GUI. They travel
 * as one JSON line on a string widget, because RPC forwards string widgets to the client.
 */
export const GUI_WIDGET = "pi-one-gui";

export type GuiEvent =
	| { type: "stream"; target: "node" | "claude"; slug: string; text: string; tool?: string }
	| { type: "done"; target: "node" | "claude"; slug: string; error?: string; text?: string }
	| { type: "view"; title: string; lines: string[]; level?: string };
