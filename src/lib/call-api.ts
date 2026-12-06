import "server-only";
import { appendLine, endLiveCall, liveCallBrief, phoneStatus, saveLiveOutcome, sendLinkDuringCall, type Line } from "./calls";
import { CALLER_KICKOFF, CALLER_TOOLS, callerPrompt } from "./caller";

/** What the Gemini Live caller needs for one call (browser or phone bridge). */
export function callSetup(id: number) {
  const b = liveCallBrief(id);
  if (!b) return null;
  return { ...b, prompt: callerPrompt(b), tools: CALLER_TOOLS, kickoff: CALLER_KICKOFF };
}

export type CallAction = { action: "line" | "link" | "outcome" | "end" | "status"; role?: Line["role"]; text?: string; outcome?: string; promised_date?: string; summary?: string; status?: string };

/** Reports from the caller while the call runs. */
export async function callAction(id: number, b: CallAction): Promise<Record<string, unknown>> {
  switch (b.action) {
    case "line":
      if (b.text?.trim()) appendLine(id, { role: b.role === "agent" ? "agent" : "customer", text: b.text.trim().slice(0, 600) });
      return { ok: true };
    case "link": return sendLinkDuringCall(id);
    case "outcome": return { saved: saveLiveOutcome(id, b) };
    case "end": endLiveCall(id); return { ok: true };
    case "status": phoneStatus(id, String(b.status ?? "")); return { ok: true };
  }
  return { error: "Unknown action" };
}
