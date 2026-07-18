/**
 * Stall detection.
 *
 * Autonomous loops fail in two characteristic ways:
 *
 *  1. repeat — the model runs the same tools with the same arguments and gets
 *     the same results back (e.g. edit → test → fail, forever).
 *  2. idle   — the model stops calling tools and just talks (usually it
 *     believes the goal is done but forgot update_goal, or it is silently
 *     blocked).
 *
 * Each agent run is fingerprinted; the loop compares the latest fingerprint
 * against the previous one. Matching fingerprints (or two consecutive
 * tool-less runs) raise a stall signal. Progress resets the warning counter.
 */

import { createHash } from "node:crypto";
import type { GoalState, RunFingerprint } from "./types.ts";

export interface RecordedCall {
	name: string;
	args: unknown;
}

export interface StallSignal {
	kind: "repeat" | "idle";
	reason: string;
}

function hash(input: string): string {
	return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

/** JSON.stringify with object keys sorted, so argument order is stable. */
function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

/** Fingerprint one agent run from its recorded tool calls and outputs. */
export function fingerprintRun(calls: RecordedCall[], outputs: string[]): RunFingerprint {
	const callKeys = calls.map((c) => `${c.name}:${hash(stableStringify(c.args))}`).sort();
	return {
		callsHash: hash(callKeys.join("|")),
		outputsHash: hash(outputs.join("\n")),
		toolCount: calls.length,
	};
}

/**
 * Push a fingerprint onto the goal's sliding window. Returns true when this
 * fingerprint represents progress (differs from the previous run), which the
 * caller uses to reset the stall-warning counter.
 */
export function pushFingerprint(goal: GoalState, fp: RunFingerprint, windowSize: number): boolean {
	const prev = goal.fingerprints[goal.fingerprints.length - 1];
	goal.fingerprints.push(fp);
	while (goal.fingerprints.length > windowSize) goal.fingerprints.shift();
	if (!prev) return true;
	return prev.callsHash !== fp.callsHash || prev.outputsHash !== fp.outputsHash;
}

/** Inspect the two most recent runs and decide whether the goal is stalling. */
export function detectStall(goal: GoalState): StallSignal | null {
	const fps = goal.fingerprints;
	if (fps.length < 2) return null;
	const last = fps[fps.length - 1];
	const prev = fps[fps.length - 2];

	if (last.toolCount === 0 && prev.toolCount === 0) {
		return {
			kind: "idle",
			reason: "two consecutive agent runs made no tool calls",
		};
	}
	if (last.toolCount > 0 && last.callsHash === prev.callsHash && last.outputsHash === prev.outputsHash) {
		return {
			kind: "repeat",
			reason: "identical tool calls produced identical results twice in a row",
		};
	}
	return null;
}
