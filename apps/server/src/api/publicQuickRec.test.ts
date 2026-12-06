import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { ErrorRequestHandler } from "express";
import type { MediaCacheRow, QuickRecCacheRow } from "../db/schema.js";
import type { QuickRecOutput } from "../services/ai/schemas.js";

// Public, unauthenticated, AI-backed: these pin the spend guards (cache
// before AI, per-IP limit, global cap incl. surviving a restart, unknowns
// cached) and the route-scoped CORS allowlist. The model and the media
// search are mocked; the db is a minimal fake of the three calls the
// service makes.

const env = vi.hoisted(() => ({ QUICK_REC_DAILY_CAP: 150, NODE_ENV: "test" }));
vi.mock("../env.js", () => ({ env }));
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const dbState = vi.hoisted(() => ({
  cached: undefined as QuickRecCacheRow | undefined,
  todayCount: 0,
  inserted: [] as Record<string, unknown>[],
}));
vi.mock("../db/index.js", () => ({
  db: {
    query: {
      quickRecCache: { findFirst: () => Promise.resolve(dbState.cached) },
    },
    select: () => ({
      from: () => ({
        where: () => Promise.resolve([{ n: dbState.todayCount }]),
      }),
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoUpdate: () => ({
          returning: () => {
            dbState.inserted.push(v);
            return Promise.resolve([{ id: "row-id", ...v }]);
          },
        }),
      }),
    }),
  },
}));

const parse = vi.hoisted(() => vi.fn());
vi.mock("../services/ai/client.js", () => ({
  getAnthropic: () => ({ messages: { parse } }),
  ONBOARDING_MODEL: "test-model",
}));

const searchAndCacheByTitle = vi.hoisted(() => vi.fn());
vi.mock("../services/mediaCache.js", () => ({ searchAndCacheByTitle }));

import { publicQuickRecRouter } from "./publicQuickRec.js";
import {
  normalizeQuickRecKey,
  resetQuickRecGlobalCounter,
} from "../services/quickRec.js";

function modelReturns(output: QuickRecOutput) {
  parse.mockResolvedValue({
    parsed_output: output,
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 10 },
  });
}

const IDENTIFIED: QuickRecOutput = {
  input: { title: "Arrival", mediaType: "movie", year: 2016 },
  candidates: [
    {
      title: "Arrival",
      mediaType: "movie",
      year: 2016,
      why: "The input itself, must be skipped.",
    },
    {
      title: "Made Up Film",
      mediaType: "movie",
      year: 2019,
      why: "Does not exist anywhere.",
    },
    {
      title: "Story of Your Life",
      mediaType: "book",
      year: 1998,
      why: "The same quiet grief, told through a linguist learning to think in time.",
    },
  ],
};

function cacheRow(title: string, mediaType: "movie" | "book", year: number) {
  return {
    id: `cache-${title}`,
    mediaType,
    normalizedData: { title, mediaType, year },
  } as unknown as MediaCacheRow;
}

function cachedRow(over: Partial<QuickRecCacheRow>): QuickRecCacheRow {
  return {
    id: "q1",
    normalizedKey: "arrival",
    inputTitle: "Arrival",
    result: "pick",
    pickTitle: "Story of Your Life",
    pickType: "book",
    pickYear: 1998,
    why: "A cached why.",
    mediaCacheId: "cache-x",
    createdAt: new Date(),
    ...over,
  };
}

let ipSeq = 0;
function freshIp() {
  ipSeq += 1;
  return `203.0.113.${ipSeq}`;
}

async function call(opts: {
  method?: "POST" | "OPTIONS";
  body?: unknown;
  origin?: string;
  ip?: string;
  ipHeader?: "true-client-ip" | "cf-connecting-ip";
  xff?: string;
}) {
  const app = express();
  app.use("/api/public", publicQuickRecRouter);
  const onError: ErrorRequestHandler = (_err, _req, res, _next) => {
    res.status(500).json({ error: "boom" });
  };
  app.use(onError);
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a TCP port");
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    // Cloudflare sets these to the real client; x-forwarded-for is
    // client-influenced and must not affect the bucket.
    [opts.ipHeader ?? "true-client-ip"]: opts.ip ?? freshIp(),
  };
  if (opts.xff) headers["x-forwarded-for"] = opts.xff;
  if (opts.origin) headers.origin = opts.origin;
  try {
    const res = await fetch(
      `http://127.0.0.1:${address.port}/api/public/quick-rec`,
      {
        method: opts.method ?? "POST",
        headers,
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      },
    );
    const text = await res.text();
    return {
      status: res.status,
      body: text ? (JSON.parse(text) as unknown) : null,
      acao: res.headers.get("access-control-allow-origin"),
    };
  } finally {
    server.close();
  }
}

