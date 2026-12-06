"use client";

import clsx from "clsx";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Keyboard, Mic, Send, Undo2, Volume2, VolumeX, X, MessageCircle, Square } from "lucide-react";
import type { Turn } from "@/lib/agent";
import { api, useLiveEvents } from "@/lib/client";
import { activeLive, startLive, type LiveHandle, type LiveState } from "@/lib/live";
import { AnswerCards } from "./answer-cards";

/**
 * The voice assistant, on Gemini Live. Tapping the mic opens a live voice session: Gemini hears the
 * owner (Hindi, Hinglish, English, Devanagari…), hands their exact words to the shop's own agent
 * through the `hisaab` tool, and speaks the agent's reply word for word. The agent decides
 * everything (confirmations, limits, numbers from the shop's data); Gemini Live is the ears and
 * the voice. The owner can interrupt it at any time. Typing works too.
 */

interface Ctx {
  say: (text: string) => void;
  openTyping: () => void;
  busy: boolean;
}

const AssistantCtx = createContext<Ctx>({ say: () => {}, openTyping: () => {}, busy: false });
export const useAssistant = () => useContext(AssistantCtx);

const VOICE_LANG: Record<string, string> = { hi: "hi-IN", en: "en-IN", mr: "mr-IN", gu: "gu-IN", kn: "kn-IN", ta: "ta-IN", te: "te-IN", bn: "bn-IN", pa: "pa-IN", ml: "ml-IN", od: "or-IN" };

const SYSTEM = `You are the voice of "Hisaab Bolo", a helper for a small shop in India. You are only the ears and the voice; a separate shop system does all the work and knows all the numbers.

Rules:
1. Every time the owner finishes saying something, call the tool "hisaab" with "text" = exactly what they said, in their own words (Hindi, Hinglish, English or any Indian language; Devanagari or Roman script are both fine). Do this even for short answers like "haan", "nahi", "Sharma wala", "galat hai".
2. Then speak the "speech" field of the tool result out loud, word for word, and nothing else. Do not add greetings, comments, numbers or questions of your own. Do not translate it.
3. If "speech" is empty, say nothing.
4. Never answer from your own knowledge and never make up an amount, name or date. If unsure, still call the tool.
5. A message that starts with "SAY:" comes from the app, not the owner: speak the rest of it exactly and do not call any tool.
6. Speak naturally, warmly and quickly, like a helpful shop assistant.`;

