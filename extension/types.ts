/**
 * Goal Extension — shared types and tuning constants.
 *
 * State machine (Codex-compatible):
 *
 *                create_goal / /goal <objective>
 *                     │
 *                     ▼
 *   ┌────────────► active ──────────────────────┐
 *   │             │  │            │             │
 *   │   /goal     │  │ budget     │ max contin. │ update_goal
 *   │   pause     │  │ exhausted  │ / stalled   │ (complete)
 *   │             ▼  ▼            ▼             ▼
 *   │           paused      budget_limited   complete
 *   └─────────────┘
 *        /goal resume
 *
 * The model can ONLY complete a goal (update_goal). Pause/resume/clear are
 * user- or system-controlled. "stalled" and "max continuations" surface as
 * status "paused" with an explanatory stopReason.
 */

export type GoalStatus = "active" | "paused" | "budget_limited" | "complete";

/** One agent run, fingerprinted for stall detection. */
export interface RunFingerprint {
	/** Hash of the sorted set of tool calls (name + args) made in the run. */
	callsHash: string;
	/** Hash of the concatenated tool outputs produced in the run. */
	outputsHash: string;
	/** Number of tool calls in the run. */
	toolCount: number;
}

export interface GoalState {
	id: string;
	objective: string;
	status: GoalStatus;
	/** Why the goal left "active" (user pause, budget wall, stall, blocked, ...). */
	stopReason?: string;

	/** Hard token budget (input+output). null = unlimited. */
	tokenBudget: number | null;
	/** Hard cap on autonomous continuation turns. */
	maxContinuations: number;
	/** Continuation nudges sent so far. */
	continuations: number;

	/** Agent runs accounted while the goal was active. */
	runs: number;
	/** input + output tokens spent on the goal. */
	tokensUsed: number;
	/** cacheRead + cacheWrite tokens (informational). */
	cacheTokens: number;
	timeUsedSeconds: number;

	/** The 90% budget wrap-up warning has been delivered. */
	budgetWarned: boolean;
	/** Consecutive stall nudges delivered without progress. */
	stallWarnings: number;
	/** Sliding window of recent run fingerprints (newest last). */
	fingerprints: RunFingerprint[];

	createdAt: number; // epoch seconds
	updatedAt: number;
	completedAt?: number;
}

/** Custom session entry type holding branch-aware state snapshots. */
export const ENTRY_TYPE = "goal-state";

/** Hidden steering message type injected to drive the loop. */
export const NUDGE_TYPE = "goal-continuation";

/** Tuning knobs. Edit here, or override per goal via /goal flags. */
export const DEFAULTS = {
	/** Default cap on autonomous continuations per goal. */
	maxContinuations: 25,
	/** Fraction of the token budget at which the wrap-up warning fires. */
	warnFraction: 0.9,
	/** Consecutive stall nudges tolerated before auto-pausing. */
	maxStallWarnings: 2,
	/** Number of run fingerprints retained for stall detection. */
	fingerprintWindow: 8,
} as const;

export function nowSeconds(): number {
	return Math.trunc(Date.now() / 1000);
}
