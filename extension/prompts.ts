/**
 * Prompt layer.
 *
 * Two layers with different lifetimes:
 *
 *  - buildSystemBlock() is appended to the system prompt on every
 *    before_agent_start while a goal is active. It is the persistent layer:
 *    it survives compaction and carries the full operating protocol.
 *
 *  - Nudge prompts (continuation / budget / anti-stall) are hidden steering
 *    messages queued at agent_end to drive the loop. They carry the per-turn
 *    audit protocol. They may be folded by compaction — fine; the system
 *    block re-anchors the model.
 *
 *  - Kickoff/resume user messages are SHORT and visible: when the user types
 *    /goal <objective>, the input handler transforms it into a real prompt
 *    (so the run — and the whole loop — lives inside pi's normal prompt
 *    pipeline in every mode, including print). The heavy protocol stays in
 *    the system block, keeping the transcript clean.
 */

import type { GoalState } from "./types.ts";
import { DEFAULTS } from "./types.ts";

export function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return `${n}`;
}

export function fmtDuration(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const m = Math.floor(seconds / 60);
	const s = seconds % 60;
	if (m < 60) return s > 0 ? `${m}m${s}s` : `${m}m`;
	const h = Math.floor(m / 60);
	return `${h}h${m % 60}m`;
}

/** One-line progress summary shared by all prompts and the status bar. */
export function progressLine(goal: GoalState): string {
	const budget = goal.tokenBudget !== null ? `/${fmtTokens(goal.tokenBudget)}` : "";
	const plan = planProgressLine(goal);
	return (
		`${plan} · run ${goal.runs} · continuation ${goal.continuations}/${goal.maxContinuations} · ` +
		`${fmtTokens(goal.tokensUsed)}${budget} tokens · ${fmtDuration(goal.timeUsedSeconds)} elapsed`
	);
}

/** Counters over the tracked checklist. */
export function planCounts(goal: GoalState): { total: number; done: number; inProgress: number; pending: number } {
	let done = 0;
	let inProgress = 0;
	let pending = 0;
	for (const s of goal.plan) {
		if (s.status === "completed") done++;
		else if (s.status === "in_progress") inProgress++;
		else pending++;
	}
	return { total: goal.plan.length, done, inProgress, pending };
}

/** Compact plan summary, e.g. "plan 2/5". Empty string when no plan yet. */
export function planProgressLine(goal: GoalState): string {
	if (goal.plan.length === 0) return "plan: not yet decomposed";
	const { done, total } = planCounts(goal);
	return `plan ${done}/${total}`;
}

/**
 * Render the checklist with checkbox glyphs (Codex-style). Returns a header
 * line + one indented bullet per step. The header is omitted ("") only when
 * the plan is empty, so callers can always splice the result into a prompt.
 */
export function renderPlan(goal: GoalState): string {
	if (goal.plan.length === 0) return "";
	const { done, total } = planCounts(goal);
	const lines = [`Plan (${done}/${total} done):`];
	for (const s of goal.plan) {
		const box = s.status === "completed" ? "[x]" : s.status === "in_progress" ? "[~]" : "[ ]";
		lines.push(`  ${box} ${s.step}`);
	}
	return lines.join("\n");
}

/** Persistent system-prompt block injected while a goal is active. */
export function buildSystemBlock(goal: GoalState): string {
	const planBlock = renderPlan(goal);
	return [
		"## Active Goal (goal extension)",
		`Objective: ${goal.objective}`,
		`Progress: ${progressLine(goal)}`,
		planBlock ? `\n${planBlock}` : "\nPlan: not yet decomposed — your FIRST action must be update_goal_plan.",
		"",
		"You are pursuing this goal autonomously across turns. Protocol:",
		"1. FIRST decompose the objective into a verifiable checklist of 3–7 concrete steps by calling update_goal_plan. Do this before any other work. Each step must be independently verifiable (a test that passes, a file that exists, output you can check).",
		"2. Work one step at a time: call update_goal_plan to mark exactly ONE step `in_progress` (at most one at a time), do the work with your tools, verify it, then mark it `completed` and the next one `in_progress`.",
		"3. Keep update_goal_plan in sync with reality as you learn — add, split, drop, or reorder steps whenever the plan should change, but never let the stored plan lag behind what you've actually done.",
		"4. When you receive a goal-continuation message, read the checklist it shows: advance the in_progress step, start the next pending step, or — if every step is `completed` — finish.",
		"5. Call update_goal({status: \"complete\"}) ONLY when the objective is fully achieved AND verified. It will be REFUSED while any step is still `pending` or `in_progress` — resolve or drop those steps first. Never declare completion in prose alone.",
		"6. If blocked by something only the user can resolve, reply with a line starting `BLOCKED: <reason>` and make no tool calls. The goal auto-pauses and waits for the user.",
	].join("\n");
}

