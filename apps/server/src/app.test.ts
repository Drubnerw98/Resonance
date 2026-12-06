import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";

// Pins the per-route Cross-Origin-Resource-Policy: /api/health is pinged
// no-cors from willdrubner.com to warm Render, so it must be cross-origin;
// everything else keeps Helmet's same-origin default.

vi.mock("./env.js", () => ({
  env: {
    NODE_ENV: "test",
    DATABASE_URL: "postgres://test",
    QUICK_REC_DAILY_CAP: 150,
  },
}));
vi.mock("./db/index.js", () => ({ db: {} }));

import { createApp } from "./app.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp().listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("no port");
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(() => {
  server.close();
});

describe("Cross-Origin-Resource-Policy", () => {
  it("is cross-origin on /api/health", async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
  });

  it("stays same-origin on other routes", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST" });
    expect(res.status).toBe(401);
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });
});
