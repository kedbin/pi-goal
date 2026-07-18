/**
 * Model-facing tools — intentionally asymmetric (Codex-style):
 *
 *   create_goal  start a goal, ONLY when the user explicitly asked for one
 *   update_goal  mark the goal complete — the model's only exit
 *   get_goal     read current goal state
 *
 * Pause / resume / clear / budget transitions are NOT exposed to the model;
 * they belong to the user (/goal ...) or the system (budget wall, stall
 * detection, continuation cap).
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { formatGoal } from "./ui.ts";
import type { GoalRuntime } from "./runtime.ts";

type ToolResult = AgentToolResult<Record<string, never>>;

function toolText(text: string): ToolResult {
	return { content: [{ type: "text" as const, text }], details: {} };
}

export function registerGoalTools(pi: ExtensionAPI, rt: GoalRuntime): void {
	pi.registerTool({
		name: "create_goal",
		label: "Create Goal",
		description:
			"Create a persistent goal and pursue it autonomously across turns. " +
			"Create a goal ONLY when the user explicitly requests one (e.g. via /goal or 'set a goal'); never infer goals from ordinary tasks. " +
			"Fails if a goal already exists — only the user can replace or clear a goal.",
		promptSnippet: "Create a persistent autonomous goal (only on explicit user request)",
		promptGuidelines: [
			"Use create_goal only when the user explicitly asks to set a goal; never create goals for ordinary tasks.",
		],
		parameters: Type.Object(
			{
				objective: Type.String({ description: "The concrete, verifiable objective to pursue." }),
				token_budget: Type.Optional(
					Type.Number({ description: "Hard token budget (input+output). The goal auto-pauses when exhausted. Omit for unlimited." }),
				),
				max_continuations: Type.Optional(
					Type.Number({ description: "Cap on autonomous continuation turns (default 25)." }),
				),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const goal = rt.create(params.objective, {
				tokenBudget: params.token_budget ?? null,
				maxContinuations: params.max_continuations ?? null,
			}, ctx);
			return toolText(
				`Goal created and now active.\n${formatGoal(goal)}\n\nBegin now: decompose the objective into a verifiable checklist and start executing it with your tools.`,
			);
		},
	});

	pi.registerTool({
		name: "update_goal",
		label: "Update Goal",
		description:
			"Mark the active goal complete. Use ONLY when the objective has actually been achieved and verified " +
			"(tests pass, output checked, deliverables exist) — never merely because you are stopping work. " +
			"Pause/resume/budget transitions are controlled by the user or system and cannot be set here. " +
			"The tool result includes a final usage report you must relay to the user.",
		promptSnippet: "Mark the active goal complete once verified",
		promptGuidelines: [
			"Use update_goal with status \"complete\" only when the active goal's objective is verifiably achieved; never to stop working early.",
		],
		parameters: Type.Object(
			{
				status: Type.Literal("complete", {
					description: "Must be \"complete\". Set only when the objective is achieved and no required work remains.",
				}),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const report = rt.complete(ctx);
			return toolText(report);
		},
	});

	pi.registerTool({
		name: "get_goal",
		label: "Get Goal",
		description: "Get the current goal for this thread: objective, status, token/time usage, and progress counters.",
		promptSnippet: "Read current goal state and progress",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			return toolText(rt.goal ? formatGoal(rt.goal) : "No goal is currently set.");
		},
	});
}
