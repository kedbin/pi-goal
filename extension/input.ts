/**
 * /goal input handling — user control surface, implemented on the `input`
 * event rather than as a registered command.
 *
 * Why the input event: a registered command consumes the prompt, so the only
 * way to start the agent from a command is a floating sendMessage — which
 * print/json mode tears down immediately. Handling /goal here lets us
 * TRANSFORM `/goal <objective>` into a real user prompt, so the goal run
 * (and the whole continuation loop) stays inside pi's normal prompt pipeline
 * in every mode: interactive, rpc, print, and json.
 *
 *   /goal                              show current goal (or help)
 *   /goal <objective> [--budget N] [--max-turns N] [--replace]
 *                                      create a goal and start working on it
 *   /goal start                        kick an active goal (manual continuation)
 *   /goal pause                        pause the active goal
 *   /goal resume                       resume a paused/budget-limited goal
 *   /goal complete                     mark the goal complete manually
 *   /goal clear                        clear the goal entirely
 *
 * State-only subcommands return action "handled" (no agent turn). Actions
 * that start work return action "transform" with a short visible kickoff
 * message; the full operating protocol rides along in the system prompt via
 * the before_agent_start hook.
 */

import type { ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";

import { buildKickoffUserMessage, buildResumeUserMessage } from "./prompts.ts";
import { formatGoal } from "./ui.ts";
import type { GoalRuntime } from "./runtime.ts";

const USAGE = [
	"Usage:",
	"  /goal <objective> [--budget N] [--max-turns N] [--replace]",
	"  /goal start | pause | resume | complete | clear | status",
].join("\n");

type Parsed =
	| { kind: "status" }
	| { kind: "start" }
	| { kind: "pause" }
	| { kind: "resume" }
	| { kind: "complete" }
	| { kind: "clear" }
	| { kind: "set"; objective: string; budget: number | null; maxTurns: number | null; replace: boolean }
	| { kind: "error"; message: string };

function parse(args: string): Parsed {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { kind: "status" };

	const sub = tokens[0].toLowerCase();
	if (tokens.length === 1) {
		switch (sub) {
			case "status":
			case "show":
				return { kind: "status" };
			case "start":
				return { kind: "start" };
			case "pause":
				return { kind: "pause" };
			case "resume":
				return { kind: "resume" };
			case "complete":
				return { kind: "complete" };
			case "clear":
				return { kind: "clear" };
			case "help":
				return { kind: "error", message: USAGE };
		}
	}

	// Otherwise: objective + flags.
	let budget: number | null = null;
	let maxTurns: number | null = null;
	let replace = false;
	const objectiveParts: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t === "--budget" || t === "--max-turns") {
			const raw = tokens[++i];
			const n = raw === undefined ? NaN : Number.parseInt(raw, 10);
			if (!Number.isFinite(n) || n <= 0) return { kind: "error", message: `Invalid value for ${t}: ${raw ?? "(missing)"}` };
			if (t === "--budget") budget = n;
			else maxTurns = n;
		} else if (t === "--replace") {
			replace = true;
		} else if (t.startsWith("--")) {
			return { kind: "error", message: `Unknown flag: ${t}\n${USAGE}` };
		} else {
			objectiveParts.push(t);
		}
	}

	const objective = objectiveParts.join(" ").trim();
	if (!objective) return { kind: "error", message: USAGE };
	return { kind: "set", objective, budget, maxTurns, replace };
}

async function confirmReplace(ctx: ExtensionContext, objective: string): Promise<boolean> {
	if (!ctx.hasUI) return false; // non-interactive requires explicit --replace
	const choice = await ctx.ui.select(`A goal already exists. Replace it?\n\nNew objective: ${objective}`, [
		"Replace current goal",
		"Cancel",
	]);
	return choice === "Replace current goal";
}

/** Handle an `/goal ...` input event. Returns null when the text is not /goal. */
export async function handleGoalInput(
	rt: GoalRuntime,
	event: InputEvent,
	ctx: ExtensionContext,
): Promise<InputEventResult | null> {
	const text = event.text.trim();
	if (text !== "/goal" && !text.startsWith("/goal ")) return null;

	const parsed = parse(text.slice("/goal".length));
	const notify = (msg: string, type: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(msg, type);
	};

	try {
		switch (parsed.kind) {
			case "status": {
				notify(rt.goal ? formatGoal(rt.goal) : `No goal is currently set.\n\n${USAGE}`, rt.goal ? "info" : "warning");
				return { action: "handled" };
			}
			case "start": {
				if (!rt.goal) throw new Error("no goal set — create one with /goal <objective>");
				if (rt.goal.status !== "active") throw new Error(`goal is ${rt.goal.status} — use /goal resume first`);
				return { action: "transform", text: buildKickoffUserMessage(rt.goal) };
			}
			case "pause": {
				rt.pause(ctx);
				notify(`Goal paused.\n${formatGoal(rt.goal!)}`, "info");
				return { action: "handled" };
			}
			case "resume": {
				rt.resume(ctx);
				notify(`Goal resumed.\n${formatGoal(rt.goal!)}`, "info");
				return { action: "transform", text: buildResumeUserMessage(rt.goal!) };
			}
			case "complete": {
				const report = rt.complete(ctx, { force: true });
				notify(report, "info");
				return { action: "handled" };
			}
			case "clear": {
				const had = rt.clear(ctx);
				notify(had ? "Goal cleared." : "No goal to clear.", had ? "info" : "warning");
				return { action: "handled" };
			}
			case "set": {
				if (rt.goal) {
					const ok = parsed.replace || (await confirmReplace(ctx, parsed.objective));
					if (!ok) {
						if (!ctx.hasUI) throw new Error("a goal already exists; pass --replace to overwrite it");
						notify("Keeping existing goal.", "info");
						return { action: "handled" };
					}
					rt.replace(parsed.objective, { tokenBudget: parsed.budget, maxContinuations: parsed.maxTurns }, ctx);
				} else {
					rt.create(parsed.objective, { tokenBudget: parsed.budget, maxContinuations: parsed.maxTurns }, ctx);
				}
				notify(`Goal active.\n${formatGoal(rt.goal!)}`, "info");
				return { action: "transform", text: buildKickoffUserMessage(rt.goal!) };
			}
			case "error": {
				notify(parsed.message, "warning");
				return { action: "handled" };
			}
		}
	} catch (error) {
		notify(error instanceof Error ? error.message : String(error), "error");
		return { action: "handled" };
	}
}
