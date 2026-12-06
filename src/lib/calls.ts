import "server-only";
import crypto from "node:crypto";
import { all, getSetting, one, run } from "./db";
import { now, today } from "./clock";
import { emit } from "./events";
import { customerDue, getCustomer } from "./customers";
import { customerPayLink, merchantUpi, upiUri } from "./bills";
import { emailConfigured, emailFor, paymentEmailHtml, qrAttachment, sendEmail } from "./email";
import { inr } from "./money";
import { istDayStart, istHour, istWeekday, fmtDate } from "./time";
import { dialNumber, phoneConfigured, placePhoneCall } from "./phone";
import { aiConfigured } from "./ai";

/**
 * Reminder calls to customers and quote calls to suppliers.
 *
 * Customer reminder calls are real conversations run by Gemini Live:
 *  - "phone": a real phone call over Twilio (see lib/phone.ts and bridge/call-bridge.mjs). Batch
 *    reminders ("sabko yaad dila do") ring one after another, since a trial line rings one test phone.
 *  - "live": when no phone line is set up, the same caller runs in the browser and the person at the
 *    laptop answers as the customer.
 *  - "demo": a scripted conversation, only when there is no Gemini key at all.
 * Supplier quote calls stay simulated (lib/suppliers.ts).
 */

export type CallKind = "customer" | "supplier";
export interface Line { role: "agent" | "customer" | "supplier"; text: string }
export interface CallRow {
  id: number; kind: CallKind; customer_id: number | null; supplier_id: number | null; bill_id: number | null;
  quote_request_id: number | null; amount_paise: number | null; status: string; outcome: string | null;
  promised_date: number | null; summary: string | null; transcript: string; link_sent: number; mode: string;
  attempt_id: string | null; call_token: string | null; created_at: number; ended_at: number | null;
}

const ENDED = ["done", "no_answer", "failed"];

export function withinCallHours(): boolean {
  const h = istHour(now());
  return h >= Number(getSetting("call_start_hour", "9")) && h < Number(getSetting("call_end_hour", "21"));
}

export function getCall(id: number): (Omit<CallRow, "transcript"> & { transcript: Line[]; name: string | null }) | null {
  const r = one<CallRow>("select * from calls where id = ?", id);
  if (!r) return null;
  const name = r.customer_id
    ? one<{ name: string }>("select name from customers where id = ?", r.customer_id)?.name ?? null
    : one<{ name: string }>("select name from suppliers where id = ?", r.supplier_id ?? 0)?.name ?? null;
  return { ...r, transcript: JSON.parse(r.transcript) as Line[], name };
}

export function callsFor(ids: number[]) {
  return ids.map((id) => getCall(id)).filter(Boolean);
}

export function appendLine(id: number, line: Line): void {
  const r = one<{ transcript: string; status: string }>("select transcript, status from calls where id = ?", id);
  if (!r || ENDED.includes(r.status)) return;
  const t = JSON.parse(r.transcript) as Line[];
  t.push(line);
  run("update calls set transcript = ?, status = 'talking' where id = ?", JSON.stringify(t), id);
  emit({ type: "call", id, status: "talking" });
}

export function finishCall(id: number, patch: { status: string; outcome?: string | null; promised_date?: number | null; summary?: string; link_sent?: boolean }): void {
  run(
    "update calls set status = ?, outcome = ?, promised_date = ?, summary = ?, link_sent = ?, ended_at = ? where id = ?",
    patch.status, patch.outcome ?? null, patch.promised_date ?? null, patch.summary ?? null, patch.link_sent ? 1 : 0, now(), id,
  );
  const c = one<{ bill_id: number | null }>("select bill_id from calls where id = ?", id);
  if (c?.bill_id) {
    run("insert into bill_events (bill_id, at, kind, text) values (?, ?, 'call', ?)", c.bill_id, now(), `Call: ${patch.summary ?? patch.status}`);
    emit({ type: "bill", id: c.bill_id });
  }
  emit({ type: "call", id, status: patch.status });
  if (ENDED.includes(patch.status)) setTimeout(dialNext, 1500);
}

// ---------------------------------------------------------------------------
// Customer reminder calls
// ---------------------------------------------------------------------------

