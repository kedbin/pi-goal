/**
 * Token / wall-clock accounting helpers.
 *
 * Usage is collected from the assistant messages of a finished agent run
 * (AgentEndEvent.messages). Each assistant message carries the usage of the
 * API call that produced it, so summing across messages yields the run total.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** True when the run produced at least one assistant message. */
export function hasAssistantMessage(messages: AgentMessage[]): boolean {
	return messages.some((m) => isRecord(m) && m.role === "assistant");
}

/** Concatenated text of the final assistant message, or null. */
export function lastAssistantText(messages: AgentMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isRecord(message) || message.role !== "assistant") continue;
		const content = message.content;
		if (!Array.isArray(content)) return null;
		const text = content
			.filter((part): part is { type: "text"; text: string } => isRecord(part) && part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		return text.length > 0 ? text : null;
	}
	return null;
}

/**
 * Extract a `BLOCKED: <reason>` declaration from the final assistant message.
 * This is the model's sanctioned escape hatch when only the user can unblock
 * the goal (the model cannot pause goals itself).
 */
export function extractBlockedReason(messages: AgentMessage[]): string | null {
	const text = lastAssistantText(messages);
	if (!text) return null;
	const match = /^\s*BLOCKED:\s*(.+)$/im.exec(text);
	if (!match) return null;
	return match[1].split("\n")[0].trim().slice(0, 200) || null;
}
