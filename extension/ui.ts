/**
 * UI layer — footer status line, transcript entry renderer, and formatting.
 *
 * Every state snapshot is also appended as a custom session entry, so the
 * transcript shows a compact one-line progress trail (expandable for the
 * full objective). The footer shows live goal progress while active.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { fmtDuration, fmtTokens, progressLine } from "./prompts.ts";
import type { GoalState } from "./types.ts";

const STATUS_KEY = "goal";

/** Footer status text, e.g. "⚑ goal: active · cont 2/25 · 12.4k/100k tok". */
export function statusText(goal: GoalState): string {
	const budget = goal.tokenBudget !== null ? `/${fmtTokens(goal.tokenBudget)}` : "";
	return `⚑ goal: ${goal.status} · cont ${goal.continuations}/${goal.maxContinuations} · ${fmtTokens(goal.tokensUsed)}${budget} tok`;
}

/** Refresh the footer status bar (no-op without a UI). */
export function refreshStatus(ctx: ExtensionContext, goal: GoalState | null): void {
	if (!ctx.hasUI) return;
	if (!goal || goal.status === "complete") {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		return;
	}
	const theme = ctx.ui.theme;
	const colored =
		goal.status === "active"
			? theme.fg("accent", statusText(goal))
			: goal.status === "paused"
				? theme.fg("warning", statusText(goal))
				: theme.fg("error", statusText(goal));
	ctx.ui.setStatus(STATUS_KEY, colored);
}

/** Full multi-line rendering for /goal status and tool results. */
export function formatGoal(goal: GoalState): string {
	const lines = [
		`Status:    ${goal.status}${goal.stopReason ? ` (${goal.stopReason})` : ""}`,
		`Objective: ${goal.objective}`,
		`Progress:  ${progressLine(goal)}`,
	];
	if (goal.cacheTokens > 0) lines.push(`Cache:     ${fmtTokens(goal.cacheTokens)} cache tokens`);
	if (goal.budgetWarned) lines.push("Budget:    wrap-up warning already delivered");
	if (goal.stallWarnings > 0) lines.push(`Stalls:    ${goal.stallWarnings} stall warning(s)`);
	if (goal.completedAt) lines.push(`Completed: ${new Date(goal.completedAt * 1000).toLocaleString()}`);
	return lines.join("\n");
}

/** Completion report the model is instructed to relay to the user. */
export function completionReport(goal: GoalState): string {
	const budget = goal.tokenBudget !== null ? ` of ${fmtTokens(goal.tokenBudget)} budget` : " (no budget set)";
	return (
		`Goal achieved. Report final usage to the user: ` +
		`${fmtTokens(goal.tokensUsed)} tokens used${budget}; ` +
		`${goal.runs} runs, ${goal.continuations} continuations; ` +
		`${fmtDuration(goal.timeUsedSeconds)} elapsed.`
	);
}

/** Register the transcript renderer for goal-state snapshot entries. */
export function registerGoalEntryRenderer(pi: import("@earendil-works/pi-coding-agent").ExtensionAPI): void {
	pi.registerEntryRenderer<GoalState>("goal-state", (entry, { expanded }, theme) => {
		const goal = entry.data;
		if (!goal || typeof goal.objective !== "string") {
			return new Text(theme.fg("dim", "⚑ goal: (invalid snapshot)"), 0, 0);
		}

		const statusColor =
			goal.status === "active" ? "accent" : goal.status === "complete" ? "success" : goal.status === "paused" ? "warning" : "error";

		let text =
			theme.fg("accent", "⚑ goal: ") +
			theme.fg(statusColor as never, goal.status) +
			theme.fg("dim", ` · ${progressLine(goal)}`);

		if (expanded) {
			text += `\n${theme.fg("muted", goal.objective)}`;
			if (goal.stopReason) text += `\n${theme.fg("dim", `reason: ${goal.stopReason}`)}`;
		}
		return new Text(text, 0, 0);
	});
}