/**
 * Short VISIBLE kickoff — the /goal <objective> input is transformed into
 * this user message so the run starts inside pi's normal prompt pipeline.
 */
export function buildKickoffUserMessage(goal: GoalState): string {
	return [
		`[Goal set — work autonomously until verifiably complete]`,
		`Objective: ${goal.objective}`,
		`Your first action MUST be update_goal_plan: decompose this objective into a checklist of 3–7 verifiable steps, then execute them one at a time, marking each in_progress → completed. When every step is completed and verified, call update_goal({status: "complete"}).`,
	].join("\n");
}

/** Short VISIBLE resume message (/goal resume, /goal start). */
export function buildResumeUserMessage(goal: GoalState): string {
	return [
		`[Goal resumed — continue working autonomously]`,
		`Objective: ${goal.objective}`,
		`Progress so far: ${progressLine(goal)}.`,
		goal.plan.length === 0
			? "No checklist yet — your first action MUST be update_goal_plan to decompose the objective."
			: "Re-orient briefly (git status, test run, relevant files), then continue the in_progress step (or start the next pending one) on the checklist. If every step is completed and verified, call update_goal({status: \"complete\"}).",
	].join("\n");
}

/** Hidden per-turn continuation nudge (Codex continuation.md equivalent). */
export function buildContinuationPrompt(goal: GoalState): string {
	const planBlock = renderPlan(goal);
	return [
		`GOAL CONTINUATION — ${goal.objective}`,
		"",
		`Progress: ${progressLine(goal)}`,
		"",
		planBlock
			? `${planBlock}\n`
			: "No checklist yet — call update_goal_plan to decompose the objective before doing anything else.\n",
		"Continue working with tools. Decide from the checklist above:",
		"- If a step is `in_progress` → finish and verify it, then mark it `completed`.",
		"- If no step is `in_progress` → mark the next `pending` step `in_progress` and start it.",
		"- If EVERY step is `completed` and verified → call update_goal({status: \"complete\"}) NOW. Do not just describe completion.",
		"- If blocked on the user → reply `BLOCKED: <reason>` with no tool calls.",
		"Keep update_goal_plan in sync every time a step's status changes.",
	].join("\n");
}

/** One-shot hidden warning at ~90% of the token budget (Codex budget_limit.md). */
export function buildBudgetPrompt(goal: GoalState): string {
	const remaining = goal.tokenBudget !== null ? Math.max(0, goal.tokenBudget - goal.tokensUsed) : 0;
	return [
		"GOAL BUDGET WARNING — wrap up now.",
		"",
		`Approximately ${fmtTokens(remaining)} tokens remain of the ${fmtTokens(goal.tokenBudget ?? 0)} budget. The goal will auto-pause when the budget is exhausted.`,
		"",
		"Choose exactly one exit:",
		"1. If the objective is verifiably done → mark any remaining steps `completed` via update_goal_plan, then call update_goal({status: \"complete\"}).",
		"2. Otherwise → finish your current step, update_goal_plan to reflect reality, then write a concise progress summary (what is done, what remains, recommended next step) as your final message. The goal will pause at the budget wall and the user can resume it later.",
		"",
		`Progress: ${progressLine(goal)}`,
	].join("\n");
}

/** Hidden anti-stall nudge. One more stall after this auto-pauses the goal. */
export function buildAntiStallPrompt(goal: GoalState, stallReason: string): string {
	return [
		"GOAL STALL DETECTED — change strategy.",
		"",
		`Why: ${stallReason}.`,
		"",
		"Stop and think before acting:",
		"1. State in ONE sentence why repeating the previous approach cannot work.",
		"2. Re-plan: call update_goal_plan to revise the checklist if the current steps can't make progress, then take a MATERIALLY different approach (different files, different commands, different hypothesis).",
		"",
		"Exits:",
		"- Goal actually achieved → mark steps `completed` via update_goal_plan, then call update_goal({status: \"complete\"}).",
		"- Truly blocked on the user → reply `BLOCKED: <reason>` with no tool calls.",
		`- One more stall will auto-pause the goal. (${goal.stallWarnings}/${DEFAULTS.maxStallWarnings} stall warnings)`,
	].join("\n");
}
