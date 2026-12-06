// Hisaab Bolo phone call bridge: Twilio phone call <-> Gemini Live.
//
// The app asks Twilio to ring a customer. When they pick up, Twilio opens a WebSocket here
// (/twilio/stream) and streams the call audio (8 kHz mu-law). We forward it to Gemini Live as 16 kHz
// PCM, play Gemini's voice (24 kHz PCM) back into the call as 8 kHz mu-law, cut Gemini's audio when the
// customer talks over it, and report transcript lines, the payment-link request and the outcome to the
// app (/api/bridge/calls/:id). Twilio's call status (no answer, busy, completed) arrives on /twilio/status.
//
// Run: npm run bridge   (needs GEMINI_API_KEY, TWILIO_*, CALL_PUBLIC_URL pointing here, e.g. an ngrok URL)

import http from "node:http";
import fs from "node:fs";
import { WebSocketServer } from "ws";
import { GoogleGenAI, Modality } from "@google/genai";

if (fs.existsSync(".env")) process.loadEnvFile(".env");
const env = process.env;
const PORT = Number(env.BRIDGE_PORT || 3002);
const APP = (env.NEXT_INTERNAL_URL || "http://localhost:3000").replace(/\/$/, "");
const SECRET = env.CALL_BRIDGE_SECRET || env.SESSION_SECRET || "hisaab-bolo-call-bridge";
const MODEL = env.GEMINI_LIVE_MODEL || "gemini-3.1-flash-live-preview";
const KEY = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
const MAX_CALL_MS = 3 * 60_000;

if (!KEY) console.warn("[bridge] GEMINI_API_KEY is not set; calls will fail.");
const ai = new GoogleGenAI({ apiKey: KEY, httpOptions: { apiVersion: "v1beta" } });

const log = (id, ...a) => console.log(`[bridge${id ? ` call ${id}` : ""}]`, ...a);

// ---------------------------------------------------------------------------
// Talking to the app
// ---------------------------------------------------------------------------

