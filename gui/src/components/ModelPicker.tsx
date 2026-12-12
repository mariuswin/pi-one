import { useCallback, useEffect, useState } from "react";
import { api, type ModelClassName, type ModelsInfo, type NodeDetail } from "../api";
import { ModelSettings } from "./ModelSettings";

const CLASSES: ModelClassName[] = ["strong", "medium", "cheap"];

const shortModel = (m?: { provider: string; model: string }) => (m ? `${m.provider}/${m.model}` : "not set");

/**
 * Model and effort, in the composer row. A node picks its model class (strong, medium, cheap; a
 * recorded change, like `pi-one-admin privacy --model-class`); private nodes and the hub always run
 * on the private class. Effort is pi's thinking level, kept per class in ~/.pi/hub/models.json, so
 * it applies to every node on that class (and, for the private class, to the hub at once).
 * "Models…" opens the dialog for the provider and model of each class and pi's providers.
 */
export function ModelPicker({ node, hubModel }: { node?: NodeDetail; hubModel?: string }) {
	const [info, setInfo] = useState<ModelsInfo>();
	const [error, setError] = useState<string>();
	const [settings, setSettings] = useState(false);
	const load = useCallback(() => {
		api.models()
			.then(setInfo)
			.catch((e: Error) => setError(e.message));
	}, []);
	useEffect(load, [load]);

	const cls: ModelClassName | "private" = !node || node.private ? "private" : node.modelClass;
	const entry = info?.classes[cls];
	const run = (p: Promise<unknown>) => {
		setError(undefined);
		p.then(load).catch((e: Error) => setError(e.message));
	};

	return (
		<span className="model-pick">
			{node && !node.private ? (
				<select
					value={node.modelClass}
					aria-label="Model class"
					title={`Model class of ${node.slug}: ${shortModel(entry)}. Changing it is listed under Changes and can be undone.`}
					onFocus={load}
					onChange={(e) => run(api.setModelClass(node.slug, e.target.value as ModelClassName))}
				>
					{CLASSES.map((c) => (
						<option key={c} value={c} disabled={!info?.classes[c]}>
							{c} · {shortModel(info?.classes[c])}
						</option>
					))}
				</select>
			) : (
				<span className="composer-model" title={node ? "Private node: always runs on your private model (the private class in ~/.pi/hub/models.json)" : "Model of the hub: the private class in ~/.pi/hub/models.json"}>
					{node ? `🔒 ${shortModel(entry)}` : (hubModel ?? shortModel(entry))}
				</span>
			)}
			{entry && info && (
				<select
					value={entry.thinking ?? ""}
					aria-label="Effort"
					title={`Effort (thinking level) of the ${cls} class: applies to every ${cls === "private" ? "private node and the hub" : `node on ${cls}`}. Models without that level use the nearest one they have.`}
					onFocus={load}
					onChange={(e) => run(api.setEffort(cls, e.target.value || null).then((r) => r.note && setError(r.note)))}
				>
					<option value="">effort: default</option>
					{info.levels.map((l) => (
						<option key={l} value={l}>
							effort: {l}
						</option>
					))}
				</select>
			)}
			<button className="model-pick-open" title="Models: provider and model per class, and providers (keys only as references)" onClick={() => setSettings(true)}>
				models…
			</button>
			{settings && (
				<ModelSettings
					onClose={() => {
						setSettings(false);
						load();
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
