// The one file that knows TikTok's tools (src/api/tiktokMcp.ts): the arguments each tool gets,
// the answer shapes of the live test (2026-12-12), and how a failure is read.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  McpTikTokClient,
  TIKTOK_MCP_BASE,
  TIKTOK_TOOLS,
  TikTokCallError,
  parseCommentPage,
  parseProfile,
  parseVideoPage,
  readRpcBody,
  toolArgs,
  toolData,
} from "../src/api/tiktokMcp";
import { envelope, fakeTikTokServer } from "./helpers/fakeTikTokServer";

afterEach(() => vi.unstubAllGlobals());

async function failureOf(p: Promise<unknown>): Promise<TikTokCallError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof TikTokCallError) return e;
    throw e;
  }
  throw new Error("expected a TikTokCallError");
}

describe("tool arguments (live schemas)", () => {
  it("never sends business_id, and uses the verified names", () => {
    expect(TIKTOK_TOOLS).toEqual({
      profile: "account_user_get",
      videos: "account_user_post_list_get",
      comments: "account_user_comment_list_get",
      reply: "account_user_comment_reply_create",
    });
    expect(toolArgs.profile()).toEqual({ fields: ["username", "display_name", "profile_image", "is_business_account"] });
    expect(toolArgs.videos(null, 50)).toEqual({
      max_count: 20,
      fields: ["item_id", "caption", "thumbnail_url", "share_url", "create_time", "likes", "comments"],
    });
    expect(toolArgs.videos("1796704506315", 20)).toMatchObject({ cursor: 1796704506315 });
    expect(toolArgs.comments("v1", 2, 99)).toEqual({
      video_id: "v1",
      max_count: 30,
      sort_field: "create_time",
      sort_order: "desc",
      status: "PUBLIC",
      cursor: 2,
    });
    expect(toolArgs.reply("v1", "c1", "thanks!")).toEqual({ video_id: "v1", comment_id: "c1", text: "thanks!" });
    for (const args of [toolArgs.profile(), toolArgs.videos(null, 20), toolArgs.comments("v", null, 30), toolArgs.reply("v", "c", "t")]) {
      expect(args).not.toHaveProperty("business_id");
    }
  });

  it("cuts a reply to 150 characters", () => {
    const text = toolArgs.reply("v", "c", "x".repeat(400)).text as string;
    expect([...text]).toHaveLength(150);
  });
});