/** How a customer call will run right now. `browser` means the screen that asked can host an in-browser call. */
export function callMode(browser: boolean): "phone" | "live" | "demo" {
  if (phoneConfigured() && aiConfigured()) return "phone";
  if (browser && aiConfigured()) return "live";
  return "demo";
}

export async function callCustomer(customerId: number, opts: { billId?: number | null; browser?: boolean } = {}): Promise<{ id: number; mode: string }> {
  const c = getCustomer(customerId);
  if (!c) throw new Error("Customer not found");
  const due = customerDue(customerId);
  const amount = opts.billId
    ? one<{ total_paise: number }>("select total_paise from bills where id = ?", opts.billId)?.total_paise ?? 0
    : due?.total_paise ?? 0;
  const mode = callMode(Boolean(opts.browser));
  // One phone line: if a phone call is already live, this one waits its turn.
  const busy = mode === "phone" && Boolean(one("select 1 from calls where mode = 'phone' and status in ('ringing','talking')"));
  const token = "ct_" + crypto.randomBytes(12).toString("base64url");
  const { id } = run(
    `insert into calls (kind, customer_id, bill_id, amount_paise, status, mode, call_token, created_at)
     values ('customer', ?, ?, ?, ?, ?, ?, ?)`,
    customerId, opts.billId ?? null, amount, busy ? "queued" : "ringing", mode, token, now(),
  );
  emit({ type: "call", id, status: busy ? "queued" : "ringing" });
  if (mode === "phone" && !busy) await dial(id);
  if (mode === "demo") runDemoCustomerCall(id, c.id, c.name, amount, due?.oldest_days ?? 0);
  return { id, mode };
}

async function dial(callId: number): Promise<void> {
  const call = one<CallRow>("select * from calls where id = ?", callId);
  const c = call?.customer_id ? getCustomer(call.customer_id) : undefined;
  if (!call || !c) return;
  const to = dialNumber(c.name, c.phone);
  if (!to) { finishCall(callId, { status: "failed", summary: "No phone number" }); return; }
  try {
    const r = await placePhoneCall(callId, to);
    run("update calls set attempt_id = ?, status = 'ringing', summary = ? where id = ?", r.sid, `Ringing ${r.to}`, callId);
    emit({ type: "call", id: callId, status: "ringing" });
  } catch (e) {
    finishCall(callId, { status: "failed", summary: (e as Error).message.slice(0, 200) });
  }
}

/** When a phone call ends, ring the next one in the queue. */
function dialNext(): void {
  if (one("select 1 from calls where mode = 'phone' and status in ('ringing','talking')")) return;
  const next = one<{ id: number }>("select id from calls where mode = 'phone' and status = 'queued' order by id limit 1");
  if (next) void dial(next.id);
}

/** Twilio's call status callback, relayed by the bridge. */
export function phoneStatus(callId: number, status: string): void {
  const call = one<CallRow>("select * from calls where id = ?", callId);
  if (!call || ENDED.includes(call.status)) return;
  if (status === "in-progress" || status === "answered") {
    run("update calls set status = 'talking', summary = null where id = ?", callId);
    emit({ type: "call", id: callId, status: "talking" });
  } else if (["no-answer", "busy", "canceled"].includes(status)) {
    finishCall(callId, { status: "no_answer", outcome: "no_answer", summary: status === "busy" ? "Line busy. Try again later." : "No answer. Try again in 3 hours." });
  } else if (status === "failed") {
    finishCall(callId, { status: "failed", summary: "Call failed (check the number or Twilio settings)." });
  } else if (status === "completed") {
    endLiveCall(callId);
  }
}

const NOT_A_NAME = new Set(["hotel", "shree", "shri", "sri", "om", "the", "new", "cafe", "restaurant", "mr", "mrs", "ms", "dr"]);
function salutation(name: string): string {
  const w = name.trim().split(/\s+/);
  return NOT_A_NAME.has(w[0].toLowerCase().replace(".", "")) && w.length > 1 ? name : `${w[0]} ji`;
}

