/** The Claude Code job list, as the hub last sent it (hubd replays it to pages that connect later). */
import { useEffect, useState } from "react";
import { api, type JobInfo, onServer } from "./api";

let jobs: JobInfo[] = [];
const subs = new Set<(j: JobInfo[]) => void>();
let attached = false;

function attach() {
	if (attached) return;
	attached = true;
	onServer((m) => {
		if (m.type === "pi_exit") jobs = [];
		else if (m.type === "gui" && m.event.type === "jobs") jobs = m.event.jobs;
		else return;
		for (const s of subs) s(jobs);
	});
}

// Listen from the start: hubd sends the current list right after the socket opens.
attach();

export function useJobs(): JobInfo[] {
	const [list, setList] = useState(jobs);
	useEffect(() => {
		subs.add(setList);
		setList(jobs);
		return () => {
			subs.delete(setList);
		};
	}, []);
	return list;
}

export const isActive = (j: JobInfo) => j.state === "queued" || j.state === "running";

/** One short status for a job: "running", "queued after cc-2", "waiting for a slot", "done". */
export function jobStatus(j: JobInfo): string {
	if (j.state === "queued") return j.after.length ? `queued after ${j.after.at(-1)}` : "waiting for a free slot";
	if (j.state === "aborted") return j.abortedBy === "user" ? "cancelled" : "aborted";
	return j.state;
}

export const cancelJob = (id: string) => api.command(`/claude-abort ${id}`);
