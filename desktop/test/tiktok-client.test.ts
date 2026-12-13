import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ChatmanyClient, isTikTokConsentUrl, readTikTokProgress, readTikTokStatus } from "../src/main/chatmany";
import { isOpenableUrl } from "../src/main/urls";
import { CHANNELS, allowedApiPath } from "../src/shared/bridge";
import { plainError } from "../src/shared/messages";
import { TIKTOK_CONNECT_ERROR_TEXT, TIKTOK_NOT_CONNECTED_TEXT, tiktokPlainError } from "../src/shared/tiktok";

const ORIGIN = "https://publikhq.com";
const KEY = "pk_live_abc_secret";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function client(answer: (url: URL, init: RequestInit) => Response | Promise<Response>, options: { key?: string | null } = {}) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const lost: string[] = [];
  const c = new ChatmanyClient({
    origin: ORIGIN,
    fetch: (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      calls.push({ url, init });
      return answer(url, init);
    }) as unknown as typeof fetch,
    key: () => (options.key === undefined ? KEY : options.key),
    isOnline: () => true,
    onAuthLost: (kind) => void lost.push(kind),
  });
  return { c, calls, lost };
}

const CONNECTED = {
  connected: true,
  username: "ada.makes",
  display_name: "Ada",
  avatar_url: "https://p16-sign-va.tiktokcdn.com/avatar.jpeg?x-expires=1",
  is_business_account: false,
  expires_at: 1_830_000_000,
  status: "active",
  paused_reason: null,
};

