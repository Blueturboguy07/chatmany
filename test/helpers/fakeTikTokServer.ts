// Stands in for TikTok's MCP server (token, revoke, tools/call) by stubbing the global fetch, with
// answers in the live shapes of 2026-12-12: every tool answer is HTTP 200 with
// result.content[0].text = the JSON string of {code, message, request_id, data}.

import { vi } from "vitest";
import { TIKTOK_MCP_BASE } from "../../src/api/tiktokMcp";

export const TT_ACCESS = "tt-access-token-PLAINTEXT-0001";
export const TT_REFRESH = "tt-refresh-token-PLAINTEXT-0001";

export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
  authorization: string | null;
  accept: string | null;
}

export interface FakeTikTokServer {
  token: Array<Record<string, string>>;
  revokes: Array<Record<string, string>>;
  calls: ToolCall[];
  /** Set to change what the token endpoint answers next (every call until changed). */
  tokenAnswer: { status: number; body: unknown };
  /** Data (or a full envelope via `envelope`) per tool. */
  data: Record<string, unknown>;
  envelope: Record<string, unknown>;
  /** HTTP status for tool calls (401 answers the plain body `unauthorized`). */
  toolStatus: number;
}

export function envelope(data: unknown, code = 0, message = "OK"): string {
  return JSON.stringify(code === 0 ? { code, message, request_id: "req-1", data } : { code, message, request_id: "req-1" });
}

export function rpcAnswer(id: unknown, text: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
}

export function fakeTikTokServer(): FakeTikTokServer {
  const server: FakeTikTokServer = {
    token: [],
    revokes: [],
    calls: [],
    tokenAnswer: {
      status: 200,
      body: {
        access_token: TT_ACCESS,
        refresh_token: TT_REFRESH,
        token_type: "Bearer",
        scope: "user.info.basic comment.list comment.list.manage user.account.type user.info.username video.list",
        expires_in: 86400,
        refresh_token_expires_in: 31536000,
      },
    },
    data: {
      account_user_get: { username: "Mann.Ascends", display_name: "mann.ascends", profile_image: "https://cdn.test/avatar.jpg?sig=1", is_business_account: false },
      account_user_post_list_get: {
        videos: [
          {
            item_id: "7716907360157043982",
            caption: "first",
            thumbnail_url: "https://cdn.test/t1.jpg",
            share_url: "https://www.tiktok.com/@mann.ascends/video/7716907360157043982?utm_campaign=x&_r=1",
            create_time: "1796732524",
            likes: 67,
            comments: 2,
          },
        ],
        cursor: 1796704506315,
        has_more: false,
      },
      account_user_comment_list_get: { comments: [], cursor: 0, has_more: false },
      account_user_comment_reply_create: { comment_id: "reply-1" },
    },
    envelope: {},
    toolStatus: 200,
  };
  const reply = (body: string, status = 200, type = "application/json") => new Response(body, { status, headers: { "content-type": type } });

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    if (url === `${TIKTOK_MCP_BASE}/oauth/tiktok/token`) {
      server.token.push(Object.fromEntries(new URLSearchParams(body)));
      return reply(JSON.stringify(server.tokenAnswer.body), server.tokenAnswer.status);
    }
    if (url === `${TIKTOK_MCP_BASE}/oauth/tiktok/revoke`) {
      server.revokes.push(Object.fromEntries(new URLSearchParams(body)));
      return reply("{}", 200);
    }
    if (url === TIKTOK_MCP_BASE) {
      const msg = JSON.parse(body) as { id?: unknown; method: string; params: { name: string; arguments: Record<string, unknown> } };
      server.calls.push({ tool: msg.params.name, args: msg.params.arguments, authorization: headers.get("authorization"), accept: headers.get("accept") });
      if (server.toolStatus === 401) return reply("unauthorized", 401, "text/plain");
      if (server.toolStatus !== 200) return reply("{}", server.toolStatus);
      const full = server.envelope[msg.params.name];
      const text = full !== undefined ? JSON.stringify(full) : envelope(server.data[msg.params.name] ?? {});
      return reply(rpcAnswer(msg.id, text));
    }
    return reply(JSON.stringify({ error: "unexpected call" }), 500);
  });
  return server;
}
