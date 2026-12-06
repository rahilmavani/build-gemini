import { gemini, geminiKey, liveModel } from "@/lib/gemini";
import { route } from "@/lib/route";

/** A short-lived Gemini Live token for the browser, so the API key never leaves the server.
 * One token opens one voice session; it must be used within a minute and lasts 30 minutes. */
export const POST = route("user", async () => {
  if (!geminiKey()) return Response.json({ error: "GEMINI_API_KEY is not set, so live voice is off. Type instead." }, { status: 503 });
  const model = await liveModel();
  const t = Date.now();
  let token: { name?: string };
  try {
    token = await gemini().authTokens.create({
      config: {
        uses: 1,
        expireTime: new Date(t + 30 * 60_000).toISOString(),
        newSessionExpireTime: new Date(t + 60_000).toISOString(),
        httpOptions: { apiVersion: "v1alpha" },
      },
    });
  } catch (e) {
    const msg = (e as Error).message;
    console.error("live token failed", msg.slice(0, 300));
    const bad = /API_KEY_INVALID|API key not valid|PERMISSION_DENIED/.test(msg);
    return Response.json({ error: bad ? "The Gemini API key was rejected. Check GEMINI_API_KEY." : "Couldn't start Gemini Live right now. Type instead." }, { status: 502 });
  }
  if (!token.name) return Response.json({ error: "Could not start live voice" }, { status: 502 });
  return { token: token.name, model };
});
