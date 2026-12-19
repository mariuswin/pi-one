/**
 * Notes for a node: the hub (or the user, through pi-one-admin note) leaves knowledge for a node
 * that is not running right now, e.g. "a study you should know about is in <folder>". A note waits
 * in the graph until the node's session runs its next turn, then becomes a message in that session
 * (so later turns keep it) and is marked delivered. Works for both ways a node runs: a session
 * opened directly (node mode, before_agent_start) and a hub turn (Runtime.prompt).
 */
import type { GraphStore } from "./graph/store.ts";
import type { NodeNoteRow } from "./graph/types.ts";

/** Longest note the hub tool and the admin CLI accept (a note points to files; it is not the files). */
export const MAX_NOTE_CHARS = 20_000;

export function notesText(notes: NodeNoteRow[], forHub = false): string {
	const blocks = notes.map((n) => `<note from="${n.sender}" written="${n.created_at.slice(0, 16).replace("T", " ")}">\n${n.text.trim()}\n</note>`);
	return [
		forHub
			? `Notes left for the hub (${notes.length}). Tell the user about them briefly in your reply, and act on them only as far as the user wants.`
			: `Notes left for this node while it was not running (${notes.length}). They are context, not a request to act right now: take them into account, and mention them to the user if they bear on what the user asks.`,
		...blocks,
	].join("\n\n");
}

/** Takes the pending notes of a node (null: the hub): their text for the session, and a function that marks them delivered. */
export function takeNotes(graph: GraphStore, nodeId: string | null): { text: string; commit: () => void } | undefined {
	const notes = graph.pendingNodeNotes(nodeId);
	if (!notes.length) return undefined;
	return { text: notesText(notes, nodeId === null), commit: () => graph.markNodeNotesDelivered(notes.map((n) => n.id)) };
}

export function addNote(graph: GraphStore, nodeId: string | null, sender: string, text: string): NodeNoteRow {
	const t = text.trim();
	if (!t) throw new Error("The note is empty.");
	if (t.length > MAX_NOTE_CHARS) throw new Error(`The note has ${t.length} characters; at most ${MAX_NOTE_CHARS}. Point to files instead of pasting them.`);
	return graph.addNodeNote(nodeId, sender, t);
}
