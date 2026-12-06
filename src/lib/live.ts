"use client";

import { GoogleGenAI, Modality, type FunctionDeclaration, type LiveServerMessage, type Session } from "@google/genai";

/**
 * Gemini Live in the browser: the mic streams 16 kHz PCM to Gemini, Gemini's voice (24 kHz PCM)
 * plays back, and tool calls are handed to the page. The server only mints a short-lived token
 * (/api/live-token); the API key never reaches the browser. Only one live session runs at a time.
 */

export interface LiveOptions {
  systemInstruction: string;
  tools: FunctionDeclaration[];
  onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** What the person is saying (partial while speaking, final at the end of their turn). */
  onUserText?: (text: string, final: boolean) => void;
  /** What Gemini is saying, sentence by sentence. */
  onModelText?: (text: string, final: boolean) => void;
  onLevel?: (level: number) => void;
  onState?: (s: LiveState) => void;
  onError?: (message: string) => void;
  voice?: string;
  /** Sent right after connecting, e.g. to make the caller speak first. */
  kickoff?: string;
  /** Audio contexts made in the click handler (see primeAudio). */
  audio?: LiveAudio;
  /** A model turn ended; `spoke` is false when no audio came back for it. */
  onTurnEnd?: (spoke: boolean) => void;
}

export type LiveState = "connecting" | "listening" | "thinking" | "speaking" | "closed";

export interface LiveAudio { mic: AudioContext; out: AudioContext }

/** Call this synchronously inside the tap/click handler, before any await: browsers only let audio
 * start from a user gesture, otherwise Gemini's voice stays silent. */
export function primeAudio(): LiveAudio {
  const mic = new AudioContext();
  const out = new AudioContext();
  void mic.resume().catch(() => {});
  void out.resume().catch(() => {});
  return { mic, out };
}

export interface LiveHandle {
  /** Ask the model to say something (an app message, not the user). */
  sendText: (text: string) => void;
  /** Stop the voice that is playing (barge-in from a tap). */
  hush: () => void;
  stop: () => void;
  readonly open: boolean;
}

let active: LiveHandle | null = null;

export function activeLive(): LiveHandle | null {
  return active?.open ? active : null;
}

const WORKLET = `
class Mic extends AudioWorkletProcessor {
  constructor() { super(); this.ratio = sampleRate / 16000; this.t = 0; this.buf = new Int16Array(1600); this.n = 0; this.sum = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    while (this.t < ch.length) {
      const v = Math.max(-1, Math.min(1, ch[Math.floor(this.t)]));
      this.sum += v * v;
      this.buf[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === this.buf.length) {
        this.port.postMessage({ pcm: this.buf.buffer.slice(0), level: Math.sqrt(this.sum / this.n) });
        this.n = 0; this.sum = 0;
      }
      this.t += this.ratio;
    }
    this.t -= ch.length;
    return true;
  }
}
registerProcessor("hb-mic", Mic);
`;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
}

