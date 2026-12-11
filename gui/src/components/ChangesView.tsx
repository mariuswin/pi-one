import { useCallback, useEffect, useState } from "react";
import { api, type Change, onServer } from "../api";

/** Everything the automatic session management did, newest first, with undo. */
export function ChangesView() {
	const [changes, setChanges] = useState<Change[]>([]);
	const [error, setError] = useState<string>();
	const reload = useCallback(() => {
		api.changes().then(setChanges).catch((e: Error) => setError(e.message));
	}, []);
	useEffect(() => {
		reload();
		return onServer((m) => m.type === "graph" && reload());
	}, [reload]);
	return (
		<div className="pad changes">
			<h3>Session changes</h3>
			<p className="muted small">
				The hub merges, splits, compacts, sets dormant and archives sessions on its own. Nothing is deleted; every change can be undone (newest first).
			</p>
			{error && <div className="error-bar">{error}</div>}
			{changes.map((c) => (
				<div key={c.id} className="change">
					<span className={c.undone ? "muted strike" : ""}>
						<span className="muted small">{c.at.slice(0, 16).replace("T", " ")}</span> {c.text}
						{c.auto === false && <span className="muted small"> · by command</span>}
					</span>
					{!c.undone && (
						<button
							onClick={() =>
								api
									.command(`/undo ${c.id}`)
									.then(() => setTimeout(reload, 400))
									.catch((e: Error) => setError(e.message))
							}
						>
							Undo
						</button>
					)}
				</div>
			))}
			{!changes.length && <div className="muted">No changes yet.</div>}
		</div>
	);
}
