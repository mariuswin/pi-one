/**
 * UI zoom. All sizes in styles.css are rem, so setting the root's --ui-zoom scales text and layout
 * together (tables, editor and chat reflow instead of being cut). The value is stored by hubd in
 * ~/.pi/hub/gui.json; localStorage only avoids a flash at the old size while that loads (it is per
 * origin, and the origin changes with hubd's port).
 */
import { useEffect, useState } from "react";
import { api } from "./api";

export const ZOOM_STEPS = [0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2, 2.25, 2.5];
const LOCAL = "pi-one-zoom";

let current = 1;
const listeners = new Set<(z: number) => void>();

function apply(z: number): void {
	current = z;
	document.documentElement.style.setProperty("--ui-zoom", String(z));
	for (const l of listeners) l(z);
}

export const uiZoom = () => current;

export function onZoom(fn: (z: number) => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
export function setZoom(z: number): void {
	const v = Math.min(ZOOM_STEPS[ZOOM_STEPS.length - 1]!, Math.max(ZOOM_STEPS[0]!, Math.round(z * 100) / 100));
	apply(v);
	try {
		localStorage.setItem(LOCAL, String(v));
	} catch {
		// storage off
	}
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => void api.saveSettings({ zoom: v }).catch(() => undefined), 300);
}

export function stepZoom(dir: 1 | -1): void {
	const i = ZOOM_STEPS.findIndex((s) => s >= current - 0.001);
	const at = i === -1 ? ZOOM_STEPS.length - 1 : i;
	const exact = Math.abs(ZOOM_STEPS[at]! - current) < 0.001;
	const next = dir > 0 ? (exact ? at + 1 : at) : at - 1;
	setZoom(ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, next))]!);
}

/** Loads the saved zoom and installs Ctrl/Cmd + Plus, Minus and 0 (also over the editor). */
export function initZoom(): void {
	try {
		const local = Number(localStorage.getItem(LOCAL));
		if (local > 0) apply(local);
	} catch {
		// storage off
	}
	void api
		.settings()
		.then((s) => {
			if (s.zoom > 0 && s.zoom !== current) apply(s.zoom);
		})
		.catch(() => undefined);
	window.addEventListener(
		"keydown",
		(e) => {
			if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
			if (e.key === "+" || e.key === "=" || e.code === "NumpadAdd") stepZoom(1);
			else if (e.key === "-" || e.code === "NumpadSubtract") stepZoom(-1);
			else if (e.key === "0" || e.code === "Numpad0") setZoom(1);
			else return;
			e.preventDefault();
			e.stopPropagation();
		},
		{ capture: true },
	);
}

export function useZoom(): number {
	const [z, setZ] = useState(current);
	useEffect(() => onZoom(setZ), []);
	return z;
}