beforeEach(() => {
  parse.mockReset();
  searchAndCacheByTitle.mockReset();
  dbState.cached = undefined;
  dbState.todayCount = 0;
  dbState.inserted = [];
  env.QUICK_REC_DAILY_CAP = 150;
  resetQuickRecGlobalCounter();
});

describe("normalizeQuickRecKey", () => {
  it("lowercases, strips punctuation and a leading 'the'", () => {
    expect(normalizeQuickRecKey("  The Lord of the Rings: Fellowship! ")).toBe(
      "lord of the rings fellowship",
    );
    expect(normalizeQuickRecKey("Theodore")).toBe("theodore");
  });
});

describe("input validation", () => {
  it.each([
    ["missing title", {}],
    ["non-string title", { title: 42 }],
    ["1 char after trim", { title: "  a  " }],
    ["over 120 chars", { title: "x".repeat(121) }],
    ["punctuation only", { title: "!!!" }],
  ])("rejects %s with 400 and no AI call", async (_label, body) => {
    const res = await call({ body });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ reason: "invalid" });
    expect(parse).not.toHaveBeenCalled();
  });

  it("accepts exactly 120 chars after trimming", async () => {
    modelReturns({ input: null, candidates: [] });
    const res = await call({ body: { title: `  ${"x".repeat(120)}  ` } });
    expect(res.status).toBe(404);
  });
});

describe("generation", () => {
  it("skips the input and unverifiable titles, returns the first real pick", async () => {
    modelReturns(IDENTIFIED);
    searchAndCacheByTitle.mockImplementation((_type: string, title: string) =>
      Promise.resolve(
        title === "Story of Your Life"
          ? [cacheRow("Story of Your Life", "book", 1998)]
          : [],
      ),
    );
    const res = await call({ body: { title: "arrival" } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      title: "Story of Your Life",
      type: "Book",
      year: 1998,
      why: "The same quiet grief, told through a linguist learning to think in time.",
    });
    expect(searchAndCacheByTitle).not.toHaveBeenCalledWith("movie", "Arrival");
    expect(dbState.inserted[0]).toMatchObject({
      normalizedKey: "arrival",
      result: "pick",
      mediaCacheId: "cache-Story of Your Life",
    });
  });

  it("drops candidates whose why has an em dash or runs over 18 words", async () => {
    modelReturns({
      input: { title: "Arrival", mediaType: "movie", year: 2016 },
      candidates: [
        {
          title: "Contact",
          mediaType: "movie",
          year: 1997,
          why: "Big ideas — small people.",
        },
        {
          title: "Solaris",
          mediaType: "movie",
          year: 1972,
          why: "word ".repeat(19),
        },
      ],
    });
    searchAndCacheByTitle.mockResolvedValue([
      cacheRow("Contact", "movie", 1997),
    ]);
    const res = await call({ body: { title: "Arrival" } });
    expect(res.status).toBe(404);
    expect(searchAndCacheByTitle).not.toHaveBeenCalled();
  });
});

