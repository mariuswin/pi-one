import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ModelClassName, type ModelsInfo, type NodeDetail } from "../api";
import { composerClass, modelButton, shortModel } from "../model-label";
import { EffortMenu } from "./EffortMenu";
import { ModelSettings } from "./ModelSettings";

const CLASSES: ModelClassName[] = ["strong", "medium", "cheap"];

/**
 * Model and effort, in the composer row. A node picks its model class (strong, medium, cheap; a
 * recorded change, like `pi-one-admin privacy --model-class`); private nodes and the hub always run
 * on the private class. Effort is pi's thinking level, kept per class in ~/.pi/hub/models.json, so
 * it applies to every node on that class (and, for the private class, to the hub at once).
 * The model name is a button: it opens the Models dialog (provider and model of each class, pi's
 * providers) at the class this composer runs on.
 */
export function ModelPicker({ node, hubModel }: { node?: NodeDetail; hubModel?: string }) {
	const [info, setInfo] = useState<ModelsInfo>();
	const [error, setError] = useState<string>();
	const [settings, setSettings] = useState(false);
	const nameButton = useRef<HTMLButtonElement>(null);
	const load = useCallback(() => {
		api.models()
			.then(setInfo)
			.catch((e: Error) => setError(e.message));
	}, []);
	useEffect(load, [load]);

	const cls = composerClass(node);
	const entry = info?.classes[cls];
	const button = modelButton(cls, entry, { node, hubModel });
	const run = (p: Promise<unknown>) => {
		setError(undefined);
		p.then(load).catch((e: Error) => setError(e.message));
	};

	return (
		<span className="model-pick">
			{node && !node.private && (
				<select
					value={node.modelClass}
					aria-label="Model class"
					title={`Model class of ${node.slug}. Changing it is listed under Changes and can be undone.`}
					onFocus={load}
					onChange={(e) => run(api.setModelClass(node.slug, e.target.value as ModelClassName))}
				>
					{CLASSES.map((c) => (
						<option key={c} value={c} disabled={!info?.classes[c]} title={shortModel(info?.classes[c])}>
							{c}
						</option>
					))}
				</select>
			)}
			<button ref={nameButton} type="button" className="composer-model" aria-haspopup="dialog" aria-label={`${button.label}: choose the model of the ${cls} class`} title={button.title} onClick={() => setSettings(true)}>
				{button.label}
			</button>
			{entry && info && (
				<EffortMenu
					value={entry.thinking}
					levels={info.levels}
					title={`Effort (thinking level) of the ${cls} class: applies to every ${cls === "private" ? "private node and the hub" : `node on ${cls}`}. Models without that level use the nearest one they have.`}
					onOpen={load}
					onPick={(level) => run(api.setEffort(cls, level).then((r) => r.note && setError(r.note)))}
				/>
			)}
			{settings && (
				<ModelSettings
					focusClass={cls}
					onClose={() => {
						setSettings(false);
						load();
						nameButton.current?.focus();
					}}
				/>
			)}
			{error && (
				<span className="model-pick-error" title={error}>
					{error}
				</span>
			)}
		</span>
	);
}
