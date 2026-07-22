/**
 * GoalRuntime — state, transitions, accounting, and the continuation loop.
 *
 * Loop mechanics (v2 — the pi-native way):
 *
 *  Initiation: the `input` event transforms `/goal <objective>` into a real
 *  prompt. The goal run — and therefore the entire loop — lives inside pi's
 *  normal prompt() pipeline in every mode (interactive, rpc, print, json).
 *
 *  Continuation: at `agent_end` the runtime queues a hidden message with
 *  deliverAs "followUp". Pi core explicitly supports this: "The agent loop
 *  drains both queues before emitting agent_end. Any messages here were
 *  queued by agent_end extension handlers and need a continuation." The
 *  queued message makes AgentSession call agent.continue(), extending the
 *  current run in place. No floating runs, no teardown races.
 *
 *  Stop conditions evaluated per agent_end, in order:
 *    goal missing/inactive ............... return
 *    run aborted or errored .............. return (respect the user / failures)
 *    model said BLOCKED: ................. pause with reason
 *    user has queued messages ............ return (user drives the next cycle)
 *    continuation cap reached ............ pause with reason
 *    token budget exhausted .............. transition to budget_limited
 *    ≥90% budget, not yet warned ......... one graceful wrap-up cycle
 *    stall detected ...................... anti-stall nudge (capped, then pause)
 *    otherwise ........................... hidden continuation nudge
 *
 *  Model-facing surface is intentionally asymmetric (Codex-style): the model
 *  may create a goal (when explicitly asked) and complete it — pause, resume,
 *  clear and budget transitions belong to the user or the system.
 */

import { randomUUID } from "node:crypto";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { extractBlockedReason, hasAssistantMessage } from "./accounting.ts";
import { buildAntiStallPrompt, buildBudgetPrompt, buildContinuationPrompt, buildSystemBlock, planCounts } from "./prompts.ts";
import { reconstructGoal, writeMirror } from "./state.ts";
import { detectStall, fingerprintRun, pushFingerprint, type RecordedCall } from "./stall.ts";
import { completionReport, refreshStatus } from "./ui.ts";
import { DEFAULTS, ENTRY_TYPE, NUDGE_TYPE, type GoalState, type PlanStep, nowSeconds } from "./types.ts";

export interface GoalOptions {
	tokenBudget?: number | null;
	maxContinuations?: number | null;
}

/** stopReason values on which the loop must not continue. */
const HALT_STOP_REASONS = new Set(["aborted", "error"]);

export class GoalRuntime {
	goal: GoalState | null = null;

	private runStartedAt: number | null = null;
	private runCalls: RecordedCall[] = [];
	private runOutputs: string[] = [];
	private completedThisRun = false;
	private nudgedThisRun = false;
	private pendingBlocked: string | null = null;

	constructor(private pi: ExtensionAPI) {}

	// ------------------------------------------------------------------
	// Persistence & lifecycle
	// ------------------------------------------------------------------

	/** Rebuild state from the session branch (+ file mirror on fresh loads). */
	async reconstruct(ctx: ExtensionContext, opts: { allowFileFallback: boolean }): Promise<void> {
		this.goal = await reconstructGoal(ctx, opts);
		refreshStatus(ctx, this.goal);
	}

	/** Persist in-memory state. Snapshot entries make it branch-aware. */
	private persist(ctx: ExtensionContext, opts: { snapshot: boolean }): void {
		const g = this.goal;
		if (!g) {
			void writeMirror(ctx, null);
			refreshStatus(ctx, null);
			return;
		}
		g.updatedAt = nowSeconds();
		if (opts.snapshot) {
			// Deep copy: entries must not alias mutable in-memory state.
			this.pi.appendEntry(ENTRY_TYPE, JSON.parse(JSON.stringify(g)) as GoalState);
		}
		void writeMirror(ctx, g);
		refreshStatus(ctx, g);
	}

	/** Re-snapshot after compaction so the post-compact branch keeps state. */
	resnapshot(ctx: ExtensionContext): void {
		if (this.goal) this.persist(ctx, { snapshot: true });
	}

