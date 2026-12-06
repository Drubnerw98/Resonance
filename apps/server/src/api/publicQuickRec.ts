import express, {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { z } from "zod";
import { normalizeQuickRecKey, quickRec } from "../services/quickRec.js";

/**
 * Public, unauthenticated quick-rec for willdrubner.com's rec box. Mounted in
 * app.ts ABOVE the app-wide CORS middleware and clerkMiddleware: it has its
 * own origin allowlist (the app's FRONTEND_ORIGIN must not apply here, and
 * this allowlist must not leak to the app's routes) and no Clerk session.
 */
export const publicQuickRecRouter = Router();

const ALLOWED_ORIGINS = new Set([
  "https://willdrubner.com",
  "https://www.willdrubner.com",
]);
const PREVIEW_ORIGIN_RE =
  /^https:\/\/willdrubner-site-git-[a-z0-9-]+-low-tax-middlebury\.vercel\.app$/;

export function isAllowedQuickRecOrigin(origin: string): boolean {
  return ALLOWED_ORIGINS.has(origin) || PREVIEW_ORIGIN_RE.test(origin);
}

const BodySchema = z.object({
  title: z.string().trim().min(2).max(120),
});

function quickRecCors(req: Request, res: Response, next: NextFunction) {
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  // No Origin = not a browser cross-origin call (curl, server-to-server);
  // let it through, the limits still apply. A browser on any other site is
  // refused outright so other pages can't spend this budget via their
  // visitors' IPs.
  if (origin !== undefined) {
    if (!isAllowedQuickRecOrigin(origin)) {
      res.status(403).json({ reason: "origin" });
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
}

// Render is fronted by Cloudflare, so the socket address is a proxy's and
// x-forwarded-for is "client, cloudflare-edge[, render-internal]": the last
// entry isn't the visitor and the first passes a forged value through.
// Cloudflare overwrites true-client-ip and cf-connecting-ip with the real
// client address on every request, so key on those.
function clientIp(req: Request): string {
  const header = (name: string) => {
    const v = req.headers[name];
    return (Array.isArray(v) ? v[0] : v)?.trim();
  };
  return (
    header("true-client-ip") ||
    header("cf-connecting-ip") ||
    req.socket.remoteAddress ||
    "unknown"
  );
}

publicQuickRecRouter.use("/quick-rec", quickRecCors);

publicQuickRecRouter.post(
  "/quick-rec",
  express.json({ limit: "2kb" }),
  async (req, res, next) => {
    const parsed = BodySchema.safeParse(req.body);
    // "!!!" passes the length check but normalizes to an empty cache key.
    if (!parsed.success || normalizeQuickRecKey(parsed.data.title) === "") {
      res.status(400).json({ reason: "invalid" });
      return;
    }
    try {
      const result = await quickRec(parsed.data.title, clientIp(req));
      switch (result.kind) {
        case "pick": {
          const { title, type, year, why } = result;
          res.json({ title, type, year, why });
          return;
        }
        case "unknown":
          res.status(404).json({ reason: "unknown" });
          return;
        case "limited":
          res.status(429).json({ reason: result.reason });
          return;
      }
    } catch (err) {
      next(err);
    }
  },
);
