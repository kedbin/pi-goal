/**
 * Goal Extension — persistent Codex-style /goal workflows for pi.
 *
 * A goal is a durable objective the agent keeps pursuing across turns until
 * the model declares it complete (update_goal), the user pauses/clears it,
 * or a system stop fires (token budget, continuation cap, stall detection,
 * BLOCKED declaration).
 *
 * Architecture (all standard pi hooks — no core changes):
 *
 *   input              → /goal parsing; transforms goal-starting input into a
 *                        real prompt so the loop lives in pi's prompt pipeline
 *   before_agent_start → inject goal protocol into the system prompt
 *   agent_start        → start the wall-clock + reset per-cycle buffers
 *   tool_execution_*   → record tool calls/outputs for stall fingerprints
 *   agent_end          → account tokens/time, fingerprint the cycle, then run
 *                        THE LOOP: queue a hidden followUp continuation (pi
 *                        core continues queued agent_end messages in place)
 *   session_start/tree → branch-aware state reconstruction
 *   session_compact    → re-snapshot state so it survives compaction
 *   session_shutdown   → flush
 *
 * State lives in custom session entries (branch-aware: /tree and /fork see
 * the goal state of that point in history) with a JSON file mirror as a
 * compaction/crash fallback.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { handleGoalInput } from "./input.ts";
import { GoalRuntime } from "./runtime.ts";
import { registerGoalTools } from "./tools.ts";
import { registerGoalEntryRenderer } from "./ui.ts";

export default function (pi: ExtensionAPI): void {
	const rt = new GoalRuntime(pi);

	// Model surface + transcript rendering.
	registerGoalTools(pi, rt);
	registerGoalEntryRenderer(pi);

	// /goal input handling (see input.ts for why this is not a command).
	pi.on("input", async (event, ctx) => {
		const result = await handleGoalInput(rt, event, ctx);
		return result ?? { action: "continue" };
	});

	// State reconstruction. File fallback only on fresh loads; tree navigation
	// is strictly branch-scoped so pre-goal points have no goal.
	pi.on("session_start", async (event, ctx) => {
		await rt.reconstruct(ctx, { allowFileFallback: true });
		rt.autoKickOnResume(event.reason, ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		await rt.reconstruct(ctx, { allowFileFallback: false });
	});
	pi.on("session_compact", async (_event, ctx) => {
		rt.resnapshot(ctx);
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		rt.flush(ctx);
	});

	// Persistent goal awareness in the system prompt (survives compaction).
	pi.on("before_agent_start", async (event) => rt.injectSystemPrompt(event));

	// Per-cycle tracking.
	pi.on("agent_start", async () => rt.beginRun());
	pi.on("tool_execution_start", async (event) => rt.recordCall(event.toolName, event.args));
	pi.on("tool_execution_end", async (event) => rt.recordOutput(event.result, event.isError));
	pi.on("turn_end", async (event, ctx) => rt.onTurnEnd(event.message, ctx));

	// Accounting + the continuation loop. Pi continues messages queued by
	// agent_end handlers, so this extends the current run in place.
	pi.on("agent_end", async (event, ctx) => {
		await rt.onAgentEnd(event.messages, ctx);
	});
}
