import "server-only";
import { GoogleGenAI } from "@google/genai";

/**
 * One Gemini client for the server. GEMINI_API_KEY (or GOOGLE_API_KEY) switches on AI understanding
 * and live voice. Model names come from env; when the Live model isn't set we ask the API which
 * native-audio model this key can use, so a renamed preview model never breaks the app.
 */

export function geminiKey(): string | null {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || null;
}

type G = typeof globalThis & { __gemini?: GoogleGenAI; __geminiLive?: string };

export function gemini(): GoogleGenAI {
  const g = globalThis as G;
  if (!g.__gemini) g.__gemini = new GoogleGenAI({ apiKey: geminiKey() ?? undefined });
  return g.__gemini;
}

export function textModel(): string {
  return process.env.GEMINI_MODEL || "gemini-flash-latest";
}

export async function liveModel(): Promise<string> {
  if (process.env.GEMINI_LIVE_MODEL) return process.env.GEMINI_LIVE_MODEL;
  const g = globalThis as G;
  if (g.__geminiLive) return g.__geminiLive;
  let pick = "gemini-2.5-flash-native-audio-preview-09-2025";
  try {
    const found: string[] = [];
    for await (const m of await gemini().models.list()) {
      if (m.name && m.supportedActions?.includes("bidiGenerateContent")) found.push(m.name.replace(/^models\//, ""));
    }
    // Prefer native audio (it speaks Hindi naturally), newest name last in sort order.
    const native = found.filter((n) => n.includes("native-audio")).sort();
    const any = found.filter((n) => n.includes("live") || n.includes("audio")).sort();
    pick = native.at(-1) ?? any.at(-1) ?? pick;
  } catch (e) {
    console.error("could not list Gemini models", (e as Error).message);
  }
  g.__geminiLive = pick;
  return pick;
}