describe("cache", () => {
  it("serves a cached pick with no AI call, even for an IP at its limit", async () => {
    const ip = freshIp();
    modelReturns({ input: null, candidates: [] });
    for (let i = 0; i < 10; i++)
      await call({ body: { title: `junk ${i}` }, ip });
    parse.mockClear();

    dbState.cached = cachedRow({});
    const res = await call({ body: { title: "Arrival" }, ip });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      title: "Story of Your Life",
      type: "Book",
      year: 1998,
      why: "A cached why.",
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it("caches unknown results and serves them for 7 days without an AI call", async () => {
    modelReturns({ input: null, candidates: [] });
    const first = await call({ body: { title: "asdfgh" } });
    expect(first.status).toBe(404);
    expect(first.body).toEqual({ reason: "unknown" });
    expect(dbState.inserted[0]).toMatchObject({
      normalizedKey: "asdfgh",
      result: "unknown",
      pickTitle: null,
    });

    parse.mockClear();
    dbState.cached = cachedRow({
      result: "unknown",
      pickTitle: null,
      pickType: null,
      pickYear: null,
      why: null,
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
    });
    const second = await call({ body: { title: "asdfgh" } });
    expect(second.status).toBe(404);
    expect(parse).not.toHaveBeenCalled();
  });

  it("regenerates an unknown older than 7 days", async () => {
    dbState.cached = cachedRow({
      result: "unknown",
      pickTitle: null,
      pickType: null,
      pickYear: null,
      why: null,
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    });
    modelReturns({ input: null, candidates: [] });
    await call({ body: { title: "asdfgh" } });
    expect(parse).toHaveBeenCalledTimes(1);
  });
});

describe("limits", () => {
  it("allows 10 uncached requests per IP per day, then 429 { reason: 'ip' }", async () => {
    const ip = freshIp();
    modelReturns({ input: null, candidates: [] });
    for (let i = 0; i < 10; i++) {
      expect((await call({ body: { title: `junk ${i}` }, ip })).status).toBe(
        404,
      );
    }
    const res = await call({ body: { title: "junk 11" }, ip });
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ reason: "ip" });
    expect(parse).toHaveBeenCalledTimes(10);
  });

  it("a forged x-forwarded-for can't dodge the limit", async () => {
    const ip = freshIp();
    modelReturns({ input: null, candidates: [] });
    for (let i = 0; i < 10; i++) {
      await call({
        body: { title: `junk ${i}` },
        ip,
        xff: `198.51.100.${i}, 172.64.0.1`,
      });
    }
    const forged = await call({
      body: { title: "junk 11" },
      ip,
      xff: "198.51.100.200, 172.64.0.1, 10.0.0.1",
    });
    expect(forged.status).toBe(429);
    expect(forged.body).toEqual({ reason: "ip" });
  });

  it("true-client-ip decides the bucket, not x-forwarded-for", async () => {
    const ip = freshIp();
    const xff = "198.51.100.7, 172.64.0.1";
    modelReturns({ input: null, candidates: [] });
    for (let i = 0; i < 10; i++) {
      await call({ body: { title: `junk ${i}` }, ip, xff });
    }
    expect((await call({ body: { title: "junk" }, ip, xff })).status).toBe(429);
    // A different real client sending the identical x-forwarded-for is unaffected.
    expect((await call({ body: { title: "junk" }, xff })).status).toBe(404);
  });

  it("falls back to cf-connecting-ip when true-client-ip is absent", async () => {
    const ip = freshIp();
    modelReturns({ input: null, candidates: [] });
    for (let i = 0; i < 10; i++) {
      await call({
        body: { title: `junk ${i}` },
        ip,
        ipHeader: "cf-connecting-ip",
      });
    }
    const res = await call({
      body: { title: "junk" },
      ip,
      ipHeader: "cf-connecting-ip",
    });
    expect(res.status).toBe(429);
  });

  it("enforces the global daily cap with 429 { reason: 'cap' }", async () => {
    env.QUICK_REC_DAILY_CAP = 2;
    modelReturns({ input: null, candidates: [] });
    expect((await call({ body: { title: "one" } })).status).toBe(404);
    expect((await call({ body: { title: "two" } })).status).toBe(404);
    const res = await call({ body: { title: "three" } });
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ reason: "cap" });
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("seeds the global cap from today's cache writes after a restart", async () => {
    env.QUICK_REC_DAILY_CAP = 5;
    dbState.todayCount = 5;
    const res = await call({ body: { title: "anything" } });
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ reason: "cap" });
    expect(parse).not.toHaveBeenCalled();
  });
});

describe("CORS", () => {
  it.each([
    "https://willdrubner.com",
    "https://www.willdrubner.com",
    "https://willdrubner-site-git-feature-rec-box-low-tax-middlebury.vercel.app",
  ])("answers preflight from %s with its origin", async (origin) => {
    const res = await call({ method: "OPTIONS", origin });
    expect(res.status).toBe(204);
    expect(res.acao).toBe(origin);
  });

  it("sets the allow-origin header on an allowed POST", async () => {
    dbState.cached = cachedRow({});
    const res = await call({
      body: { title: "Arrival" },
      origin: "https://willdrubner.com",
    });
    expect(res.status).toBe(200);
    expect(res.acao).toBe("https://willdrubner.com");
  });

  it.each([
    "https://evil.example",
    "https://resonance-client.vercel.app",
    "https://willdrubner-site-git-x-someone-else.vercel.app",
    "http://willdrubner.com",
  ])("refuses %s with 403, no CORS header, no AI call", async (origin) => {
    const preflight = await call({ method: "OPTIONS", origin });
    expect(preflight.status).toBe(403);
    expect(preflight.acao).toBeNull();

    const post = await call({ body: { title: "Arrival" }, origin });
    expect(post.status).toBe(403);
    expect(post.acao).toBeNull();
    expect(parse).not.toHaveBeenCalled();
  });
});