function spokenAmount(paise: number): string {
  return `${inr(Math.round(paise / 100) * 100).replace("₹", "")} rupees`;
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  return domain ? `${local[0]}${"*".repeat(Math.max(local.length - 1, 1))}@${domain}` : email;
}

/** Everything the Gemini Live caller needs to know for one call. */
export function liveCallBrief(callId: number) {
  const call = one<CallRow>("select * from calls where id = ?", callId);
  if (!call?.customer_id) return null;
  const c = getCustomer(call.customer_id);
  if (!c) return null;
  const due = customerDue(c.id);
  const bill = call.bill_id ? one<{ number: string }>("select number from bills where id = ?", call.bill_id)?.number ?? null : null;
  const t = istDayStart(today());
  return {
    call_id: call.id, status: call.status, mode: call.mode, customer: c.name, salutation: salutation(c.name), shop: getSetting("shop_name"),
    amount: inr(call.amount_paise ?? 0), amount_spoken: spokenAmount(call.amount_paise ?? 0), days: due?.oldest_days ?? 0,
    bill, email_on_file: Boolean(emailFor(c.email)), today: new Date(t + 5.5 * 3600_000).toISOString().slice(0, 10),
    weekday: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][istWeekday(now())],
  };
}

/** The Gemini Live caller's "save_outcome" tool. */
export function saveLiveOutcome(callId: number, v: { outcome?: string; promised_date?: string; summary?: string }): boolean {
  const call = one<CallRow>("select * from calls where id = ?", callId);
  if (!call || ENDED.includes(call.status)) return false;
  const outcomes = ["will_pay", "already_paid", "dispute", "call_later", "no_commitment"];
  finishCall(callId, {
    status: "done", outcome: outcomes.includes(v.outcome ?? "") ? v.outcome! : "no_commitment",
    promised_date: parseDate(v.promised_date), summary: (v.summary || "Call completed").slice(0, 300), link_sent: Boolean(call.link_sent),
  });
  return true;
}

/** The call was hung up before the caller saved an outcome. */
export function endLiveCall(callId: number): void {
  const call = one<CallRow>("select * from calls where id = ?", callId);
  if (!call || ENDED.includes(call.status)) return;
  const spoke = (JSON.parse(call.transcript) as Line[]).length > 0;
  finishCall(callId, {
    status: spoke ? "done" : "no_answer", outcome: spoke ? "no_commitment" : "no_answer",
    summary: spoke ? "Call ended without a commitment." : "No answer.", link_sent: Boolean(call.link_sent),
  });
}

function nextWeekday(target: number): number {
  const t = today();
  const dow = istWeekday(now());
  let add = (target - dow + 7) % 7;
  if (add === 0) add = 7;
  return istDayStart(t + add);
}

function runDemoCustomerCall(id: number, customerId: number, name: string, amount: number, days: number): void {
  const shop = getSetting("shop_name");
  const first = `${name.split(" ")[0]} ji`;
  const amt = inr(amount);
  const style = name === "Sunita Rao" ? "link" : name === "Ramesh Sharma" ? "friday" : ["friday", "link", "later", "noanswer"][customerId % 4];
  const script: Line[] = [
    { role: "agent", text: `Namaste ${first}, main ${shop} ki taraf se bol rahi hoon. Aapka ${amt} ka hisaab ${days} din se baaki hai. Kab tak de payenge?` },
  ];
  let outcome: { status: string; outcome?: string; promised_date?: number; summary: string; link_sent?: boolean };
  if (style === "friday") {
    const fri = nextWeekday(5);
    script.push({ role: "customer", text: "Haan haan, yaad hai. Is hafte thoda tight hai, Friday ko de dunga." });
    script.push({ role: "agent", text: `Theek hai ${first}, maine ${fmtDate(fri)} (Friday) note kar liya hai. Dhanyavaad!` });
    outcome = { status: "done", outcome: "will_pay", promised_date: fri, summary: `${name} promised to pay ${amt} on Friday (${fmtDate(fri)}).` };
  } else if (style === "link") {
    script.push({ role: "customer", text: "Arre, bhool gayi thi. Link bhej do, abhi UPI se kar deti hoon." });
    script.push({ role: "agent", text: "Ji, payment link aur QR aapke email pe bhej diya hai. Koi bhi UPI app se pay kar sakti hain." });
    script.push({ role: "customer", text: "Mil gaya, thank you." });
    outcome = { status: "done", outcome: "will_pay", promised_date: istDayStart(today()), summary: `${name} will pay today. Payment link sent.`, link_sent: true };
  } else if (style === "later") {
    const d = istDayStart(today() + 3);
    script.push({ role: "customer", text: "Abhi bahar hoon, teen din mein dukaan aake de dunga." });
    script.push({ role: "agent", text: `Theek hai, ${fmtDate(d)} note kar liya. Dhanyavaad!` });
    outcome = { status: "done", outcome: "will_pay", promised_date: d, summary: `${first} ne ${fmtDate(d)} tak dukaan aake dene ko kaha.` };
  } else {
    script.length = 0;
    outcome = { status: "no_answer", outcome: "no_answer", summary: "No answer. Try again in 3 hours." };
  }
  let delay = 1800;
  for (const line of script) {
    setTimeout(() => appendLine(id, line), delay);
    delay += 1600 + line.text.length * 25;
  }
  setTimeout(() => {
    if (outcome.link_sent) void emailPayLink(customerId).catch((e) => console.error("demo link email failed", (e as Error).message));
    finishCall(id, outcome);
  }, delay + 600);
}