async function app(id, body) {
  const res = await fetch(`${APP}/api/bridge/calls/${id}`, {
    method: body ? "POST" : "GET",
    headers: { "x-bridge-secret": SECRET, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `app ${res.status}`);
  return j;
}

async function hangUp(callSid) {
  if (!callSid || !env.TWILIO_ACCOUNT_SID) return;
  await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls/${callSid}.json`, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ Status: "completed" }),
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Audio: mu-law 8 kHz <-> PCM16
// ---------------------------------------------------------------------------

const MU_DECODE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const sign = u & 0x80, exp = (u >> 4) & 0x07, man = u & 0x0f;
  const s = (((man << 3) + 0x84) << exp) - 0x84;
  MU_DECODE[i] = sign ? -s : s;
}

function muEncode(sample) {
  const BIAS = 0x84, CLIP = 32635;
  let sign = (sample >> 8) & 0x80;
  if (sign) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exp > 0; exp--, mask >>= 1);
  const man = (sample >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | man) & 0xff;
}

/** Twilio mu-law 8 kHz (base64) -> PCM16 16 kHz (base64) for Gemini. */
function twilioToGemini(b64) {
  const mu = Buffer.from(b64, "base64");
  const out = new Int16Array(mu.length * 2);
  for (let i = 0; i < mu.length; i++) {
    const a = MU_DECODE[mu[i]];
    const b = i + 1 < mu.length ? MU_DECODE[mu[i + 1]] : a;
    out[2 * i] = a;
    out[2 * i + 1] = (a + b) >> 1;
  }
  return Buffer.from(out.buffer).toString("base64");
}

/** Gemini PCM16 (24 kHz, base64) -> Twilio mu-law 8 kHz (base64). */
function geminiToTwilio(b64, rate) {
  const pcm = Buffer.from(b64, "base64");
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  const step = rate / 8000;
  const n = Math.floor(samples.length / step);
  const mu = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const start = Math.floor(i * step), end = Math.min(samples.length, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    mu[i] = muEncode(Math.round(sum / Math.max(1, end - start)));
  }
  return mu.toString("base64");
}

// ---------------------------------------------------------------------------
// One phone call
// ---------------------------------------------------------------------------

function handleCall(ws) {
  let callId = null, callSid = null, streamSid = null, session = null;
  let closed = false, outcomeSaved = false, byeMarkSent = false;
  let userText = "", modelText = "";
  let maxTimer = null;

  const send = (msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };

  const finish = async (why) => {
    if (closed) return;
    closed = true;
    clearTimeout(maxTimer);
    log(callId, "ending:", why);
    try { session?.close(); } catch { /* closed */ }
    if (callId) await app(callId, { action: "end" }).catch(() => {});
    await hangUp(callSid);
    try { ws.close(); } catch { /* closed */ }
  };

  const flush = () => {
    if (userText.trim()) void app(callId, { action: "line", role: "customer", text: userText.trim() }).catch(() => {});
    if (modelText.trim()) void app(callId, { action: "line", role: "agent", text: modelText.trim() }).catch(() => {});
    userText = "";
    modelText = "";
  };

  const onGemini = async (m) => {
    const sc = m.serverContent;
    if (sc?.interrupted) send({ event: "clear", streamSid }); // the customer talked over Gemini
    if (sc?.inputTranscription?.text) userText += sc.inputTranscription.text;
    if (sc?.outputTranscription?.text) modelText += sc.outputTranscription.text;
    for (const p of sc?.modelTurn?.parts ?? []) {
      if (p.inlineData?.data && p.inlineData.mimeType?.startsWith("audio/")) {
        const rate = Number(p.inlineData.mimeType.match(/rate=(\d+)/)?.[1] ?? 24000);
        send({ event: "media", streamSid, media: { payload: geminiToTwilio(p.inlineData.data, rate) } });
      }
    }
    if (sc?.turnComplete || sc?.interrupted) {
      flush();
      if (sc.turnComplete && outcomeSaved && !byeMarkSent) {
        // Hang up once Twilio has played the goodbye.
        byeMarkSent = true;
        send({ event: "mark", streamSid, mark: { name: "bye" } });
        setTimeout(() => void finish("goodbye (timeout)"), 15_000);
      }
    }
    const calls = m.toolCall?.functionCalls ?? [];
    if (calls.length) {
      flush();
      const functionResponses = await Promise.all(calls.map(async (c) => {
        let response;
        try {
          if (c.name === "send_payment_link") response = await app(callId, { action: "link" });
          else if (c.name === "save_outcome") {
            response = { ...(await app(callId, { action: "outcome", ...(c.args ?? {}) })), next: "Say a short thank-you and goodbye." };
            outcomeSaved = true;
          } else response = { error: "unknown tool" };
        } catch (e) {
          response = { error: e.message };
        }
        log(callId, "tool", c.name, JSON.stringify(c.args ?? {}), "->", JSON.stringify(response).slice(0, 120));
        return { id: c.id, name: c.name, response };
      }));
      if (!closed) session?.sendToolResponse({ functionResponses });
    }
  };

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.event === "start") {
      streamSid = msg.start.streamSid;
      callSid = msg.start.callSid;
      const p = msg.start.customParameters ?? {};
      if (p.secret !== SECRET) { log(null, "rejected stream: bad secret"); return void finish("bad secret"); }
      callId = Number(p.call_id);
      log(callId, "picked up, connecting Gemini Live", MODEL);
      maxTimer = setTimeout(() => void finish("max duration"), MAX_CALL_MS);
      try {
        const setup = await app(callId);
        await app(callId, { action: "status", status: "in-progress" });
        session = await ai.live.connect({
          model: MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: setup.prompt,
            tools: [{ functionDeclarations: setup.tools }],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: env.GEMINI_CALL_VOICE || "Aoede" } } },
          },
          callbacks: {
            onmessage: (m) => { void onGemini(m); },
            onerror: (e) => { log(callId, "gemini error", e.message); void finish("gemini error"); },
            onclose: (e) => { if (!closed && e.code !== 1000) { log(callId, "gemini closed", e.code, e.reason); void finish("gemini closed"); } },
          },
        });
        session.sendClientContent({ turns: [{ role: "user", parts: [{ text: setup.kickoff }] }], turnComplete: true });
      } catch (e) {
        log(callId, "setup failed:", e.message);
        void finish("setup failed");
      }
    } else if (msg.event === "media") {
      if (session && !closed && msg.media?.payload) {
        session.sendRealtimeInput({ audio: { data: twilioToGemini(msg.media.payload), mimeType: "audio/pcm;rate=16000" } });
      }
    } else if (msg.event === "mark") {
      if (msg.mark?.name === "bye") setTimeout(() => void finish("goodbye played"), 600);
    } else if (msg.event === "stop") {
      void finish("caller hung up");
    }
  });
  ws.on("close", () => void finish("stream closed"));
  ws.on("error", () => void finish("stream error"));
}

// ---------------------------------------------------------------------------
// HTTP (status callbacks) + WebSocket (media streams)
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, model: MODEL }));
  }
  if (req.method === "POST" && url.pathname === "/twilio/status") {
    let body = "";
    for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const id = Number(url.searchParams.get("call_id"));
    if (url.searchParams.get("token") === SECRET && id) {
      const status = f.get("CallStatus") || "";
      log(id, "twilio status:", status);
      await app(id, { action: "status", status }).catch((e) => log(id, "status relay failed", e.message));
    }
    res.writeHead(204);
    return res.end();
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, path: "/twilio/stream" });
wss.on("connection", handleCall);
server.listen(PORT, () => log(null, `listening on :${PORT} (app: ${APP}, model: ${MODEL})`));
