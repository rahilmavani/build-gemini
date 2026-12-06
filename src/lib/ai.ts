import "server-only";
import { z } from "zod";
import { all } from "./db";
import { INTENT_KINDS, type Intent } from "./intent";
import { LANG_NAMES, type Lang } from "./lang";
import type { Said } from "./replies";
import { gemini, geminiKey, textModels } from "./gemini";

/**
 * Gemini reads what the owner said and turns it into one structured intent. It never writes numbers
 * into replies: replies come from templates filled with the shop's own data. For languages other than
 * Hindi and English, Gemini translates the finished reply, and a guard checks that every number
 * survived the translation unchanged.
 */

export function aiConfigured(): boolean {
  return Boolean(geminiKey());
}

/** JSON Schema for structured output: every object closed, every key required. */
function strictSchema(schema: z.ZodType): Record<string, unknown> {
  const close = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(close);
    if (!n || typeof n !== "object") return n;
    const o = Object.fromEntries(Object.entries(n).filter(([k]) => k !== "$schema").map(([k, v]) => [k, close(v)]));
    if (o.type === "object" && o.properties) {
      o.additionalProperties = false;
      o.required = Object.keys(o.properties as object);
    }
    return o;
  };
  return close(z.toJSONSchema(schema)) as Record<string, unknown>;
}

async function structured<T>(system: string, user: string, schema: z.ZodType<T>, model = textModels()[0]): Promise<T | null> {
  const res = await gemini().models.generateContent({
    model,
    contents: user,
    config: {
      systemInstruction: system,
      responseMimeType: "application/json",
      responseJsonSchema: strictSchema(schema),
      temperature: 0,
      abortSignal: AbortSignal.timeout(15_000),
    },
  });
  const text = res.text ?? "";
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  if (!json) return null;
  const parsed = schema.safeParse(JSON.parse(json));
  return parsed.success ? parsed.data : null;
}

const IntentSchema = z.object({
  kind: z.enum(INTENT_KINDS as [string, ...string[]]),
  lang: z.enum(["hi", "en", "mr", "gu", "kn", "ta", "te", "bn", "pa", "ml", "od"]),
  customer: z.string().nullable(),
  amount: z.number().nullable(),
  items: z.array(z.object({ name: z.string(), qty: z.number(), unit: z.string().nullable() })),
  range: z.object({
    preset: z.enum(["today", "yesterday", "this_week", "last_week", "this_month", "last_month", "last_n_days", "last_n_months"]),
    n: z.number().nullable(),
  }).nullable(),
  frequency: z.enum(["weekly", "monthly"]).nullable(),
  day: z.number().nullable(),
  supplier: z.string().nullable(),
  min_days: z.number().nullable(),
  method: z.enum(["cash", "upi"]).nullable(),
  phone: z.string().nullable(),
  send_via: z.enum(["whatsapp", "email"]).nullable(),
  multiple: z.boolean(),
});

