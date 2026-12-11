import { setZoom, stepZoom, useZoom } from "../zoom";

/** Text size: A− / percentage (click = 100 %) / A+. Ctrl+Plus, Ctrl+Minus and Ctrl+0 do the same. */
export function ZoomControl() {
	const z = useZoom();
	return (
		<div className="zoom" role="group" aria-label="Text size">
			<button title="Smaller text (Ctrl+Minus)" aria-label="Smaller text" onClick={() => stepZoom(-1)}>
				A−
			</button>
			<button className="zoom-level" title="Reset to 100 % (Ctrl+0)" onClick={() => setZoom(1)}>
				{Math.round(z * 100)}%
			</button>
			<button title="Bigger text (Ctrl+Plus)" aria-label="Bigger text" onClick={() => stepZoom(1)}>
				A+
			</button>
		</div>
	);
}
