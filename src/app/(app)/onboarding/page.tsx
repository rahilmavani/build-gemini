"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Mic, MicOff, Sparkles } from "lucide-react";
import { Button, Card } from "@/components/ui";
import { useMe } from "@/components/app-shell";

/** First launch: allow the mic. Gemini Live does the listening and speaking for the whole app. */
export default function Onboarding() {
  const router = useRouter();
  const me = useMe();
  const [mic, setMic] = useState<"idle" | "ok" | "denied">("idle");

  const allowMic = async () => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
      setMic("ok");
    } catch {
      setMic("denied");
    }
  };

  const done = () => {
    try { localStorage.setItem("hb_onboarded", "1"); } catch { /* ignore */ }
    router.replace("/");
  };

  return (
    <div className="flex min-h-full flex-col bg-paper px-5 pb-28 pt-8">
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-brand text-white"><Mic size={28} /></div>
      <h1 className="mt-5 text-2xl font-bold leading-tight">Hisaab Bolo runs on your voice</h1>
      <p className="mt-2 text-[15px] text-muted">Talk to it like you talk to your helper: in Hindi, Hinglish, English or your own language. It answers out loud, and you can cut in any time.</p>

      <Card className="mt-6">
        <div className="flex items-start gap-3">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-soft text-sm font-bold text-brand-ink">1</span>
          <div className="flex-1">
            <div className="font-semibold">Allow the microphone</div>
            <div className="mt-0.5 text-sm text-muted">Needed so Hisaab can hear you. Nothing is recorded or kept.</div>
            <Button variant={mic === "ok" ? "soft" : "primary"} size="sm" className="mt-2" onClick={allowMic}>
              {mic === "ok" ? <><Check size={15} /> Mic allowed</> : mic === "denied" ? <><MicOff size={15} /> Blocked: allow it in the browser and tap again</> : <><Mic size={15} /> Allow mic</>}
            </Button>
          </div>
        </div>
      </Card>
      <Card className="mt-3">
        <div className="flex items-start gap-3">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-soft text-sm font-bold text-brand-ink">2</span>
          <div className="flex-1">
            <div className="font-semibold">Tap the mic and just talk</div>
            <div className="mt-0.5 text-sm text-muted">The green button at the bottom right. Try: “Aaj kitna aaya?” or “Ramesh ko 200 udhaar likho”. Anything that saves or sends waits for your “haan”.</div>
          </div>
        </div>
      </Card>
      <Card className="mt-3">
        <div className="flex items-start gap-3">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-soft text-sm font-bold text-brand-ink"><Sparkles size={14} /></span>
          <div className="flex-1">
            <div className="font-semibold">Powered by Gemini</div>
            <div className="mt-0.5 text-sm text-muted">
              Gemini Live listens and speaks; Gemini understands what you meant. Every number it says comes from your shop’s own records.
              {me.features.live ? null : <span className="mt-1 block text-danger">Gemini key not set on this server: voice is off, typing works in basic mode.</span>}
            </div>
          </div>
        </div>
      </Card>
      <Button size="lg" className="mt-8" onClick={done}>Get started</Button>
    </div>
  );
}