describe("the window's TikTok doors", () => {
  it("has four new channels, the preload's names and main's handlers in step", () => {
    expect(CHANNELS).toMatchObject({
      tiktokStatus: "workspace:tiktok-status",
      tiktokConnect: "workspace:tiktok-connect",
      tiktokReopenConnect: "workspace:tiktok-reopen-connect",
      tiktokDisconnect: "workspace:tiktok-disconnect",
    });
    const main = readFileSync(join(__dirname, "..", "src/main/main.ts"), "utf8");
    for (const name of Object.keys(CHANNELS).filter((k) => k !== "gateChanged")) expect(main, name).toContain(`CHANNELS.${name},`);
  });

  it("lets the TikTok paths and the platform key through, and nothing more", () => {
    expect(allowedApiPath("tiktok/status", "GET")).toEqual({ path: "tiktok/status", query: "" });
    expect(allowedApiPath("tiktok/media", undefined)).toEqual({ path: "tiktok/media", query: "" });
    expect(allowedApiPath("campaigns?platform=tiktok", "GET")).toEqual({ path: "campaigns", query: "platform=tiktok" });
    expect(allowedApiPath("dashboard?campaign_id=tt-a&days=30&platform=tiktok", "GET")).toEqual({ path: "dashboard", query: "campaign_id=tt-a&days=30&platform=tiktok" });
    expect(allowedApiPath("contacts?platform=instagram", "GET")).toEqual({ path: "contacts", query: "platform=instagram" });

    // Refused: other methods, other paths, other values, the key where publik's proxy does not allow it.
    expect(allowedApiPath("tiktok/status", "POST")).toBeNull();
    expect(allowedApiPath("tiktok/media", "POST")).toBeNull();
    expect(allowedApiPath("tiktok/connect-url", "GET")).toBeNull();
    expect(allowedApiPath("tiktok/disconnect", "POST")).toBeNull();
    expect(allowedApiPath("tiktok", "GET")).toBeNull();
    expect(allowedApiPath("campaigns?platform=tiktok", "POST")).toBeNull();
    expect(allowedApiPath("media?platform=tiktok", "GET")).toBeNull();
    expect(allowedApiPath("tiktok/media?platform=tiktok", "GET")).toBeNull();
    expect(allowedApiPath("status?platform=tiktok", "GET")).toBeNull();
    expect(allowedApiPath("campaigns?platform=youtube", "GET")).toBeNull();
    expect(allowedApiPath("campaigns?platform=TikTok", "GET")).toBeNull();
    expect(allowedApiPath("campaigns?platform=tiktok&platform=instagram", "GET")).toBeNull();
    expect(allowedApiPath("campaigns?platform=", "GET")).toBeNull();
    expect(allowedApiPath("contacts/export?platform=tiktok", "GET")).toBeNull();
    expect(allowedApiPath("tiktok/status?tenant=t_1", "GET")).toBeNull();
    expect(allowedApiPath("../tiktok/status", "GET")).toBeNull();
  });

  it("opens TikTok's video pages in the browser, and no other TikTok host", () => {
    expect(isOpenableUrl("https://www.tiktok.com/@ada.makes/video/7716000000000000001", ORIGIN)).toBe(true);
    expect(isOpenableUrl("http://www.tiktok.com/@ada.makes/video/1", ORIGIN)).toBe(false);
    expect(isOpenableUrl("https://www.tiktok.com.evil.example/", ORIGIN)).toBe(false);
    expect(isOpenableUrl("https://user:pw@www.tiktok.com/", ORIGIN)).toBe(false);
    expect(isOpenableUrl("https://vm.tiktok.com/abc/", ORIGIN)).toBe(false);
  });

  it("lets the page show TikTok's avatars and covers (both CSPs), and nothing else new", () => {
    const root = join(__dirname, "..");
    for (const file of ["src/main/main.ts", "src/renderer/index.html"]) {
      const text = readFileSync(join(root, file), "utf8");
      const img = text.match(/img-src [^;"]+/)?.[0] ?? "";
      expect(img, file).toBe("img-src 'self' data: https://*.cdninstagram.com https://*.fbcdn.net https://*.tiktokcdn.com https://*.tiktokcdn-us.com https://*.tiktokcdn-eu.com");
      expect(text, file).toMatch(/connect-src 'none'/);
    }
  });
});

describe("the TikTok calls to publik", () => {
  it("asks for the status with the key, and a connect id only when it looks like one", async () => {
    const h = client(() => json(200, { ...CONNECTED, connect: { state: "waiting" } }));
    const res = await h.c.tiktokStatus("abcdefgh12345678");
    expect(h.calls[0]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/tiktok/status?connect_id=abcdefgh12345678`);
    expect(h.calls[0]!.init.method).toBe("GET");
    expect(new Headers(h.calls[0]!.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(res).toEqual({ ok: true, data: { ...CONNECTED, connect: { state: "waiting" } } });
    await h.c.tiktokStatus("../../x");
    expect(h.calls[1]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/tiktok/status`);
  });

  it("calls nothing without a key", async () => {
    const h = client(() => json(200, {}), { key: null });
    expect(await h.c.tiktokStatus()).toMatchObject({ ok: false, error: "not_signed_in" });
    expect(await h.c.tiktokConnectUrl()).toMatchObject({ ok: false, error: "not_signed_in" });
    expect(await h.c.tiktokDisconnect()).toMatchObject({ ok: false, error: "not_signed_in" });
    expect(h.calls).toEqual([]);
  });

  it("reads the status strictly", () => {
    expect(readTikTokStatus({ connected: false })).toEqual({ connected: false });
    expect(readTikTokStatus({ connected: "yes", username: "x" })).toEqual({ connected: false });
    expect(readTikTokStatus(null)).toEqual({ connected: false });
    expect(readTikTokStatus(CONNECTED)).toEqual(CONNECTED);
    expect(readTikTokStatus({ ...CONNECTED, avatar_url: "http://insecure.example/a.png" })).toMatchObject({ avatar_url: null });
    expect(readTikTokStatus({ ...CONNECTED, avatar_url: "javascript:x" })).toMatchObject({ avatar_url: null });
    expect(readTikTokStatus({ ...CONNECTED, status: "needs_reconnect" })).toMatchObject({ status: "needs_reconnect" });
    expect(readTikTokStatus({ ...CONNECTED, status: "paused_credit", paused_reason: "credit" })).toMatchObject({ status: "paused_credit", paused_reason: "credit" });
    expect(readTikTokStatus({ ...CONNECTED, status: "something new" })).toMatchObject({ status: "active" });
    expect(readTikTokStatus({ connected: true })).toEqual({ connected: true, username: null, display_name: null, avatar_url: null, is_business_account: null, expires_at: 0, status: "active", paused_reason: null });
  });

  it("reads a connect's progress strictly, in the app's words", () => {
    expect(readTikTokProgress({ state: "connected" })).toEqual({ state: "connected" });
    expect(readTikTokProgress({ state: "waiting" })).toEqual({ state: "waiting" });
    for (const error of ["cancelled", "expired", "account_connected_elsewhere", "tiktok_account_not_supported", "failed"] as const) {
      expect(readTikTokProgress({ state: "failed", error, message: "publik's words" })).toEqual({ state: "failed", error, message: TIKTOK_CONNECT_ERROR_TEXT[error] });
    }
    expect(readTikTokProgress({ state: "failed", error: "personal_account" })).toEqual({ state: "failed", error: "failed", message: TIKTOK_CONNECT_ERROR_TEXT.failed });
    expect(readTikTokProgress({ state: "done" })).toEqual({ state: "unknown" });
    expect(readTikTokProgress("connected")).toEqual({ state: "unknown" });
  });

  it("accepts only TikTok's own consent page as the connect link, asked for with a POST", async () => {
    expect(isTikTokConsentUrl("https://business-api.tiktok.com/open_mcp/tt-ads-mcp-organic-social/oauth/tiktok/authorize?client_id=1")).toBe(true);
    expect(isTikTokConsentUrl("https://www.tiktok.com/v2/auth/authorize?x=1")).toBe(true);
    expect(isTikTokConsentUrl("http://business-api.tiktok.com/x")).toBe(false);
    expect(isTikTokConsentUrl("https://tiktok.com.evil.example/x")).toBe(false);
    expect(isTikTokConsentUrl("https://www.instagram.com/oauth/authorize")).toBe(false);
    expect(isTikTokConsentUrl("https://u:p@www.tiktok.com/")).toBe(false);

    const bad = client(() => json(200, { url: "https://www.instagram.com/oauth/authorize", connect_id: "abcdefgh12345678", expires_at: 1 }));
    expect(await bad.c.tiktokConnectUrl()).toMatchObject({ ok: false, status: 502, error: "bad_connect_url" });
    const badId = client(() => json(200, { url: "https://www.tiktok.com/v2/auth/authorize", connect_id: "../x", expires_at: 1 }));
    expect(await badId.c.tiktokConnectUrl()).toMatchObject({ ok: false, status: 502 });

    const url = "https://business-api.tiktok.com/open_mcp/tt-ads-mcp-organic-social/oauth/tiktok/authorize?state=tt1.x";
    const good = client(() => json(200, { url, connect_id: "abcdefgh12345678", expires_at: 1_830_000_000 }));
    expect(await good.c.tiktokConnectUrl()).toEqual({ ok: true, data: { url, connect_id: "abcdefgh12345678", expires_at: 1_830_000_000 } });
    expect(good.calls[0]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/tiktok/connect-url`);
    expect(good.calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(good.calls[0]!.init.body))).toEqual({});
  });

  it("disconnects TikTok with a POST to its own route", async () => {
    const h = client(() => json(200, { ok: true, deleted: true }));
    expect(await h.c.tiktokDisconnect()).toEqual({ ok: true, data: { ok: true, deleted: true } });
    expect(h.calls[0]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/tiktok/disconnect`);
    expect(h.calls[0]!.init.method).toBe("POST");
  });

  it("asks the workspace with platform=tiktok, and downloads the TikTok people", async () => {
    const h = client((url) => (url.pathname.endsWith("/export") ? new Response("username\n@bo\n", { status: 200 }) : json(200, { campaigns: [] })));
    await h.c.api("campaigns", "platform=tiktok", "GET", undefined, "tiktok");
    expect(h.calls[0]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/api/campaigns?platform=tiktok`);
    expect(await h.c.exportCsv("tt-guide-1", "tiktok")).toEqual({ ok: true, data: "username\n@bo\n" });
    expect(h.calls[1]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/api/contacts/export?campaign_id=tt-guide-1&platform=tiktok`);
    await h.c.exportCsv(null, "tiktok");
    expect(h.calls[2]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/api/contacts/export?platform=tiktok`);
    // An Instagram download is the 0.1.5 request.
    await h.c.exportCsv("guide-1");
    expect(h.calls[3]!.url.toString()).toBe(`${ORIGIN}/api/v1/chatmany/api/contacts/export?campaign_id=guide-1`);
  });

  it("puts a failed TikTok call into TikTok words, and leaves the Instagram words as they were", async () => {
    const notConnected = () => json(400, { error: "not connected" });
    const tt = client(notConnected);
    expect(await tt.c.api("tiktok/media", "", "GET")).toMatchObject({ ok: false, status: 400, message: TIKTOK_NOT_CONNECTED_TEXT });
    expect(await tt.c.api("campaigns", "platform=tiktok", "GET")).toMatchObject({ message: TIKTOK_NOT_CONNECTED_TEXT });
    expect(await tt.c.api("campaigns", "", "POST", { campaign: { platform: "tiktok" } })).toMatchObject({ message: TIKTOK_NOT_CONNECTED_TEXT });
    expect(await tt.c.api("campaigns/delete", "", "POST", { campaign_id: "tt-a" }, "tiktok")).toMatchObject({ message: TIKTOK_NOT_CONNECTED_TEXT });
    // Without any TikTok sign, the Instagram words.
    expect(await tt.c.api("campaigns", "", "GET")).toMatchObject({ message: "Instagram is not connected. Connect it first." });

    const media = client(() => json(400, { error: "campaigns[0].media_id is required" }));
    expect(await media.c.api("campaigns", "", "POST", { campaign: { platform: "tiktok" } })).toMatchObject({ message: "Pick the video this automation watches." });
    expect(await media.c.api("campaigns", "", "POST", { campaign: {} })).toMatchObject({ message: "Pick the post this automation watches." });

    const elsewhere = client(() => json(409, { error: "account_connected_elsewhere" }));
    expect(await elsewhere.c.tiktokConnectUrl()).toMatchObject({ message: TIKTOK_CONNECT_ERROR_TEXT.account_connected_elsewhere });

    const revoked = client(() => json(401, { error: { type: "key_revoked" } }));
    expect(await revoked.c.tiktokStatus()).toMatchObject({ ok: false, status: 401, message: "Your publik sign-in ended. Sign in again." });
    expect(revoked.lost).toEqual(["revoked"]);

    const down = client(() => {
      throw new Error("net::ERR_CONNECTION_REFUSED");
    });
    expect(await down.c.tiktokStatus()).toMatchObject({ ok: false, status: 0, error: "unreachable", message: plainError(0) });
  });

  it("has words for every code publik and the service answer with", () => {
    expect(tiktokPlainError(503, "chatmany_hosted_unavailable")).toBe("chatmany is not available yet. Try again later.");
    expect(tiktokPlainError(429, "rate_limited")).toContain("Wait a minute");
    expect(tiktokPlainError(403, "wrong_app")).toContain("Download chatmany again");
    expect(tiktokPlainError(503, "tiktok_not_configured")).toBe("chatmany cannot connect TikTok yet. Try again later.");
    expect(tiktokPlainError(400, "tiktok_account_not_supported")).toBe(TIKTOK_CONNECT_ERROR_TEXT.tiktok_account_not_supported);
    expect(tiktokPlainError(400, "campaigns[0].public_reply.texts[1] is longer than 150")).toBe("Check your replies: write 1 to 5, each 150 characters or fewer.");
    expect(tiktokPlainError(400, "campaigns[0].keywords is required")).toBe("Add at least one keyword.");
    expect(tiktokPlainError(404, "not_found")).toBe("publik cannot do this for TikTok yet. Try again later.");
    expect(tiktokPlainError(502, "chatmany_hosted_error")).toBe(plainError(502, "chatmany_hosted_error"));
  });
});
