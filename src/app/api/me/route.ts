import { getSetting } from "@/lib/db";
import { aiConfigured } from "@/lib/ai";
import { emailConfigured } from "@/lib/email";
import { phoneConfigured } from "@/lib/phone";
import { clockOffsetDays, now } from "@/lib/clock";
import { route } from "@/lib/route";
import { merchantUpi } from "@/lib/bills";

export const GET = route("user", async (_req, _ctx, user) => ({
  user,
  shop: { name: getSetting("shop_name"), upi: merchantUpi(), city: getSetting("shop_city") },
  features: {
    ai: aiConfigured(),
    live: aiConfigured(),
    phone: phoneConfigured() && aiConfigured(),
    email: emailConfigured(),
  },
  clock: { offset_days: clockOffsetDays(), now: now() },
}));