	/** Flush state on shutdown (covers aborted runs). */
	flush(ctx: ExtensionContext): void {
		this.runStartedAt = null;
		if (this.goal) this.persist(ctx, { snapshot: false });
	}

	// ------------------------------------------------------------------
	// System prompt injection (persistent goal awareness)
	// ------------------------------------------------------------------

	injectSystemPrompt(event: BeforeAgentStartEvent): BeforeAgentStartEventResult | undefined {
		const g = this.goal;
		if (!g || g.status !== "active") return undefined;
		return { systemPrompt: `${event.systemPrompt}\n\n${buildSystemBlock(g)}` };
	}

	// ------------------------------------------------------------------
	// Run tracking + accounting + the loop (all at agent_end)
	// ------------------------------------------------------------------

	beginRun(): void {
		this.runStartedAt = Date.now();
		this.runCalls = [];
		this.runOutputs = [];
		this.completedThisRun = false;
		this.nudgedThisRun = false;
	}

	recordCall(name: string, args: unknown): void {
		this.runCalls.push({ name, args });
	}

	recordOutput(result: unknown, isError: boolean): void {
		let text = "";
		if (typeof result === "object" && result !== null) {
			const content = (result as { content?: unknown }).content;
			if (Array.isArray(content)) {
				text = content
					.filter((p): p is { type: "text"; text: string } => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text")
					.map((p) => p.text)
					.join("\n");
			}
		}
		this.runOutputs.push(`${isError ? "ERROR:" : ""}${text.slice(0, 500)}`);
	}

	/**
	 * turn_end handler: near-live token accounting (Codex tracks usage via an
	 * event bus per turn; we do the same). Keeps counters current so a
	 * mid-cycle update_goal completion report is meaningful. Wall-clock and
	 * run counting stay at agent granularity.
	 */
	onTurnEnd(message: unknown, ctx: ExtensionContext): void {
		const g = this.goal;
		if (!g || (g.status !== "active" && !this.completedThisRun)) return;
		if (typeof message !== "object" || message === null) return;
		const usage = (message as { usage?: unknown }).usage;
		if (typeof usage !== "object" || usage === null) return;
		const u = usage as Record<string, unknown>;
		const num = (k: string) => {
			const v = u[k];
			return typeof v === "number" && Number.isFinite(v) ? v : 0;
		};
		g.tokensUsed += num("input") + num("output");
		g.cacheTokens += num("cacheRead") + num("cacheWrite");
		g.updatedAt = nowSeconds();
		void writeMirror(ctx, g);
		refreshStatus(ctx, g);

		// Mid-cycle budget enforcement (cycle-boundary checks alone let a long
		// cycle overshoot badly): soft steering warning at the warn fraction,
		// hard abort at the wall.
		if (g.status === "active" && g.tokenBudget !== null) {
			if (g.tokensUsed >= g.tokenBudget) {
				this.transition(ctx, "budget_limited", "token budget exhausted");
				this.notify(
					ctx,
					`Goal budget exhausted mid-cycle (${g.tokensUsed}/${g.tokenBudget} tokens). Run aborted.\nUse /goal resume to keep going anyway, or /goal clear.`,
					"warning",
				);
				ctx.abort();
				return;
			}
			if (!g.budgetWarned && g.tokensUsed >= g.tokenBudget * DEFAULTS.warnFraction) {
				g.budgetWarned = true;
				this.persist(ctx, { snapshot: true });
				// Steering delivers before the next LLM call — the model can wrap up.
				this.pi.sendMessage(
					{ customType: NUDGE_TYPE, content: buildBudgetPrompt(g), display: false },
					{ deliverAs: "steer" },
				);
			}
		}
	}

	/**
	 * agent_end handler: account the finished cycle, then decide whether the
	 * goal earns a continuation. Pi drains queued followUps after agent_end
	 * and calls agent.continue(), so a nudge here extends the run in place.
	 */
	async onAgentEnd(messages: AgentMessage[], ctx: ExtensionContext): Promise<void> {
		const g = this.goal;
		const elapsed = this.runStartedAt !== null ? Math.max(0, Math.round((Date.now() - this.runStartedAt) / 1000)) : 0;
		this.runStartedAt = null;

		const wasActive = g !== null && (g.status === "active" || this.completedThisRun);
		if (!g || !wasActive) {
			this.resetRunBuffers();
			return;
		}

		// ---- accounting (tokens already counted per turn; wall clock here) ----
		g.timeUsedSeconds += elapsed;
		g.runs += 1;

		if (g.status === "active") {
			const blocked = extractBlockedReason(messages);
			if (blocked) this.pendingBlocked = blocked;
		}

		if (hasAssistantMessage(messages)) {
			const fp = fingerprintRun(this.runCalls, this.runOutputs);
			const progressed = pushFingerprint(g, fp, DEFAULTS.fingerprintWindow);
			if (progressed) g.stallWarnings = 0;
		}
		this.resetRunBuffers();

		// ---- the loop ----
		if (g.status !== "active") {
			this.persist(ctx, { snapshot: false });
			// The goal was completed this cycle: deliver the exact final report
			// now that the last cycle's usage is fully accounted.
			if (this.completedThisRun && g.status === "complete") {
				this.notify(ctx, `✅ ${completionReport(g)}`, "info");
			}
			this.completedThisRun = false;
			return;
		}

		// Respect aborts and hard errors: never loop a failed/interrupted run.
		const stopReason = lastStopReason(messages);
		if (stopReason !== null && HALT_STOP_REASONS.has(stopReason)) {
			this.persist(ctx, { snapshot: false });
			return;
		}

		// Model declared itself blocked.
		if (this.pendingBlocked) {
			const reason = this.pendingBlocked;
			this.pendingBlocked = null;
			this.transition(ctx, "paused", `blocked — ${reason}`);
			this.notify(ctx, `Goal paused (blocked)\n${reason}`, "warning");
			return;
		}

		// The user queued a message — let them drive the next cycle.
		if (ctx.hasPendingMessages()) {
			this.persist(ctx, { snapshot: false });
			return;
		}

		// Hard stops.
		if (g.continuations >= g.maxContinuations) {
			this.transition(ctx, "paused", `continuation cap reached (${g.maxContinuations})`);
			this.notify(ctx, `Goal paused: continuation cap (${g.maxContinuations}) reached.\nUse /goal resume to keep going.`, "warning");
			return;
		}
		if (g.tokenBudget !== null && g.tokensUsed >= g.tokenBudget) {
			this.transition(ctx, "budget_limited", "token budget exhausted");
			this.notify(ctx, `Goal budget exhausted (${g.tokensUsed}/${g.tokenBudget} tokens).\nUse /goal resume to keep going anyway, or /goal clear.`, "warning");
			return;
		}

		// Graceful wrap-up: the 90% warning already fired (turn_end steer or a
		// prior cycle) but the wall isn't hit yet — keep the model in wrap-up
		// mode rather than sending a conflicting "continue working" nudge.
		if (g.tokenBudget !== null && g.budgetWarned) {
			g.continuations += 1;
			this.persist(ctx, { snapshot: true });
			this.nudge(buildBudgetPrompt(g));
			return;
		}

		// Stall detection.
		const stall = detectStall(g);
		if (stall) {
			g.stallWarnings += 1;
			if (g.stallWarnings >= DEFAULTS.maxStallWarnings) {
				this.transition(ctx, "paused", `stalled — ${stall.reason}`);
				this.notify(ctx, `Goal paused: stalled (${stall.reason}).\nReview the work, then /goal resume or /goal clear.`, "warning");
				return;
			}
			this.persist(ctx, { snapshot: true });
			this.nudge(buildAntiStallPrompt(g, stall.reason));
			return;
		}

		// Normal continuation.
		g.continuations += 1;
		this.persist(ctx, { snapshot: true });
		this.nudge(buildContinuationPrompt(g));
	}

	private resetRunBuffers(): void {
		this.runCalls = [];
		this.runOutputs = [];
	}

	// ------------------------------------------------------------------
	// Steering
	// ------------------------------------------------------------------

	/**
	 * Hidden follow-up message. At agent_end (agent still busy) this queues
	 * into the agent loop, which pi continues after agent_end. At idle (auto-
	 * kick on session resume in UI modes) triggerTurn starts the run.
	 */
	private nudge(content: string): void {
		if (this.nudgedThisRun) return;
		this.nudgedThisRun = true;
		this.pi.sendMessage(
			{ customType: NUDGE_TYPE, content, display: false },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}

	/**
	 * Auto-kick when a session with an active goal is reopened. Only in UI
	 * modes: the kick starts a floating run, which print/json teardown would
	 * abort. In print/json the -p prompt itself engages the loop at agent_end.
	 */
	autoKickOnResume(reason: string, ctx: ExtensionContext): void {
		if (reason !== "resume" && reason !== "fork") return;
		if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
		if (!this.goal || this.goal.status !== "active") return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		this.nudge(buildContinuationPrompt(this.goal));
	}

	// ------------------------------------------------------------------
	// Transitions
	// ------------------------------------------------------------------

	/** Create a fresh active goal. Throws when any goal already exists. */
	create(objective: string, opts: GoalOptions, ctx: ExtensionContext): GoalState {
		if (this.goal) {
			throw new Error(
				`a goal already exists (status: ${this.goal.status}); only the user can replace it — ask them to run /goal <objective> or /goal clear`,
			);
		}
		const now = nowSeconds();
		this.goal = {
			id: randomUUID(),
			objective: validateObjective(objective),
			status: "active",
			tokenBudget: opts.tokenBudget ?? null,
			maxContinuations: opts.maxContinuations ?? DEFAULTS.maxContinuations,
			continuations: 0,
			runs: 0,
			tokensUsed: 0,
			cacheTokens: 0,
			timeUsedSeconds: 0,
			budgetWarned: false,
			stallWarnings: 0,
			fingerprints: [],
			plan: [],
			createdAt: now,
			updatedAt: now,
		};
		this.pendingBlocked = null;
		this.persist(ctx, { snapshot: true });
		return this.goal;
	}

	/**
	 * Replace the tracked checklist (Codex `update_plan` model: the agent
	 * sends the whole list each time). Validates statuses and the at-most-one
	 * in_progress rule, then persists a snapshot so the transcript shows the
	 * evolving plan.
	 */
	updatePlan(
		steps: Array<{ step?: unknown; status?: unknown }>,
		ctx: ExtensionContext,
	): { goal: GoalState; next: string } {
		const g = this.goal;
		if (!g) throw new Error("no active goal to plan — create one with /goal <objective> first");
		if (g.status !== "active") throw new Error(`goal is ${g.status}, not active`);

		const cleaned: PlanStep[] = [];
		let inProgress = 0;
		for (const raw of steps) {
			const stepText = typeof raw.step === "string" ? raw.step.trim() : "";
			if (!stepText) throw new Error("every plan step must have a non-empty `step` string");
			if (stepText.length > DEFAULTS.maxStepLength)
				throw new Error(`step too long (max ${DEFAULTS.maxStepLength} chars): "${stepText.slice(0, 60)}…"`);
			if (raw.status !== "pending" && raw.status !== "in_progress" && raw.status !== "completed")
				throw new Error(`invalid status "${String(raw.status)}" — must be pending | in_progress | completed`);
			if (raw.status === "in_progress") inProgress++;
			cleaned.push({ step: stepText, status: raw.status });
		}
		if (cleaned.length === 0) throw new Error("plan must contain at least one step");
		if (cleaned.length > DEFAULTS.maxPlanSteps)
			throw new Error(`plan too large: ${cleaned.length} steps (max ${DEFAULTS.maxPlanSteps}). Aim for 3–7; split the goal differently.`);
		if (inProgress > 1) throw new Error(`at most one step may be in_progress at a time (got ${inProgress})`);

		g.plan = cleaned;
		this.persist(ctx, { snapshot: true });

		const { done, total } = planCounts(g);
		const hasInProgress = cleaned.some((s) => s.status === "in_progress");
		const next =
			total === done
				? `All ${total} steps are completed. If the objective is verified, call update_goal({status: "complete"}).`
				: `Plan updated (${done}/${total} done). Continue: ${hasInProgress ? "finish the in_progress step, then mark it completed" : "call update_goal_plan again to mark the next pending step in_progress and start it"}.`;
		return { goal: g, next };
	}

	/** Replace the current goal (user-only; resets all accounting). */
	replace(objective: string, opts: GoalOptions, ctx: ExtensionContext): GoalState {
		this.clear(ctx);
		return this.create(objective, opts, ctx);
	}

	pause(ctx: ExtensionContext, reason = "paused by user"): GoalState {
		if (!this.goal) throw new Error("no goal to pause");
		if (this.goal.status !== "active") throw new Error(`goal is not active (status: ${this.goal.status})`);
		this.transition(ctx, "paused", reason);
		return this.goal;
	}

	resume(ctx: ExtensionContext): GoalState {
		const g = this.goal;
		if (!g) throw new Error("no goal to resume");
		if (g.status === "complete") throw new Error("goal is already complete; start a new one with /goal <objective>");
		g.status = "active";
		g.stopReason = undefined;
		// A resumed goal gets a fresh continuation allowance.
		g.continuations = 0;
		g.stallWarnings = 0;
		g.budgetWarned = false;
		this.pendingBlocked = null;
		this.persist(ctx, { snapshot: true });
		return g;
	}

	/**
	 * Mark complete. Returns an instruction for the model; the exact final
	 * usage report is delivered separately at agent_end (after the final
	 * cycle is accounted) via notify + the transcript snapshot.
	 *
	 * Unless `force` is set (the user's `/goal complete`), completion is
	 * REFUSED while the tracked checklist has any pending or in_progress
	 * steps — the Codex "no dangling items" discipline. The model must
	 * finish or drop those steps first via update_goal_plan.
	 */
	complete(ctx: ExtensionContext, opts: { force?: boolean } = {}): string {
		const g = this.goal;
		if (!g) throw new Error("no goal to complete");
		if (g.status === "complete") throw new Error("goal is already complete");
		if (!opts.force) {
			const unfinished = g.plan.filter((s) => s.status !== "completed");
			if (unfinished.length > 0) {
				const list = unfinished
					.map((s) => `  - [${s.status === "in_progress" ? "~" : " "}] ${s.step}`)
					.join("\n");
				throw new Error(
					`Cannot complete the goal: ${unfinished.length} step(s) are not completed yet. ` +
						`Finish and mark each completed (or drop it) via update_goal_plan before calling update_goal:\n${list}`,
				);
			}
		}
		g.status = "complete";
		g.stopReason = undefined;
		g.completedAt = nowSeconds();
		this.completedThisRun = true; // account the final cycle too
		this.persist(ctx, { snapshot: true });
		return (
			"Goal marked complete. Summarize the accomplished work for the user now. " +
			"Exact final usage is tracked by the goal extension and shown to the user separately."
		);
	}

	clear(ctx: ExtensionContext): boolean {
		const had = this.goal !== null;
		this.goal = null;
		this.pendingBlocked = null;
		this.persist(ctx, { snapshot: false });
		return had;
	}

	private transition(ctx: ExtensionContext, status: GoalState["status"], reason: string): void {
		const g = this.goal;
		if (!g) return;
		g.status = status;
		g.stopReason = reason;
		this.persist(ctx, { snapshot: true });
	}

	private notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
		if (ctx.hasUI) ctx.ui.notify(message, type);
	}
}

function validateObjective(objective: string): string {
	const trimmed = objective.trim();
	if (!trimmed) throw new Error("objective must not be empty");
	if (trimmed.length > 2000) throw new Error("objective is too long (max 2000 chars)");
	return trimmed;
}

/** stopReason of the final assistant message in a finished cycle, if any. */
function lastStopReason(messages: AgentMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: unknown; stopReason?: unknown };
		if (m && m.role === "assistant") {
			return typeof m.stopReason === "string" ? m.stopReason : null;
		}
	}
	return null;
}
