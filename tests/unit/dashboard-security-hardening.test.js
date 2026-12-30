import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import dns from "node:dns";

const state = vi.hoisted(() => ({ local: false, loggedIn: true, settings: {}, saved: null }));
vi.mock("@/dashboardGuard", () => ({
  isLocalRequest: () => state.local,
  hasValidCliToken: async (request) => request.headers.get("x-9r-cli-token") === "good",
  denyUnauthenticated: async () => (state.loggedIn ? null : new Response("{}", { status: 401 })),
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardPassword: async (password) => password === "right",
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => state.settings,
  updateSettings: async (body) => { state.saved = body; return { ...state.settings, ...body }; },
  exportDb: async () => ({ secret: "db" }),
  importDb: vi.fn(),
  getApiKeys: vi.fn(async () => []),
  createApiKey: vi.fn(),
  getApiKeyById: vi.fn(),
  updateApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
}));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));
vi.mock("@/models", () => ({
  createProviderConnection: vi.fn(async (c) => ({ id: "1", ...c })),
  getProviderConnections: async () => [],
  updateProviderConnection: vi.fn(),
  getProviderNodeById: vi.fn(),
}));

const database = await import("@/app/api/settings/database/route.js");
const settings = await import("@/app/api/settings/route.js");
const keys = await import("@/app/api/keys/route.js");
const keyById = await import("@/app/api/keys/[id]/route.js");
const reset = await import("@/app/api/auth/reset-password/route.js");
const gitlab = await import("@/app/api/oauth/gitlab/pat/route.js");
const mimo = await import("@/app/api/oauth/xiaomi-mimo/api-key/route.js");
const mcp = await import("@/app/api/cli-tools/cowork-mcp-tools/route.js");
const suggested = await import("@/app/api/providers/suggested-models/route.js");
const validate = await import("@/app/api/providers/validate/route.js");
const { FILTERS } = await import("@/app/api/providers/suggested-models/filters.js");
const { toProviderConnectionResponse } = await import("@/lib/providerConnectionResponse.js");

const req = (body, { method = "POST", headers = {}, url = "http://router.test/api/x" } = {}) =>
  new Request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });

beforeEach(() => {
  state.local = false;
  state.loggedIn = true;
  state.saved = null;
  state.settings = { requireLogin: true, authMode: "password", oidcIssuerUrl: "" };
});

it("credential handlers reject unauthenticated requests even when middleware is skipped", async () => {
  state.loggedIn = false;
  const ctx = { params: Promise.resolve({ id: "1" }) };
  const handlers = [
    keys.GET, keys.POST, keyById.GET, keyById.PUT, keyById.DELETE,
    settings.GET, settings.PATCH, database.GET, database.POST, reset.POST,
  ];
  for (const handler of handlers) {
    const res = await handler(req({ name: "poc" }, { headers: { "x-9r-password": "right" } }), ctx);
    expect(res.status).toBe(401);
  }
  expect(state.saved).toBeNull();
});

describe("database export re-auth", () => {
  const get = (headers) => database.GET(req(null, { method: "GET", headers }));

  it("rejects a forged CLI token header", async () => {
    expect((await get({ "x-9r-cli-token": "anything" })).status).toBe(401);
  });
  it("rejects a forged CLI token header on import", async () => {
    expect((await database.POST(req({}, { headers: { "x-9r-cli-token": "x" } }))).status).toBe(401);
  });
  it("accepts a valid CLI token or the password", async () => {
    expect((await get({ "x-9r-cli-token": "good" })).status).toBe(200);
    expect((await get({ "x-9r-password": "right" })).status).toBe(200);
  });
});

describe("login settings need the password", () => {
  const patch = (body, headers) => settings.PATCH(req(body, { method: "PATCH", headers }));

  it.each([{ requireLogin: false }, { authMode: "oidc" }, { oidcIssuerUrl: "https://evil.test" }, { samlCert: "x" }])(
    "refuses %o without it", async (body) => {
      const res = await patch(body);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("PASSWORD_REQUIRED");
      expect(state.saved).toBeNull();
    });
  it("refuses a wrong password", async () => {
    expect((await patch({ requireLogin: false, currentPassword: "wrong" })).status).toBe(403);
  });
  it("accepts the right password and never stores it", async () => {
    expect((await patch({ requireLogin: false, currentPassword: "right" })).status).toBe(200);
    expect(state.saved).toEqual({ requireLogin: false });
  });
  it("lets the CLI reset authMode", async () => {
    state.settings.authMode = "oidc";
    expect((await patch({ authMode: "password" }, { "x-9r-cli-token": "good" })).status).toBe(200);
  });
  it("does not prompt for unrelated, unchanged or tightening changes", async () => {
    expect((await patch({ rtkEnabled: false })).status).toBe(200);
    expect((await patch({ authMode: "password" })).status).toBe(200);
    state.settings.requireLogin = false;
    expect((await patch({ requireLogin: true })).status).toBe(200);
  });
});

describe("SSRF guards on caller-supplied URLs", () => {
  const evil = "http://127-0-0-1.sslip.io:6379";
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response("internal-secret", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each([
    ["gitlab", () => gitlab.POST(req({ token: "t", baseUrl: evil }))],
    ["xiaomi-mimo", () => mimo.POST(req({ apiKey: "sk-x", baseUrl: evil }))],
    ["cowork-mcp", () => mcp.POST(req({ url: evil }))],
    ["suggested-models", () => suggested.GET(req(null, {
      method: "GET", url: `http://router.test/x?type=${Object.keys(FILTERS)[0]}&url=${encodeURIComponent(evil)}`,
    }))],
    ["azure", () => validate.POST(req({ provider: "azure", apiKey: "k", providerSpecificData: { azureEndpoint: evil } }))],
    ["ollama-local", () => validate.POST(req({ provider: "ollama-local", providerSpecificData: { baseUrl: evil } }))],
  ])("%s never fetches an internal host for a remote caller", async (_name, run) => {
    await run();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gitlab does not echo the upstream body", async () => {
    dns.promises.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const res = await gitlab.POST(req({ token: "t", baseUrl: "https://git.example.com" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await res.text()).not.toContain("internal-secret");
  });

  it("local callers and the default Ollama host still work", async () => {
    await validate.POST(req({ provider: "ollama-local" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    state.local = true;
    await gitlab.POST(req({ token: "t", baseUrl: "http://10.0.0.5" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

it("strips the MiMo session token from connection responses", () => {
  const out = toProviderConnectionResponse({ provider: "xiaomi-mimo", providerSpecificData: { region: "cn", mimoPassToken: "s" } });
  expect(out.providerSpecificData).toEqual({ region: "cn" });
});