export function AssistantProvider({ children }: { children: React.ReactNode }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<LiveState>("closed");
  const [heard, setHeard] = useState("");
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [undoLeft, setUndoLeft] = useState(0);
  const handle = useRef<LiveHandle | null>(null);
  const watched = useRef<Set<number>>(new Set());
  const lastLang = useRef<string>("hi");
  const scroller = useRef<HTMLDivElement>(null);
  const mutedRef = useRef(false);
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Read the saved mute setting once on mount (localStorage is only available in the browser).
    try {
      const m = localStorage.getItem("hb_muted") === "1";
      mutedRef.current = m;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMuted(m);
    } catch { /* private mode */ }
  }, []);

  /** Close the live session after two quiet minutes, so a forgotten tab doesn't keep the mic open. */
  const touch = useCallback(() => {
    if (idle.current) clearTimeout(idle.current);
    idle.current = setTimeout(() => handle.current?.stop(), 120_000);
  }, []);

  /** Speak a reply that didn't come through the live tool (typed text, button taps, background results). */
  const speakOut = useCallback((t: Turn) => {
    if (mutedRef.current || !t.speech) return;
    const lv = activeLive();
    if (lv) { lv.sendText(`SAY: ${t.speech}`); return; }
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(t.speech);
    u.lang = VOICE_LANG[t.lang] ?? "hi-IN";
    const voices = window.speechSynthesis.getVoices();
    const v = voices.find((x) => x.lang === u.lang) ?? voices.find((x) => x.lang.startsWith(u.lang.slice(0, 2)));
    if (v) u.voice = v;
    u.rate = 1.02;
    window.speechSynthesis.speak(u);
  }, []);

  const push = useCallback((t: Turn) => {
    lastLang.current = t.lang;
    setTurns((prev) => [...prev.slice(-7), t]);
    setOpen(true);
    if (t.watch_quotes) watched.current.add(t.watch_quotes);
    if (t.undo) setUndoLeft(10);
    if (t.open_url) {
      // WhatsApp opens on the owner's phone with the message filled in.
      const w = window.open(t.open_url, "_blank", "noopener");
      if (!w) console.info("popup blocked; the button in the reply opens WhatsApp");
    }
  }, []);

  /** Send one sentence to the shop's agent. */
  const ask = useCallback(async (text: string): Promise<Turn> => {
    setBusy(true);
    try {
      return await api<Turn>("/api/agent", { body: { text } });
    } catch (e) {
      return { id: crypto.randomUUID(), lang: "en", display: (e as Error).message, speech: "", cards: [], engine: "basic" };
    } finally {
      setBusy(false);
    }
  }, []);

  const say = useCallback(async (text: string) => {
    const clean = text.trim();
    if (!clean || busy) return;
    setOpen(true);
    handle.current?.hush();
    const t = await ask(clean);
    push(t);
    speakOut(t);
  }, [busy, ask, push, speakOut]);

  // Supplier quote rounds finish in the background; speak the comparison when they do.
  useLiveEvents((e) => {
    if (e.type === "quotes" && e.status === "done" && e.requestId && watched.current.has(e.requestId)) {
      watched.current.delete(e.requestId);
      void api<Turn>("/api/agent/quotes-summary", { body: { request_id: e.requestId, lang: lastLang.current } })
        .then((t) => { push(t); speakOut(t); })
        .catch(() => {});
    }
  });

  useEffect(() => {
    if (undoLeft <= 0) return;
    const t = setTimeout(() => setUndoLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [undoLeft]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [turns, busy, heard]);

  useEffect(() => () => handle.current?.stop(), []);

  const stopLive = useCallback(() => {
    handle.current?.stop();
    handle.current = null;
    if (idle.current) clearTimeout(idle.current);
  }, []);

  const startVoice = useCallback(async () => {
    window.speechSynthesis?.cancel();
    setOpen(true);
    setTyping(false);
    setHeard("");
    try {
      handle.current = await startLive({
        systemInstruction: SYSTEM,
        tools: [{
          name: "hisaab",
          description: "Send what the shop owner just said to the shop system. Returns the reply to speak.",
          parametersJsonSchema: {
            type: "object",
            properties: { text: { type: "string", description: "Exactly what the owner said, in their own words." } },
            required: ["text"],
          },
        }],
        onToolCall: async (_name, args) => {
          touch();
          const text = String(args.text ?? "").trim();
          if (!text) return { speech: "" };
          setHeard("");
          const t = await ask(text);
          push(t);
          return { speech: mutedRef.current ? "" : t.speech };
        },
        onUserText: (text, final) => { touch(); setHeard(final ? "" : text); },
        onLevel: setLevel,
        onState: (s) => {
          setLive(s);
          if (s === "closed") { setLevel(0); setHeard(""); handle.current = null; }
        },
        onError: (message) => push({ id: crypto.randomUUID(), lang: "en", display: message, speech: "", cards: [], engine: "basic" }),
      });
      touch();
    } catch (e) {
      setLive("closed");
      push({ id: crypto.randomUUID(), lang: "en", display: (e as Error).message, speech: "", cards: [], engine: "basic" });
      setTyping(true);
    }
  }, [ask, push, touch]);

  const tapMic = () => {
    if (live === "connecting") return;
    if (live !== "closed") { stopLive(); return; }
    void startVoice();
  };

  const toggleMute = () => {
    const m = !muted;
    setMuted(m);
    mutedRef.current = m;
    try { localStorage.setItem("hb_muted", m ? "1" : "0"); } catch { /* ignore */ }
    if (m) { window.speechSynthesis?.cancel(); handle.current?.hush(); }
  };

  const close = () => {
    setOpen(false);
    setTyping(false);
    stopLive();
  };

  const latest = turns[turns.length - 1];
  const undo = async () => {
    if (!latest?.undo) return;
    await api("/api/agent/undo", { body: { action_id: latest.undo.action_id } });
    setUndoLeft(0);
    void say("galat hai");
  };

  const on = live !== "closed";
  const scale = 1 + level * 0.35;

  return (
    <AssistantCtx.Provider value={{ say, openTyping: () => { setOpen(true); setTyping(true); }, busy }}>
      {children}

      {/* Conversation sheet */}
      {open ? (
        <div className="absolute inset-x-0 bottom-0 top-16 z-30 flex flex-col">
          <div className="absolute inset-0 -top-16 bg-ink/25" onClick={close} />
          <div className="sheet-up relative mt-auto flex max-h-full flex-col rounded-t-3xl bg-bg shadow-[0_-10px_40px_rgba(0,0,0,0.18)]">
            <div className="flex items-center gap-2 px-4 pb-1 pt-3">
              <div className="mx-auto h-1 w-10 rounded-full bg-line" />
            </div>
            <div className="flex items-center px-4 pb-2">
              <MessageCircle size={16} className="text-brand" />
              <span className="ml-1.5 text-sm font-bold">Hisaab</span>
              <span className="ml-2 text-[11px] text-muted">
                {on ? "Gemini Live" : latest?.engine === "gemini" ? "Gemini" : latest ? "basic mode" : ""}
              </span>
              <div className="ml-auto flex items-center gap-1">
                <button onClick={toggleMute} className="rounded-full p-2 text-muted hover:bg-paper" aria-label={muted ? "Unmute" : "Mute"}>
                  {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
                </button>
                <button onClick={() => setTyping((t) => !t)} className={clsx("rounded-full p-2 hover:bg-paper", typing ? "text-brand" : "text-muted")} aria-label="Type instead">
                  <Keyboard size={18} />
                </button>
                <button onClick={close} className="rounded-full p-2 text-muted hover:bg-paper" aria-label="Close"><X size={18} /></button>
              </div>
            </div>
            <div ref={scroller} className="no-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-40">
              {turns.length === 0 && !busy && !heard ? (
                <div className="rounded-2xl bg-paper p-4 text-sm text-muted">
                  {on ? "Boliye… try: “Aaj kitna aaya?”" : "Tap the mic and speak in Hindi, Hinglish or English. Try: “Aaj kitna aaya?”"}
                </div>
              ) : null}
              {turns.map((t, i) => {
                const isLast = i === turns.length - 1;
                return (
                  <div key={t.id} className={clsx("rise", !isLast && "opacity-60")}>
                    <div className="rounded-2xl rounded-tl-md bg-paper px-3.5 py-2.5 text-[15px] leading-snug shadow-sm">{t.display}</div>
                    {t.cards.length ? <AnswerCards cards={t.cards} onSay={(p) => void say(p)} /> : null}
                    {isLast && t.confirm && !busy ? (
                      <div className="mt-2 flex gap-2 pr-[76px]">
                        <button onClick={() => void say("haan")} className="h-11 flex-1 rounded-xl bg-brand text-[15px] font-bold text-white active:scale-[0.98]">{t.confirm.yes}</button>
                        <button onClick={() => void say("nahi")} className="h-11 flex-1 rounded-xl border border-line bg-paper text-[15px] font-bold active:scale-[0.98]">{t.confirm.no}</button>
                      </div>
                    ) : null}
                    {isLast && t.choices?.length && !busy ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        {t.choices.map((c) => (
                          <button key={c.value} onClick={() => void say(c.value)} className="h-10 rounded-xl border border-brand/40 bg-paper px-4 text-sm font-semibold text-brand-ink">{c.label}</button>
                        ))}
                      </div>
                    ) : null}
                    {isLast && t.open_url ? (
                      <a href={t.open_url} target="_blank" rel="noreferrer" className="mt-2 inline-flex h-9 items-center rounded-xl bg-[#25D366] px-3 text-sm font-semibold text-white">Open WhatsApp</a>
                    ) : null}
                    {isLast && t.undo && undoLeft > 0 ? (
                      <button onClick={undo} className="ml-2 mt-2 inline-flex h-9 items-center gap-1 rounded-xl border border-line bg-paper px-3 text-sm font-semibold">
                        <Undo2 size={14} /> Undo ({undoLeft}s)
                      </button>
                    ) : null}
                  </div>
                );
              })}
              {heard ? (
                <div className="ml-auto max-w-[85%] rounded-2xl rounded-tr-md bg-brand-soft px-3.5 py-2 text-[14px] text-brand-ink">{heard}</div>
              ) : null}
              {busy ? (
                <div className="flex w-16 items-center justify-center gap-1 rounded-2xl bg-paper px-3 py-3 text-muted shadow-sm">
                  <span className="dot h-1.5 w-1.5 rounded-full bg-current" /><span className="dot h-1.5 w-1.5 rounded-full bg-current" /><span className="dot h-1.5 w-1.5 rounded-full bg-current" />
                </div>
              ) : null}
            </div>
            {typing ? (
              <form
                onSubmit={(e) => { e.preventDefault(); const v = typed; setTyped(""); void say(v); }}
                className="absolute inset-x-0 bottom-0 flex gap-2 border-t border-line bg-paper p-3 pr-[84px]"
              >
                <input
                  autoFocus
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder="Type here, e.g. Ramesh ko 200 udhaar"
                  className="h-11 min-w-0 flex-1 rounded-xl border border-line bg-bg px-3 text-[15px] outline-none focus:border-brand"
                />
                <button className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand text-white" aria-label="Send"><Send size={18} /></button>
              </form>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Live status pill */}
      {on && !typing ? (
        <div className="rise absolute bottom-[96px] left-4 right-[88px] z-40 flex items-center gap-2 rounded-2xl bg-ink px-3.5 py-2.5 text-[13px] font-semibold text-white shadow-xl">
          <span className={clsx("h-2 w-2 rounded-full", live === "speaking" ? "bg-brand-soft" : "animate-pulse bg-accent")} />
          {live === "connecting" ? "Connecting to Gemini Live…" : live === "speaking" ? "Speaking… (just talk to interrupt)" : busy ? "Working on it…" : "Listening… bolo"}
        </div>
      ) : null}

      {/* Floating mic */}
      <button
        onClick={tapMic}
        aria-label={on ? "Stop voice" : "Speak"}
        className={clsx(
          "absolute bottom-[84px] right-4 z-40 flex h-[60px] w-[60px] items-center justify-center rounded-full text-white shadow-[0_10px_24px_-6px_rgba(15,110,95,0.7)] transition-colors",
          on ? "bg-accent" : busy ? "bg-brand-ink" : "bg-brand",
        )}
      >
        {on && live !== "connecting" ? (
          <>
            <span className="pulse-ring absolute inset-0 rounded-full bg-accent" />
            <span className="absolute inset-0 rounded-full bg-accent/40 transition-transform duration-75" style={{ transform: `scale(${scale + 0.15})` }} />
          </>
        ) : null}
        {live === "connecting" ? (
          <span className="flex gap-0.5"><span className="dot h-1.5 w-1.5 rounded-full bg-white" /><span className="dot h-1.5 w-1.5 rounded-full bg-white" /><span className="dot h-1.5 w-1.5 rounded-full bg-white" /></span>
        ) : on ? (
          <Square size={20} className="relative" fill="currentColor" />
        ) : (
          <Mic size={26} className="relative" />
        )}
      </button>
    </AssistantCtx.Provider>
  );
}
