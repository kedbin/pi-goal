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
	return (
		`run ${goal.runs} · continuation ${goal.continuations}/${goal.maxContinuations} · ` +
		`${fmtTokens(goal.tokensUsed)}${budget} tokens · ${fmtDuration(goal.timeUsedSeconds)} elapsed`
	);
}

/** Persistent system-prompt block injected while a goal is active. */
export function buildSystemBlock(goal: GoalState): string {
	return [
		"## Active Goal (goal extension)",
		`Objective: ${goal.objective}`,
		`Progress: ${progressLine(goal)}`,
		"",
		"You are pursuing this goal autonomously across turns. Protocol:",
		"1. Work item by item. If you have not already, decompose the objective into a checklist of 3–7 verifiable deliverables.",
		"2. Verify each deliverable with tools (run tests, re-read files, inspect output) before counting it done.",
		"3. When you receive a goal-continuation message, treat it as your current task and keep working.",
		"4. When the objective is fully achieved AND verified, call update_goal({status: \"complete\"}). Never declare completion in prose alone.",
		"5. If blocked by something only the user can resolve, reply with a line starting `BLOCKED: <reason>` and make no tool calls. The goal auto-pauses and waits for the user.",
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
		`Follow the active-goal protocol in your system prompt: decompose into a checklist, execute with tools, verify, then call update_goal({status: "complete"}).`,
	].join("\n");
}

/** Short VISIBLE resume message (/goal resume, /goal start). */
export function buildResumeUserMessage(goal: GoalState): string {
	return [
		`[Goal resumed — continue working autonomously]`,
		`Objective: ${goal.objective}`,
		`Progress so far: ${progressLine(goal)}. Re-orient briefly (git status, test run, relevant files), then continue. Follow the active-goal protocol in your system prompt.`,
	].join("\n");
}

/** Hidden per-turn continuation nudge (Codex continuation.md equivalent). */
export function buildContinuationPrompt(goal: GoalState): string {
	return [
		`GOAL CONTINUATION — ${goal.objective}`,
		"",
		`Progress: ${progressLine(goal)}`,
		"",
		"Audit yourself before acting:",
		"1. What is verifiably done so far?",
		"2. What remains?",
		"3. Is anything blocked?",
		"",
		"Then continue working with tools.",
		"- If everything is verifiably done → call update_goal({status: \"complete\"}) NOW. Do not just describe completion.",
		"- If blocked on the user → reply `BLOCKED: <reason>` with no tool calls.",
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
		"1. If the objective is verifiably done → call update_goal({status: \"complete\"}).",
		"2. Otherwise → finish your current verification step, then write a concise progress summary (what is done, what remains, recommended next step) as your final message. The goal will pause at the budget wall and the user can resume it later.",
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
		"2. Then take a MATERIALLY different approach (different files, different commands, different hypothesis).",
		"",
		"Exits:",
		"- Goal actually achieved → call update_goal({status: \"complete\"}).",
		"- Truly blocked on the user → reply `BLOCKED: <reason>` with no tool calls.",
		`- One more stall will auto-pause the goal. (${goal.stallWarnings}/${DEFAULTS.maxStallWarnings} stall warnings)`,
	].join("\n");
}
