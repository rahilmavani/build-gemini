# Hisaab Bolo

**A Gemini Live voice helper for small shop owners in India.** The owner talks in Hindi, Hinglish, English or their own language, and Hisaab Bolo does the work. It makes bills with a UPI QR and writes udhaar (credit) after checking limits. It calls customers to collect money, calls suppliers to find the best rate, and answers "aaj kitna aaya?" out loud.

Voice runs on **Gemini Live**: you talk, it talks back, and you can cut in any time. **Gemini** turns each sentence into one exact action. Every number it says comes from the shop's own records, never from the model.

Built for *Build with Gemini* (YourStory × Google Cloud × Hack2skill).

## Run it

```bash
cp .env.example .env      # add GEMINI_API_KEY (https://aistudio.google.com/apikey)
docker compose up --build
```

Then open **http://localhost:3000**. Demo data loads on first start. Without a key the app still runs in basic mode (typing only).

| Login | PIN | Can do |
|---|---|---|
| Mahesh Gupta (owner) | `1234` | Everything |
| Raju (staff) | `1111` | Bills, udhaar, payments, look up dues |
| Meena (staff) | `2222` | Same as Raju |

Without Docker: `npm install && npm run dev`. This needs Node 22.13+ or 24 because the app uses the built-in `node:sqlite`.

## How to talk to it

1. Tap the green **mic** (bottom right). Allow the mic the first time.
2. Just talk. Gemini Live hears you and answers out loud, and the reply also shows as a card. Talk over it to interrupt.
3. Anything that saves, sends or calls waits for **"haan"** (or a tap on Yes).
4. Tap the mic again to stop. You can also type with the keyboard icon.

| Say | What happens |
|---|---|
| `2 kilo cheeni, ek Fortune tel, do Parle-G, Verma ji ke liye` | Bill with UPI QR, then "WhatsApp pe bhej du?", then WhatsApp opens with the bill |
| `Ramesh ko 340 udhaar likho` | "Kaunsa Ramesh? Sharma ya Patel?" → "Sharma" → "limit ₹1,500 hai, total ₹1,590 ho jayega. Phir bhi likhu?" |
| `Sunita ka har mahine 1 tareekh ko 800` | Recurring due: the bill goes out 3 days early, with one reminder after the grace days |
| `Jinka 15 din se zyada baaki hai, sabko yaad dila do` | Lists who owes, then reminder calls with transcripts and promises |
| `20 kilo chawal, 10 litre tel chahiye` | Calls all 3 suppliers at once and compares price, delivery and credit days |
| `Agarwal ko match karne bolo` | Asks the regular supplier to match the best rate |
| `Aaj kitna aaya?` / `Is hafte kaisa gaya?` | Spoken answer, numbers and a chart |
| `Sunita ne saade teen sau diye` → `nahi, 400` | Records the payment, corrected by voice before saving |
| `galat hai` | Undoes the last action (within 10 seconds) |

**AI reminder call on Gemini Live:** open a customer who owes money and tap **AI call (Gemini Live)**. Gemini plays the shop's caller and you answer as the customer. It reminds you of the amount and asks when you'll pay. It can send the payment link, and it saves the promise date. The transcript appears line by line, and the result shows on the bill, the customer page and Home.

## Features

**Voice**
- Gemini Live on every screen. It speaks native-audio Hindi and Indian English, and you can interrupt it.
- Understands Hindi, Hinglish, English and Devanagari. Gujarati, Marathi, Kannada, Tamil and more are answered in the same language.
- Understands spoken numbers: "dedh sau", "saade teen sau", "paanch sau bees", "two-fifty".
- Matches names loosely ("Rames" finds Ramesh) and asks "kaunsa?" when two customers match. Asks the price of an unknown item once.

**Guardrails**
- One action per sentence. It answers only what was asked and stays on shop work.
- Gemini Live is only the ears and the voice. It passes the owner's exact words to the shop's agent, which decides everything. It then speaks the agent's reply word for word.
- Every write reads the name and amount back and waits for "haan". "Nahi, 430" corrects the amount.
- Numbers in replies come from the shop's data, never from the model. Translations are checked so no number changes.
- Undo works for 10 seconds. Owner rules: staff udhaar limit, calling hours, do-not-call customers.

**Shop screens**
- **Home:** today / week / month collection, a 7/30/90-day chart, busiest hours, alerts, who to call today, dues, a staff summary and the latest payments.
- **Customers:** search, profile with payment habit, badges, a 6-month chart, udhaar khata, bills, calls, credit limit, recurring dues, edit, and merging duplicates.
- **Bills:** create by voice or form, GST number for B2B, UPI QR and pay link, WhatsApp or email, reminders, AI call, mark paid, cancel and history. A bill turns **Paid** live when the customer pays.
- **Suppliers:** what you owe each supplier, past orders, live rate comparison, and ordering at the best rates.
- **Staff accounts:** staff udhaar above the limit needs the owner's approval, by voice or a tap.
- **Customer pay page** (`/pay/...`): the bill, a QR code, and "pay with any UPI app".

## How it's built

- **Next.js 16** (App Router, TypeScript, Tailwind) for the app and its API, in one container. It deploys to **Cloud Run**.
- **SQLite** (`node:sqlite`) stores the shop data. Money is integer paise, and times are shown in IST.
- **Voice pipeline:**
  1. The browser mic streams 16 kHz PCM to **Gemini Live** through a short-lived token from `/api/live-token`, so the API key stays on the server.
  2. Gemini Live calls the `hisaab` tool with the owner's words.
  3. `/api/agent` runs the shop's agent: **Gemini** structured output turns the words into an intent, then the agent checks permissions, confirms, acts, and fills a reply template with real numbers.
  4. Gemini Live speaks the reply.
- **Phone calls:** the app asks Twilio to ring the customer. Twilio streams the call audio (8 kHz μ-law) to `bridge/call-bridge.mjs`, which converts it and talks to Gemini Live, and plays Gemini's voice back into the call. Gemini's tools `send_payment_link` and `save_outcome` update the app. When the customer talks over Gemini, its audio is cut.
- **Live updates:** server-sent events (`/api/events`) refresh every open screen.
- **Background jobs:** recurring bills go out 3 days ahead. Bills become overdue after the grace days, with one reminder.

```
src/
  lib/live.ts       Gemini Live in the browser: mic → PCM → Live, audio playback, tool calls
  lib/gemini.ts     Gemini client, model picking
  lib/ai.ts         Gemini intent parser and checked translation
  lib/agent.ts      one sentence → one confirmed action, with guardrails, approvals and undo
  lib/parse.ts      built-in parser (no key)
  lib/calls.ts      reminder calls (phone, browser, or demo) and the call queue
  lib/phone.ts      places Twilio calls
  lib/caller.ts     the Gemini caller's instructions and tools
  bridge/call-bridge.mjs     Twilio media stream <-> Gemini Live
  lib/suppliers.ts  parallel supplier calls and rate comparison
  components/assistant.tsx   mic + live session + reply sheet
  components/live-call.tsx   Gemini Live AI reminder call
```

## Deploy to Cloud Run

```bash
gcloud run deploy hisaab-bolo --source . --region asia-south1 --allow-unauthenticated \
  --set-env-vars GEMINI_API_KEY=...,SESSION_SECRET=...,PUBLIC_BASE_URL=https://<service-url> \
  --max-instances 1
```

Keep one instance: the shop's data lives in that instance's SQLite file and reloads demo data on a fresh start.
