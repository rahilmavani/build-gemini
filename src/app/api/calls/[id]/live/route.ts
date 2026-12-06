type P<T> = { params: Promise<T> };
import { callAction, callSetup, type CallAction } from "@/lib/call-api";
import { body, idParam, route } from "@/lib/route";

/** The in-browser Gemini Live caller (used when no phone line is set up) reads its setup and reports back here. */
export const GET = route<P<{ id: string }>>("owner", async (_req, ctx) => {
  const s = callSetup(idParam((await ctx.params).id));
  if (!s) return Response.json({ error: "Call not found" }, { status: 404 });
  return s;
});

export const POST = route<P<{ id: string }>>("owner", async (req, ctx) => {
  const b = await body<CallAction>(req);
  if (b.action === "status") return Response.json({ error: "Not allowed" }, { status: 403 });
  return callAction(idParam((await ctx.params).id), b);
});
