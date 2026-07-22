/**
 * Persistence — branch-aware snapshots + file mirror.
 *
 * Primary store: custom session entries (pi.appendEntry(ENTRY_TYPE, goal)).
 * Because entries live in the session tree, snapshots follow the branch:
 * /tree navigation or /fork sees the goal state that was current at that
 * point in history. Reconstruction scans the current branch and takes the
 * newest snapshot.
 *
 * Fallback store: a JSON mirror on disk. Compaction may fold custom entries,
 * and sessions started fresh (or after a crash) can predate the last
 * snapshot. On session_start the newer of (branch snapshot, file mirror)
 * wins. On session_tree the branch alone decides — navigating to a point
 * before the goal existed must not resurrect it from disk.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ENTRY_TYPE, type GoalState, type PlanStep } from "./types.ts";

/** Latest goal snapshot on the current branch, or null. */
export function latestOnBranch(ctx: ExtensionContext): GoalState | null {
	let found: GoalState | null = null;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
			const data = (entry as { data?: unknown }).data;
			if (isGoalState(data)) found = data;
		}
	}
	return found;
}

function agentDir(): string {
	return process.env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");
}

function cwdKey(cwd: string): string {
	return createHash("sha256").update(cwd).digest("hex").slice(0, 24);
}

function mirrorPath(ctx: ExtensionContext): string {
	const sessionFile = ctx.sessionManager.getSessionFile();
	const baseDir =
		sessionFile === undefined
			? join(agentDir(), "extensions", "goal", "no-session", cwdKey(ctx.cwd))
			: join(ctx.sessionManager.getSessionDir(), "extensions", "goal");
	return join(baseDir, `${encodeURIComponent(ctx.sessionManager.getSessionId())}.json`);
}

/** Read the on-disk mirror, or null when missing/corrupt. */
export async function readMirror(ctx: ExtensionContext): Promise<GoalState | null> {
	try {
		const raw = await readFile(mirrorPath(ctx), "utf8");
		const parsed: unknown = JSON.parse(raw);
		return isGoalState(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** Write the on-disk mirror (best-effort; never throws). */
export async function writeMirror(ctx: ExtensionContext, goal: GoalState | null): Promise<void> {
	try {
		const path = mirrorPath(ctx);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, `${JSON.stringify(goal, null, 2)}\n`, "utf8");
	} catch {
		// Mirror is a convenience; the branch entries are the source of truth.
	}
}

/** Structural validation for snapshots coming back from storage. */
export function isGoalState(value: unknown): value is GoalState {
	if (typeof value !== "object" || value === null) return false;
	const g = value as Record<string, unknown>;
	return (
		typeof g.id === "string" &&
		typeof g.objective === "string" &&
		(g.status === "active" || g.status === "paused" || g.status === "budget_limited" || g.status === "complete") &&
		typeof g.runs === "number" &&
		typeof g.tokensUsed === "number" &&
		typeof g.continuations === "number" &&
		typeof g.maxContinuations === "number" &&
		(g.tokenBudget === null || typeof g.tokenBudget === "number") &&
		Array.isArray(g.fingerprints) &&
		typeof g.createdAt === "number" &&
		typeof g.updatedAt === "number"
	);
}

/**
 * Normalize a reconstructed snapshot: backfill the `plan` field (absent on
 * snapshots from before the tracked-checklist feature) and drop malformed
 * plan entries so a corrupt mirror can't crash the renderer.
 */
export function normalizeGoalState(goal: GoalState): GoalState {
	if (!Array.isArray(goal.plan)) goal.plan = [];
	goal.plan = goal.plan.filter(isValidStep).map((s) => ({
		step: typeof s.step === "string" ? s.step : String(s.step),
		status: s.status,
	}));
	return goal;
}

function isValidStep(value: unknown): value is PlanStep {
	if (typeof value !== "object" || value === null) return false;
	const s = value as Record<string, unknown>;
	return (
		typeof s.step === "string" &&
		(s.status === "pending" || s.status === "in_progress" || s.status === "completed")
	);
}

/**
 * Reconstruct goal state. On session start the newest of branch/file wins;
 * on tree navigation only the branch is consulted (allowFileFallback=false).
 */
export async function reconstructGoal(
	ctx: ExtensionContext,
	opts: { allowFileFallback: boolean },
): Promise<GoalState | null> {
	const onBranch = latestOnBranch(ctx);
	if (!opts.allowFileFallback) return onBranch ? normalizeGoalState(onBranch) : null;
	const onDisk = await readMirror(ctx);
	const winner =
		onBranch && onDisk ? (onBranch.updatedAt >= onDisk.updatedAt ? onBranch : onDisk) : onBranch ?? onDisk;
	return winner ? normalizeGoalState(winner) : null;
}
