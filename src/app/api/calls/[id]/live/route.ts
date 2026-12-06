type P<T> = { params: Promise<T> };
import { appendLine, endLiveCall, liveCallBrief, saveLiveOutcome, sendLinkDuringCall, type Line } from "@/lib/calls";
import { body, idParam, route } from "@/lib/route";

/** The browser runs the Gemini Live caller; this is how it reads the brief and reports back. */
export const GET = route<P<{ id: string }>>("owner", async (_req, ctx) => {
  const b = liveCallBrief(idParam((await ctx.params).id));
  if (!b) return Response.json({ error: "Call not found" }, { status: 404 });
  return b;
});

export const POST = route<P<{ id: string }>>("owner", async (req, ctx) => {
  const id = idParam((await ctx.params).id);
  const b = await body<{ action: "line" | "link" | "outcome" | "end"; role?: Line["role"]; text?: string; outcome?: string; promised_date?: string; summary?: string }>(req);
  switch (b.action) {
    case "line":
      if (b.text?.trim()) appendLine(id, { role: b.role === "agent" ? "agent" : "customer", text: b.text.trim().slice(0, 600) });
      return { ok: true };
    case "link": return sendLinkDuringCall(id);
    case "outcome": return { saved: saveLiveOutcome(id, b) };
    case "end": endLiveCall(id); return { ok: true };
  }
  return Response.json({ error: "Unknown action" }, { status: 400 });
});
