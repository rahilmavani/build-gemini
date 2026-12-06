type P<T> = { params: Promise<T> };
import crypto from "node:crypto";
import { callAction, callSetup, type CallAction } from "@/lib/call-api";
import { bridgeSecret } from "@/lib/phone";
import { body, idParam, route } from "@/lib/route";
import { HttpError } from "@/lib/auth";

/** For the phone call bridge (bridge/call-bridge.mjs) only: header X-Bridge-Secret must match CALL_BRIDGE_SECRET. */
function check(req: Request): void {
  const got = Buffer.from(req.headers.get("x-bridge-secret") ?? "");
  const want = Buffer.from(bridgeSecret());
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new HttpError(403, "forbidden");
}

export const GET = route<P<{ id: string }>>("public", async (req, ctx) => {
  check(req);
  const s = callSetup(idParam((await ctx.params).id));
  if (!s) return Response.json({ error: "Call not found" }, { status: 404 });
  return s;
});

export const POST = route<P<{ id: string }>>("public", async (req, ctx) => {
  check(req);
  return callAction(idParam((await ctx.params).id), await body<CallAction>(req));
});
