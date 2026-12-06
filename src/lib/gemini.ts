import "server-only";
import { GoogleGenAI } from "@google/genai";

/**
 * One Gemini client for the server. GEMINI_API_KEY (or GOOGLE_API_KEY) switches on AI understanding
 * and live voice. Models can be changed from env without touching code.
 */

export function geminiKey(): string | null {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || null;
}

type G = typeof globalThis & { __gemini?: GoogleGenAI };

export function gemini(): GoogleGenAI {
  const g = globalThis as G;
  if (!g.__gemini) g.__gemini = new GoogleGenAI({ apiKey: geminiKey() ?? undefined });
  return g.__gemini;
}

/** Turns each sentence into an intent: fast first, a stronger model on retry. */
export function textModels(): [string, string] {
  return [process.env.GEMINI_MODEL || "gemini-3.5-flash-lite", process.env.GEMINI_RETRY_MODEL || "gemini-3.5-flash"];
}

/** Gemini Live (native audio) for voice and AI calls. Must support bidiGenerateContent on v1alpha/v1beta. */
export async function liveModel(): Promise<string> {
  return process.env.GEMINI_LIVE_MODEL || "gemini-3.1-flash-live-preview";
}