describe("answer parsing", () => {
  it("reads the Business API envelope inside result.content[0].text", () => {
    const data = toolData({ content: [{ type: "text", text: envelope({ username: "a" }) }] });
    expect(data).toEqual({ username: "a" });
  });

  it("reads result.structuredContent when present", () => {
    expect(toolData({ structuredContent: { code: 0, message: "OK", data: { x: 1 } }, content: [] })).toEqual({ x: 1 });
    expect(toolData({ structuredContent: { videos: [] } })).toEqual({ videos: [] });
  });

  it("treats a non-zero code and isError as failures", () => {
    const scope = (() => {
      try {
        toolData({ content: [{ type: "text", text: envelope(null, 40130, "The user did not authorize the scope required for completing this request.") }] });
      } catch (e) {
        return e as TikTokCallError;
      }
    })();
    expect(scope).toBeInstanceOf(TikTokCallError);
    expect(scope!.kind).toBe("refused");
    expect(scope!.detail.code).toBe(40130);
    expect(scope!.detail.notSupported).toBe(false);

    expect(() => toolData({ isError: true, content: [{ type: "text", text: "rate limit exceeded" }] })).toThrowError(TikTokCallError);
    const rate = (() => {
      try {
        toolData({ content: [{ type: "text", text: envelope(null, 40100, "Too many requests") }] });
      } catch (e) {
        return e as TikTokCallError;
      }
    })();
    expect(rate!.kind).toBe("rate_limit");
    const gone = (() => {
      try {
        toolData({ content: [{ type: "text", text: envelope(null, 40007, "comment not found") }] });
      } catch (e) {
        return e as TikTokCallError;
      }
    })();
    expect(gone!.kind).toBe("refused");
    expect(gone!.detail.permanent).toBe(true);
  });

  it("reads a text that is not JSON as unclear, never as a success", () => {
    expect(() => toolData({ content: [{ type: "text", text: "done" }] })).toThrowError(/could not be read/);
  });

  it("reads the profile: the lower-cased username is the account key; no stored avatar", () => {
    expect(parseProfile({ username: "Mann.Ascends", display_name: "mann", profile_image: "https://x", is_business_account: false })).toEqual({
      accountKey: "mann.ascends",
      username: "Mann.Ascends",
      displayName: "mann",
      avatarUrl: "https://x",
      isBusinessAccount: false,
    });
  });

  it("reads a video page: string create_time, ms cursor, share_url without its query", () => {
    const page = parseVideoPage({
      videos: [
        { item_id: "7716", caption: "c", thumbnail_url: "https://t", share_url: "https://www.tiktok.com/@n/video/7716?utm_campaign=a&x=1", create_time: "1796732524", likes: 67, comments: 2 },
      ],
      cursor: 1796704506315,
      has_more: true,
    });
    expect(page).toEqual({
      items: [{ id: "7716", caption: "c", thumbnailUrl: "https://t", permalink: "https://www.tiktok.com/@n/video/7716", createTime: 1796732524, likeCount: 67, commentCount: 2 }],
      hasMore: true,
      cursor: 1796704506315,
    });
  });

  it("reads a comment page: user_id is the person, owner and parent_comment_id are flagged, repeats dropped", () => {
    const page = parseCommentPage(
      {
        comments: [
          { comment_id: "c1", video_id: "v1", text: "W", create_time: "1796749436", username: "not.russ444", display_name: "Not.russ444", user_id: "a".repeat(64), unique_identifier: "uid", owner: false, status: "PUBLIC" },
          { comment_id: "c2", video_id: "v1", text: "mine", create_time: "1796749437", username: "creator", user_id: "b".repeat(64), owner: true },
          { comment_id: "c3", video_id: "v1", text: "a reply", create_time: "1796749438", username: "x", user_id: "c".repeat(64), parent_comment_id: "c1" },
          { comment_id: "c1", video_id: "v1", text: "W", create_time: "1796749436", username: "not.russ444", user_id: "a".repeat(64) },
        ],
        cursor: 2,
        has_more: false,
      },
      "v1",
    );
    expect(page.items.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
    expect(page.items[0]).toMatchObject({ commenterId: "a".repeat(64), username: "not.russ444", createTime: 1796749436, isOwner: false, isReply: false });
    expect(page.items[1]!.isOwner).toBe(true);
    expect(page.items[2]!.isReply).toBe(true);
    expect(page.cursor).toBe(2);
    expect(page.hasMore).toBe(false);
  });

  it("reads a JSON-RPC answer from an event stream too", () => {
    const sse = `event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"content":[]}}\n\n`;
    expect(readRpcBody(sse, "text/event-stream", 7)).toEqual({ result: { content: [] } });
    expect(readRpcBody('{"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"bad"}}', "application/json", 3)).toEqual({
      error: { code: -32602, message: "bad" },
    });
  });
});

describe("the client over HTTP", () => {
  it("calls tools/call on the MCP base with the bearer token and the two accept types", async () => {
    const server = fakeTikTokServer();
    const client = new McpTikTokClient("tok-1");
    const profile = await client.getProfile();
    expect(profile.accountKey).toBe("mann.ascends");
    const page = await client.listVideos();
    expect(page.items[0]!.permalink).toBe("https://www.tiktok.com/@mann.ascends/video/7716907360157043982");
    server.data.account_user_comment_reply_create = {};
    expect(await client.replyToComment("v1", "c1", "hi")).toEqual({ replyId: null });
    expect(server.calls.map((c) => c.tool)).toEqual(["account_user_get", "account_user_post_list_get", "account_user_comment_reply_create"]);
    expect(server.calls[0]!.authorization).toBe("Bearer tok-1");
    expect(server.calls[0]!.accept).toBe("application/json, text/event-stream");
  });

  it("reads HTTP 401 `unauthorized` as auth and HTTP 5xx or no answer as unclear", async () => {
    const server = fakeTikTokServer();
    server.toolStatus = 401;
    expect((await failureOf(new McpTikTokClient("bad").getProfile())).kind).toBe("auth");
    server.toolStatus = 502;
    expect((await failureOf(new McpTikTokClient("t").replyToComment("v", "c", "x"))).kind).toBe("unknown");
    vi.stubGlobal("fetch", async () => {
      throw new Error("socket hang up");
    });
    expect((await failureOf(new McpTikTokClient("t").replyToComment("v", "c", "x"))).kind).toBe("unknown");
  });

  it("opens an MCP session and retries once when the server asks for one", async () => {
    const seen: Array<{ method: string; session: string | null }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe(TIKTOK_MCP_BASE);
      const msg = JSON.parse(String(init.body)) as { id?: number; method: string };
      const session = new Headers(init.headers).get("mcp-session-id");
      seen.push({ method: msg.method, session });
      if (msg.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }), {
          headers: { "content-type": "application/json", "mcp-session-id": "s-1" },
        });
      }
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (!session) return new Response("Bad Request: No valid session ID provided", { status: 400 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: envelope({ username: "a" }) }] } }), {
        headers: { "content-type": "application/json" },
      });
    });
    const profile = await new McpTikTokClient("t").getProfile();
    expect(profile.username).toBe("a");
    expect(seen.map((s) => s.method)).toEqual(["tools/call", "initialize", "notifications/initialized", "tools/call"]);
    expect(seen[3]!.session).toBe("s-1");
  });
});
