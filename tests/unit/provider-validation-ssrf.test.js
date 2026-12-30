import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import dns from "node:dns";

const guard = vi.hoisted(() => ({ local: false }));
vi.mock("@/dashboardGuard", () => ({ isLocalRequest: () => guard.local }));

import { POST } from "@/app/api/provider-nodes/validate/route.js";

const call = (body) =>
  POST(new Request("http://router.test/api/provider-nodes/validate", {
    method: "POST",
    body: JSON.stringify({ apiKey: "k", ...body }),
  }));

describe("provider-nodes/validate SSRF guard", () => {
  let fetchMock;

  beforeEach(() => {
    guard.local = false;
    fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([undefined, "anthropic-compatible", "custom-embedding"])(
    "blocks a hostname resolving to loopback (type=%s)",
    async (type) => {
      dns.promises.lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
      const res = await call({ baseUrl: "http://127-0-0-1.sslip.io:6379", type, modelId: "m" });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "URL not allowed" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("blocks a literal internal IP", async () => {
    const res = await call({ baseUrl: "http://169.254.169.254" });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow redirects", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1:6379/" } }),
    );
    const res = await call({ baseUrl: "https://api.example.com/v1" });
    expect(res.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it("does not echo the upstream error body to remote callers", async () => {
    fetchMock.mockResolvedValue(new Response("internal-secret", { status: 500 }));
    const res = await call({ baseUrl: "https://api.example.com/v1", type: "custom-embedding", modelId: "m" });
    expect(JSON.stringify(await res.json())).not.toContain("internal-secret");
  });

  it("still validates public providers", async () => {
    const res = await call({ baseUrl: "https://api.example.com/v1" });
    expect(await res.json()).toEqual({ valid: true });
  });

  it("still lets local callers reach self-hosted nodes", async () => {
    guard.local = true;
    const res = await call({ baseUrl: "http://127.0.0.1:11434/v1" });
    expect(await res.json()).toEqual({ valid: true });
  });
});
