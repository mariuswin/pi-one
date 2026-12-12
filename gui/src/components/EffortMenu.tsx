import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * Effort (thinking level) as a composer pill with a small menu, in the manner of Open WebUI's
 * composer controls. The menu opens above the pill and is portaled to <body> with fixed
 * positioning, so the composer dock's overflow does not clip it. Keyboard: Enter/Space/↓/↑ open,
 * ↑/↓/Home/End move, Enter/Space pick, Escape or Tab close; a click outside closes.
 */
export function EffortMenu({ value, levels, title, onOpen, onPick }: { value: string | null; levels: readonly string[]; title: string; onOpen?: () => void; onPick: (level: string | null) => void }) {
	const [open, setOpen] = useState(false);
	const [pos, setPos] = useState<{ left: number; bottom: number; maxHeight: number }>();
	const pill = useRef<HTMLButtonElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	// "" stands for the class default (no level in models.json).
	const options = ["", ...levels];
	const current = value ?? "";

	const place = () => {
		const r = pill.current?.getBoundingClientRect();
		if (r) setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 220)), bottom: window.innerHeight - r.top + 6, maxHeight: Math.max(120, r.top - 12) });
	};
	const show = () => {
		place();
		onOpen?.();
		setOpen(true);
	};
	const close = (refocus = true) => {
		setOpen(false);
		if (refocus) pill.current?.focus();
	};

	// Focus the selected item when the menu opens.
	useLayoutEffect(() => {
		if (!open) return;
		const items = menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]");
		const i = Math.max(0, options.indexOf(current));
		items?.[i]?.focus();
	}, [open]);

	useEffect(() => {
		if (!open) return;
		const outside = (e: MouseEvent) => {
			const t = e.target as Node;
			if (!menu.current?.contains(t) && !pill.current?.contains(t)) close(false);
		};
		const away = () => close(false);
		document.addEventListener("mousedown", outside);
		window.addEventListener("resize", away);
		window.addEventListener("blur", away);
		return () => {
			document.removeEventListener("mousedown", outside);
			window.removeEventListener("resize", away);
			window.removeEventListener("blur", away);
		};
	}, [open]);

	const pick = (v: string) => {
		close();
		if (v !== current) onPick(v || null);
	};

	const onPillKey = (e: KeyboardEvent) => {
		if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
			e.preventDefault();
			show();
		}
	};

	const onMenuKey = (e: KeyboardEvent) => {
		const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]") ?? [])];
		const i = items.indexOf(document.activeElement as HTMLButtonElement);
		const go = (n: number) => {
			e.preventDefault();
			items[(n + items.length) % items.length]?.focus();
		};
		if (e.key === "ArrowDown") go(i + 1);
		else if (e.key === "ArrowUp") go(i - 1);
		else if (e.key === "Home") go(0);
		else if (e.key === "End") go(items.length - 1);
		else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			close();
		} else if (e.key === "Tab") close(false);
	};

	const label = current || "default";
	return (
		<>
			<button
				ref={pill}
				type="button"
				className={`effort-pill${open ? " open" : ""}${current ? " set" : ""}`}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={`Effort: ${label}`}
				title={title}
				onClick={() => (open ? close() : show())}
				onKeyDown={onPillKey}
			>
				<BulbIcon />
				<span className="effort-pill-label">{label}</span>
				<ChevronIcon />
			</button>
			{open &&
				pos &&
				createPortal(
					<div ref={menu} className="effort-menu" role="menu" aria-label="Effort" style={{ left: pos.left, bottom: pos.bottom, maxHeight: pos.maxHeight }} onKeyDown={onMenuKey}>
						<div className="effort-menu-head">Effort</div>
						{options.map((o) => (
							<button key={o || "default"} type="button" role="menuitemradio" aria-checked={o === current} className={`effort-item${o === current ? " selected" : ""}`} onClick={() => pick(o)}>
								<span>{o || "default"}</span>
								{o === current && <CheckIcon />}
							</button>
						))}
					</div>,
					document.body,
				)}
		</>
	);
}

const svg = { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

function BulbIcon() {
	return (
		<svg {...svg} className="effort-icon">
			<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2V16h5v-.2c.1-.8.5-1.5 1.1-2A6 6 0 0 0 12 3z" />
		</svg>
	);
}

function ChevronIcon() {
	return (
		<svg {...svg} width={12} height={12} className="effort-chevron">
			<path d="m6 9 6 6 6-6" />
		</svg>
	);
}

function CheckIcon() {
	return (
		<svg {...svg} className="effort-check">
			<path d="m5 12 5 5 9-10" />
		</svg>
	);
}