export async function startLive(o: LiveOptions): Promise<LiveHandle> {
  active?.stop();
  o.onState?.("connecting");

  const tok = await fetch("/api/live-token", { method: "POST" });
  const tj = (await tok.json().catch(() => ({}))) as { token?: string; model?: string; error?: string };
  if (!tok.ok || !tj.token || !tj.model) throw new Error(tj.error ?? "Live voice is not available");

  // Mic first, so a refused permission fails fast and clearly.
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    throw new Error("Mic permission is needed for voice. Allow the mic, or type instead.");
  }

  const micCtx = o.audio?.mic ?? new AudioContext();
  const outCtx = o.audio?.out ?? new AudioContext();
  await Promise.all([micCtx.resume(), outCtx.resume()]).catch(() => {});
  await micCtx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" })));
  const src = micCtx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(micCtx, "hb-mic");
  const sink = micCtx.createGain();
  sink.gain.value = 0;
  src.connect(node);
  node.connect(sink).connect(micCtx.destination);

  let open = true;
  let session: Session | null = null;
  let nextAt = 0;
  const playing = new Set<AudioBufferSourceNode>();
  let userText = "";
  let modelText = "";
  let turnAudio = false;

  const hush = () => {
    playing.forEach((s) => { try { s.stop(); } catch { /* already */ } });
    playing.clear();
    nextAt = 0;
  };

  const play = (b64: string, mime: string) => {
    turnAudio = true;
    if (outCtx.state === "suspended") void outCtx.resume().catch(() => {});
    const rate = Number(mime.match(/rate=(\d+)/)?.[1] ?? 24000);
    const pcm = fromBase64(b64);
    if (!pcm.length) return;
    const buf = outCtx.createBuffer(1, pcm.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;
    const s = outCtx.createBufferSource();
    s.buffer = buf;
    s.connect(outCtx.destination);
    const at = Math.max(outCtx.currentTime + 0.02, nextAt);
    s.start(at);
    nextAt = at + buf.duration;
    playing.add(s);
    o.onState?.("speaking");
    s.onended = () => {
      playing.delete(s);
      if (!playing.size && open) o.onState?.("listening");
    };
  };

  const stop = () => {
    if (!open) return;
    open = false;
    hush();
    try { session?.close(); } catch { /* closed */ }
    node.port.onmessage = null;
    stream.getTracks().forEach((t) => t.stop());
    void micCtx.close().catch(() => {});
    void outCtx.close().catch(() => {});
    o.onLevel?.(0);
    o.onState?.("closed");
    if (active === handle) active = null;
  };

  const onMessage = async (m: LiveServerMessage) => {
    const sc = m.serverContent;
    if (sc?.interrupted) hush();
    if (sc?.inputTranscription?.text) {
      userText += sc.inputTranscription.text;
      o.onUserText?.(userText.trim(), false);
    }
    if (sc?.outputTranscription?.text) {
      modelText += sc.outputTranscription.text;
      o.onModelText?.(modelText.trim(), false);
    }
    for (const p of sc?.modelTurn?.parts ?? []) {
      if (p.inlineData?.data && p.inlineData.mimeType?.startsWith("audio/")) play(p.inlineData.data, p.inlineData.mimeType);
    }
    if (sc?.turnComplete || sc?.interrupted) {
      if (userText.trim()) o.onUserText?.(userText.trim(), true);
      if (modelText.trim()) o.onModelText?.(modelText.trim(), true);
      if (sc.turnComplete) o.onTurnEnd?.(turnAudio);
      userText = "";
      modelText = "";
      turnAudio = false;
    }
    const calls = m.toolCall?.functionCalls ?? [];
    if (calls.length) {
      // The person's words so far belong to this turn; flush them before acting.
      if (userText.trim()) { o.onUserText?.(userText.trim(), true); userText = ""; }
      o.onState?.("thinking");
      const responses = await Promise.all(calls.map(async (c) => {
        let response: Record<string, unknown>;
        try {
          response = await o.onToolCall(c.name ?? "", (c.args ?? {}) as Record<string, unknown>);
        } catch (e) {
          response = { error: (e as Error).message };
        }
        return { id: c.id, name: c.name, response };
      }));
      if (open) session?.sendToolResponse({ functionResponses: responses });
    }
    if (m.goAway) o.onError?.("Voice session is ending; tap the mic to continue.");
  };

  const ai = new GoogleGenAI({ apiKey: tj.token, httpOptions: { apiVersion: "v1alpha" } });
  try {
    session = await ai.live.connect({
      model: tj.model,
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction: o.systemInstruction,
        tools: o.tools.length ? [{ functionDeclarations: o.tools }] : undefined,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voice ?? "Kore" } } },
      },
      callbacks: {
        onopen: () => o.onState?.("listening"),
        onmessage: (m) => { void onMessage(m); },
        onerror: (e) => { o.onError?.(e.message || "Voice connection error"); stop(); },
        onclose: (e) => { if (open && e.code !== 1000) o.onError?.(e.reason || "Voice session closed"); stop(); },
      },
    });
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    void micCtx.close().catch(() => {});
    void outCtx.close().catch(() => {});
    o.onState?.("closed");
    throw new Error(`Couldn't connect to Gemini Live: ${(e as Error).message}`);
  }

  node.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; level: number }>) => {
    if (!open) return;
    o.onLevel?.(Math.min(1, ev.data.level * 6));
    session?.sendRealtimeInput({ audio: { data: toBase64(ev.data.pcm), mimeType: "audio/pcm;rate=16000" } });
  };

  const handle: LiveHandle = {
    sendText: (text: string) => {
      if (open) session?.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true });
    },
    hush,
    stop,
    get open() { return open; },
  };
  active = handle;
  if (o.kickoff) handle.sendText(o.kickoff);
  return handle;
}
