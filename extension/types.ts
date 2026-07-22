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

/**
 * Tracked checklist (Codex `update_plan` model).
 *
 * The model owns the full list and rewrites it on every update (it never
 * patches a single step). Statuses flip as work proceeds; at most one step
 * may be `in_progress` at a time. This is *active execution state*, not UI
 * decoration — it is what gets "checked by the run" and what prevents the
 * agent from drifting off the objective.
 */
export type StepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
	/** Short, verifiable description of this deliverable. */
	step: string;
	status: StepStatus;
}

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

	/**
	 * Tracked checklist maintained by the model via the `update_goal_plan` tool.
	 * Empty until the model decomposes the objective (it is told to do this as
	 * its first action on a fresh goal). May be absent on legacy snapshots; the
	 * loader normalizes missing → [].
	 */
	plan: PlanStep[];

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
	/** Hard cap on plan steps. The prompt asks for 3–7; this is the ceiling. */
	maxPlanSteps: 12,
	/** Max length of a single plan step description. */
	maxStepLength: 200,
} as const;

export function nowSeconds(): number {
	return Math.trunc(Date.now() / 1000);
}
