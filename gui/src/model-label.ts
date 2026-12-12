// No imports: tests load this from the root project (NodeNext) and the GUI from gui/ (Bundler).
type ModelClassName = "strong" | "medium" | "cheap";
type Entry = { provider: string; model: string };

/** The class the composer's model runs on: private nodes and the hub always run on private. */
export function composerClass(node?: { private: boolean; modelClass: ModelClassName }): ModelClassName | "private" {
	return !node || node.private ? "private" : node.modelClass;
}

/** provider/model of a class, or "not set". */
export const shortModel = (m?: Entry) => (m ? `${m.provider}/${m.model}` : "not set");

/**
 * The model name shown in the composer, a button that opens the Models dialog at its class. The
 * hub shows the model its pi session reports (it may differ from the class until the next turn).
 */
export function modelButton(cls: ModelClassName | "private", entry: Entry | undefined, opts: { node?: { private: boolean; slug: string }; hubModel?: string } = {}): { label: string; title: string } {
	const { node, hubModel } = opts;
	const label = !node ? (hubModel ?? shortModel(entry)) : node.private ? `🔒 ${shortModel(entry)}` : shortModel(entry);
	const whose = !node ? "the hub" : node.private ? `private node ${node.slug} (always the private class)` : node.slug;
	return { label, title: `Model of ${whose}: ${shortModel(entry)} (${cls} class). Click to choose the provider and model of the ${cls} class.` };
}
