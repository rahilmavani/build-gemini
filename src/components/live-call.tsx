"use client";

import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import { PhoneOff, PhoneCall } from "lucide-react";
import { api } from "@/lib/client";
import { startLive, type LiveHandle, type LiveState } from "@/lib/live";
import { CallList } from "./calls";

import type { FunctionDeclaration } from "@google/genai";

interface Brief {
  call_id: number; status: string; customer: string; amount: string; days: number;
  prompt: string; tools: FunctionDeclaration[]; kickoff: string;
}

/** A real voice reminder call run by Gemini Live: the shop's AI caller speaks, you answer as the customer. */
export function LiveCall({ callId, onClose }: { callId: number; onClose: () => void }) {
  const [brief, setBrief] = useState<Brief | null>(null);
  const [state, setState] = useState<LiveState>("connecting");
  const [err, setErr] = useState("");
  const [level, setLevel] = useState(0);
  const [saved, setSaved] = useState(false);
  const [greeted, setGreeted] = useState(false);
  const h = useRef<LiveHandle | null>(null);
  const done = useRef(false);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const post = (body: object) => api<Record<string, unknown>>(`/api/calls/${callId}/live`, { body });
    void (async () => {
      try {
        const b = await api<Brief>(`/api/calls/${callId}/live`);
        setBrief(b);
        h.current = await startLive({
          systemInstruction: b.prompt,
          voice: "Aoede",
          kickoff: b.kickoff,
          tools: b.tools,
          onToolCall: async (name, args) => {
            if (name === "send_payment_link") return post({ action: "link" });
            if (name === "save_outcome") {
              const r = await post({ action: "outcome", ...args });
              setSaved(true);
              done.current = true;
              setTimeout(() => h.current?.stop(), 6000);
              return { saved: Boolean(r.saved), next: "Say a short thank-you and goodbye." };
            }
            return { error: "unknown tool" };
          },
          onUserText: (text, final) => { if (final) void post({ action: "line", role: "customer", text }); },
          onModelText: (text, final) => { setGreeted(true); if (final) void post({ action: "line", role: "agent", text }); },
          onLevel: setLevel,
          onState: setState,
          onError: setErr,
        });
      } catch (e) {
        setErr((e as Error).message);
        setState("closed");
        void post({ action: "end" }).catch(() => {});
      }
    })();
    return () => {
      h.current?.stop();
    };
  }, [callId]);

  const hangUp = () => {
    h.current?.stop();
    if (!done.current) void api(`/api/calls/${callId}/live`, { body: { action: "end" } }).catch(() => {});
    done.current = true;
    onClose();
  };

  const live = state !== "closed";
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-ink/40">
      <div className="sheet-up mt-auto flex max-h-[92%] flex-col rounded-t-3xl bg-bg">
        <div className="flex flex-col items-center px-5 pb-3 pt-5 text-center">
          <span className={clsx("relative flex h-16 w-16 items-center justify-center rounded-full text-white", live ? "bg-brand" : "bg-muted")}>
            {live ? <span className="pulse-ring absolute inset-0 rounded-full bg-brand" style={{ transform: `scale(${1 + level * 0.3})` }} /> : null}
            <PhoneCall size={26} className="relative" />
          </span>
          <div className="mt-2 text-lg font-bold">{brief?.customer ?? "Calling…"}</div>
          <div className="text-xs text-muted">
            {brief ? `${brief.amount} due${brief.days ? ` · ${brief.days} days` : ""} · ` : ""}
            {state === "connecting" || (state !== "closed" && !greeted && state !== "speaking") ? "Calling…" : state === "speaking" ? "Hisaab AI is speaking" : state === "listening" ? "Your turn: answer as the customer" : saved ? "Call saved" : "Call ended"}
          </div>
          <div className="mt-1 text-[11px] text-muted">Gemini Live plays the shop&apos;s caller. You talk as the customer.</div>
          {err ? <div className="mt-2 rounded-lg bg-danger-soft px-3 py-1.5 text-xs text-danger">{err}</div> : null}
        </div>
        <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pb-3">
          <CallList ids={[callId]} />
        </div>
        <div className="flex justify-center border-t border-line bg-paper p-4">
          <button onClick={hangUp} className="flex h-12 items-center gap-2 rounded-full bg-danger px-6 font-bold text-white">
            <PhoneOff size={18} /> {live ? "Hang up" : "Close"}
          </button>
        </div>
      </div>
    </div>
  );
}
