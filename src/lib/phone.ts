import "server-only";

/**
 * Real phone calls over Twilio. The app asks Twilio to ring the customer; when they pick up, Twilio
 * streams the call audio to the call bridge (bridge/call-bridge.mjs), which talks to Gemini Live and
 * streams Gemini's voice back into the call. Without these settings, calls run in the browser instead.
 */

export function phoneConfigured(): boolean {
  const e = process.env;
  return Boolean(e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_FROM_NUMBER && e.CALL_PUBLIC_URL);
}

export function bridgeSecret(): string {
  return process.env.CALL_BRIDGE_SECRET || process.env.SESSION_SECRET || "hisaab-bolo-call-bridge";
}

function e164(phone: string | null | undefined): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  if (d.length === 10) return `+91${d}`;
  if (d.length >= 11 && d.length <= 15) return `+${d}`;
  return null;
}

/** Twilio trial accounts can only ring verified numbers. DEMO_CALL_PHONES maps names to real phones
 * ("Ramesh Sharma=+9198xxxxxxxx,Sunita Rao=+9197xxxxxxxx"); DEMO_CUSTOMER_PHONE catches everyone else.
 * The shop's records keep the customer's own number. */
export function dialNumber(name: string, phone: string | null): string | null {
  const map = new Map(
    (process.env.DEMO_CALL_PHONES || "").split(",").map((p) => p.split("=").map((x) => x.trim())).filter((p) => p.length === 2) as [string, string][],
  );
  return e164(map.get(name) || process.env.DEMO_CUSTOMER_PHONE || phone);
}

function maskPhone(p: string): string {
  return p.length > 6 ? `${p.slice(0, 5)}•••••${p.slice(-3)}` : p;
}

export async function placePhoneCall(callId: number, to: string): Promise<{ sid: string; to: string }> {
  const e = process.env;
  const base = e.CALL_PUBLIC_URL!.replace(/\/$/, "");
  const ws = base.replace(/^http/, "ws");
  const secret = bridgeSecret();
  const twiml = `<Response><Connect><Stream url="${ws}/twilio/stream"><Parameter name="call_id" value="${callId}"/><Parameter name="secret" value="${secret}"/></Stream></Connect></Response>`;
  const form = new URLSearchParams({
    To: to, From: e.TWILIO_FROM_NUMBER!, Twiml: twiml, Timeout: "30",
    StatusCallback: `${base}/twilio/status?call_id=${callId}&token=${encodeURIComponent(secret)}`,
    StatusCallbackMethod: "POST",
  });
  for (const ev of ["initiated", "ringing", "answered", "completed"]) form.append("StatusCallbackEvent", ev);
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${e.TWILIO_ACCOUNT_SID}/Calls.json`, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${e.TWILIO_ACCOUNT_SID}:${e.TWILIO_AUTH_TOKEN}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as { sid?: string; message?: string };
  if (!res.ok || !body.sid) throw new Error(`Twilio refused the call: ${body.message ?? res.status}`);
  return { sid: body.sid, to: maskPhone(to) };
}