function systemPrompt(): string {
  const items = all<{ name: string; aliases: string; unit: string }>("select name, aliases, unit from items order by name");
  const sups = all<{ name: string }>("select name from suppliers order by name");
  const customers = all<{ name: string }>("select name from customers where merged_into is null order by name");
  return `You turn one sentence from an Indian shop owner into one structured intent for "Hisaab Bolo", a voice assistant for small shops.
The sentence comes from Gemini Live speech recognition. It may be Hindi, Hinglish, English, Marathi, Gujarati, Kannada, Tamil, Telugu, Bengali or mixed, in any script. Names may be misspelled.

Intents:
- create_bill: owner lists items for a customer ("2 kilo cheeni, ek Fortune tel, Verma ji ke liye"). items[] with qty and unit; customer if named; send_via email only if they say email.
- add_udhaar: give credit / write in the khata ("Ramesh ko 340 udhaar likho"). customer + amount.
- record_payment: customer paid money ("Sunita ne 500 diye"). method cash if they say cash/nakad.
- set_limit: credit limit for a customer ("Ramesh ka limit 1500 rakho").
- set_recurring: a fixed due every month or week ("Sunita ka har mahine 1 tareekh ko 800"). frequency, day (day of month 1-31, or weekday 0=Sunday..6=Saturday), amount.
- remind_dues: call everyone who owes ("jinka 15 din se zyada baaki hai sabko yaad dila do"). min_days (default 15).
- call_customer: call one named customer about their dues.
- supplier_quotes: the shop needs stock and wants rates ("20 kilo chawal, 10 litre tel chahiye"). items[]. No customer.
- supplier_match: ask a supplier to match the best rate ("Agarwal ko match karne bolo"). supplier.
- order_best: place the stock order on the best rates ("order kar do").
- sales: money received in a period ("aaj kitna aaya", "is hafte kaisa gaya"). range.
- customer_summary: what one customer paid in a period ("Sunita ne 3 mahine mein kitna diya"). customer + range.
- customer_due: what one customer still owes ("Ramesh ka kitna baaki hai").
- list_dues: who owes money ("kaun kaun baaki hai"). min_days if said.
- add_customer: add a new customer. customer = their name, phone if said.
- set_price: set an item's selling price ("Maggi ka rate 15 hai"). items[0] = the item, amount = price.
- approve / reject: the owner approves or declines a staff request.
- yes / no: a short confirmation or refusal ("haan", "theek hai", "nahi", "ruko"). A correction like "nahi, 430" is kind=yes with amount=430.
- undo: "galat hai", "undo", "wapas lo".
- help: what can you do.
- off_topic: not about this shop's money, customers, bills, stock or suppliers.
- unclear: you cannot tell what they want.

Rules:
- Exactly one intent. If the sentence asks for two different actions, return the first one and set multiple=true.
- Amounts are rupees as numbers. Spoken numbers: "dedh sau"=150, "dhai sau"=250, "saade teen sau"=350, "paanch sau bees"=520, "two-fifty"=250, "do hazaar"=2000.
- Names in Roman letters as the person would write them (रमेश → Ramesh). Use the name exactly as said; do not add a surname that wasn't said.
- Item names: map to the catalog name below when it is clearly the same thing (sugar/chini → Cheeni, oil/tel → Fortune tel). Units: kg, litre, packet, piece.
- range: today, yesterday, this_week, last_week, this_month, last_month, last_n_days (n), last_n_months (n). "3 mahine mein" = last_n_months n=3.
- lang: the language the owner spoke (hi for Hindi and Hinglish, en for English, otherwise the language code).
- Use null for anything not said. items is [] when there are none.

Catalog items: ${items.map((i) => `${i.name} (${i.unit}; also ${i.aliases.split(",").slice(0, 4).join(", ")})`).join("; ")}.
Suppliers: ${sups.map((s) => s.name).join(", ")}.
Customers: ${customers.map((c) => c.name).join(", ")}.`;
}

export async function parseWithGemini(text: string, context: string | null): Promise<{ intent: Intent; lang: Lang } | null> {
  if (!aiConfigured()) return null;
  const user = context ? `The app just asked: "${context}"\nOwner said: ${text}` : `Owner said: ${text}`;
  for (const model of textModels()) {
    try {
      const out = await structured(systemPrompt(), user, IntentSchema, model);
      if (!out) continue;
      const { lang, ...rest } = out;
      return { intent: rest as Intent, lang: lang as Lang };
    } catch (e) {
      const msg = (e as Error).message;
      console.error(`Gemini parse failed on ${model}`, msg.slice(0, 300));
      if (/API key|PERMISSION_DENIED|401|403/.test(msg)) return null;
    }
  }
  return null;
}

const TranslationSchema = z.object({ display: z.string(), speech: z.string() });

function digits(s: string): string[] {
  return (s.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((d) => d.replace(/,/g, "")).sort();
}

/** Translate a finished reply into the owner's language. Falls back to Hindi if numbers change. */
export async function translateReply(said: Said, lang: Lang): Promise<Said | null> {
  if (!aiConfigured() || lang === "hi" || lang === "en") return null;
  try {
    const out = await structured(
      "Translate a short reply from a shop assistant app into the requested Indian language, in that language's own script. Keep every number, ₹ amount, date and person or item name exactly as given (names may stay in Roman letters). Keep it short and natural for a shop owner. display and speech should be the same sentence.",
      `Language: ${LANG_NAMES[lang]}\nReply (English): ${said.display}`, TranslationSchema);
    if (!out) return null;
    if (JSON.stringify(digits(out.display)) !== JSON.stringify(digits(said.display))) {
      console.warn("translation changed a number; keeping Hindi", { from: said.display, to: out.display });
      return null;
    }
    return out;
  } catch (e) {
    console.error("translate failed", (e as Error).message);
    return null;
  }
}