function parseDate(v: string | undefined): number | null {
  if (!v) return null;
  const m = v.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 5.5 * 3600_000;
}

/** Email a customer their payment link and UPI QR for everything they owe. */
export async function emailPayLink(customerId: number): Promise<string | null> {
  const c = getCustomer(customerId);
  const to = emailFor(c?.email);
  if (!c || !to || !emailConfigured()) return null;
  const link = customerPayLink(customerId);
  const shop = getSetting("shop_name");
  const html = paymentEmailHtml({
    to: c.email || c.name, heading: `${inr(link.amount_paise)} due to ${shop}`,
    lead: `Hi ${c.name.split(" ")[0]}, you have a pending balance at ${shop}. Pay in one tap or scan:`,
    payUrl: link.url, amount: inr(link.amount_paise), upiId: merchantUpi(),
    rows: [{ name: "Balance due (credit + unpaid bills)", amount: inr(link.amount_paise) }],
    footer: `Sent by ${shop} via Hisaab Bolo`,
  });
  await sendEmail(to, `${inr(link.amount_paise)} due to ${shop}`, html, [await qrAttachment(upiUri(link.amount_paise, "Baaki payment"))]);
  return to;
}

/** The Gemini Live caller's "send_payment_link" tool: the customer wants to pay now. The link and UPI
 * QR go by email when it is set up (once per call); the reply is what the caller says next. */
export async function sendLinkDuringCall(callId: number): Promise<{ sent: boolean; message: string }> {
  const call = one<CallRow>("select * from calls where id = ?", callId);
  if (!call || !call.customer_id || now() - call.created_at > 30 * 60_000) {
    return { sent: false, message: "The link can't be sent right now; the shop will share it on WhatsApp." };
  }
  const c = getCustomer(call.customer_id);
  if (call.link_sent) return { sent: true, message: "The payment link was already sent." };
  let message = "Payment link is ready; the shop will send it on WhatsApp.";
  try {
    const to = await emailPayLink(call.customer_id);
    if (to) message = `Payment link and UPI QR sent to their email (${maskEmail(c?.email || to)}).`;
  } catch (e) {
    console.error("send-link email failed", (e as Error).message);
  }
  customerPayLink(call.customer_id);
  run("update calls set link_sent = 1 where id = ?", call.id);
  emit({ type: "call", id: call.id, status: call.status });
  return { sent: true, message };
}

export function recentCalls(limit = 20) {
  return all<{ id: number }>("select id from calls order by created_at desc limit ?", limit).map((r) => getCall(r.id)!);
}

export function staleDemoCalls(): void {
  // A server restart or a closed tab leaves calls "ringing" forever; close them.
  run("update calls set status = 'failed', summary = 'Call dropped' where status in ('ringing','talking') and created_at < ?", now() - 15 * 60_000);
}
