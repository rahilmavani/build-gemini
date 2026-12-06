type P<T> = { params: Promise<T> };
import { callCustomer, withinCallHours } from "@/lib/calls";
import { customerDue } from "@/lib/customers";
import { body, idParam, route } from "@/lib/route";

export const POST = route<P<{ id: string }>>("owner", async (req, ctx) => {
  const { browser } = await body<{ browser?: boolean }>(req);
  const id = idParam((await ctx.params).id);
  const d = customerDue(id);
  if (!d || d.total_paise <= 0) return Response.json({ error: "Nothing is due" }, { status: 400 });
  if (d.do_not_call) return Response.json({ error: "This customer is set to do-not-call" }, { status: 400 });
  if (!withinCallHours()) return Response.json({ error: "Outside calling hours" }, { status: 400 });
  const c = await callCustomer(id, { browser: Boolean(browser) });
  return { call_id: c.id, mode: c.mode };
});
