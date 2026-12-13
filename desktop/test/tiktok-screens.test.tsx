import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectCard, Connecting, Home, OwnAppCard } from "../src/renderer/Home";
import { Gate } from "../src/renderer/Gate";
import { PlatformSwitch } from "../src/renderer/components/PlatformSwitch";
import { Workspace } from "../src/renderer/components/Workspace";
import { TikTokConnectionCard } from "../src/renderer/tiktok/TikTokAccount";
import { TikTokBuilder } from "../src/renderer/tiktok/TikTokBuilder";
import { TikTokConnectCard, retryLabel, type TikTokFailure } from "../src/renderer/tiktok/TikTokConnect";
import { TikTokHome, type TikTokPage, type TikTokPhase } from "../src/renderer/tiktok/TikTokHome";
import { TikTokPeople } from "../src/renderer/tiktok/TikTokPeople";
import { TikTokRow } from "../src/renderer/tiktok/TikTokRow";
import { TikTokWorkspace } from "../src/renderer/tiktok/TikTokWorkspace";
import { REPLY_TOO_LONG, newTikTokDraft, type TikTokDraft } from "../src/shared/campaign";
import {
  APP_LINE,
  INSTAGRAM_DISCONNECTED_TEXT,
  INSTAGRAM_DISCONNECTED_TIKTOK_STAYS_TEXT,
  instagramDisconnectedText,
  TIKTOK_CONNECT,
  TIKTOK_CONNECT_ERRORS,
  TIKTOK_CONNECT_ERROR_TEXT,
  TIKTOK_PAUSED_NOTICE,
  TIKTOK_RECONNECT_TITLE,
  TIKTOK_TIMEOUT_TEXT,
  TIKTOK_WAITING,
  type TikTokCampaignRow,
  type TikTokConnectedStatus,
  type TikTokVideo,
} from "../src/shared/tiktok";
import type { StatusView } from "../src/shared/types";
import { BILLING, CONNECTED } from "./instagram-fixture";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", "instagram-0.1.5", `${name}.html`), "utf8");
const noop = () => undefined;

const TT: TikTokConnectedStatus = {
  connected: true,
  username: "ada.makes",
  display_name: "Ada",
  avatar_url: "https://p16-sign-va.tiktokcdn.com/avatar.jpeg",
  is_business_account: false,
  expires_at: 1_830_000_000,
  status: "active",
  paused_reason: null,
};

const VIDEOS: TikTokVideo[] = [
  { id: "7716000000000000001", caption: "How I plan a week #guide", media_type: "VIDEO", media_url: null, thumbnail_url: "https://p16-sign-va.tiktokcdn.com/cover1.jpeg", permalink: "https://www.tiktok.com/@ada.makes/video/7716000000000000001", like_count: 67, comments_count: 2 },
  { id: "7716000000000000002", caption: "", media_type: "VIDEO", media_url: null, thumbnail_url: null, permalink: null },
];

const ROWS: TikTokCampaignRow[] = [
  { campaign_id: "tt-guide-1", name: "Guide", platform: "tiktok", media_id: VIDEOS[0]!.id, keywords: ["guide", "pdf"], public_reply: { enabled: true, texts: ["Check my bio!"] }, active: true, archived: false, updated_at: 1 },
  { campaign_id: "tt-plan-2", name: "Plan", platform: "tiktok", media_id: VIDEOS[1]!.id, keywords: ["plan"], public_reply: { enabled: true, texts: ["Link in bio"] }, active: false, archived: false, updated_at: 2 },
];

const SUMMARY = { state: "ready" as const, data: { campaign_id: null, days: 30, cards: { comments: 12, sends: 9, clicks: 0, ctr: 0, follows: 0, emails: 0, delivered: 0 }, funnel: [] } };
const IG_READY = { state: "ready" as const, data: CONNECTED as StatusView };
const IG_NONE = { state: "ready" as const, data: { connected: false } as StatusView };

function home(page: TikTokPage, extra: { phase?: TikTokPhase; failure?: TikTokFailure | null } = {}) {
  return renderToStaticMarkup(<TikTokHome billing={null} instagram={IG_NONE} onShowInstagram={noop} onInstagramDisconnected={noop} onChanged={noop} initial={{ page, ...extra }} />);
}

function workspace(over: Partial<Parameters<typeof TikTokWorkspace>[0]> = {}) {
  return renderToStaticMarkup(
    <TikTokWorkspace
      status={TT}
      instagram={IG_READY}
      onReconnect={noop}
      reconnecting={false}
      onDisconnected={noop}
      onShowInstagram={noop}
      onInstagramDisconnected={noop}
      preload={{ campaigns: { state: "ready", data: ROWS }, media: { state: "ready", data: VIDEOS }, summary: SUMMARY }}
      {...over}
    />,
  );
}

function builder(draft: Partial<TikTokDraft> = {}, showProblems = false) {
  return renderToStaticMarkup(
    <TikTokBuilder initial={{ ...newTikTokDraft(), ...draft }} media={{ state: "ready", data: VIDEOS }} onRetryMedia={noop} status={TT} onCancel={noop} onSaved={noop} showProblems={showProblems} />,
  );
}

/** Visible text only: no tags, no attribute values. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("the Instagram side is the 0.1.5 side", () => {
  it("draws the workspace (three tabs, a paused connection), the connect card, the wait and the own-app card exactly as 0.1.5", () => {
    const ws = (tab: "automations" | "people" | "account", extra = {}) =>
      renderToStaticMarkup(<Workspace status={{ ...CONNECTED, ...extra }} billing={BILLING} onReconnect={noop} reconnecting={false} onDisconnected={noop} initialTab={tab} />);
    expect(ws("automations")).toBe(fixture("workspace-automations"));
    expect(ws("people")).toBe(fixture("workspace-people"));
    expect(ws("account")).toBe(fixture("workspace-account"));
    expect(ws("automations", { token_expired: true })).toBe(fixture("workspace-expired"));
    expect(renderToStaticMarkup(<ConnectCard busy={false} onConnect={noop} />)).toBe(fixture("connect-card"));
    expect(renderToStaticMarkup(<Connecting connectId="abcdefgh12345678" until={0} onCancel={noop} onRestart={noop} onDone={noop} />)).toBe(fixture("connecting"));
    expect(renderToStaticMarkup(<OwnAppCard onConnected={noop} />)).toBe(fixture("own-app"));
  });

  it("with the switch on Instagram (first run), Home is the 0.1.5 page plus the switch, and no TikTok side", () => {
    const old = fixture("home-loading");
    const oldInner = old.slice(old.indexOf(">") + 1, old.lastIndexOf("</main>"));
    const html = renderToStaticMarkup(<Home />);
    expect(html).toContain('data-screen="loading"');
    expect(html).toContain('data-platform="instagram"');
    expect(html).toContain(`<div class="flex flex-1 flex-col gap-4" data-platform-view="instagram">${oldInner}</div>`);
    expect(html).not.toContain('data-platform-view="tiktok"');
    // The one new control.
    const rest = html.replace(oldInner, "");
    expect(rest.match(/<button/g)).toHaveLength(2);
    expect(rest).toContain('role="radiogroup" aria-label="Platform"');
    expect(rest).toMatch(/<button[^>]*role="radio" aria-checked="true" tabindex="0"[^>]*data-platform="instagram"[^>]*>Instagram<\/button>/);
    expect(rest).toMatch(/<button[^>]*role="radio" aria-checked="false" tabindex="-1"[^>]*data-platform="tiktok"[^>]*>TikTok<\/button>/);
  });

  it("the Account tab keeps Instagram's Disconnect and adds the TikTok connection under it", () => {
    const extra = <TikTokConnectionCard status={{ state: "ready", data: { connected: false } }} idPrefix="ig-account" onRetry={noop} onOpenTikTok={noop} onDisconnected={noop} />;
    const html = renderToStaticMarkup(<Workspace status={CONNECTED} billing={BILLING} onReconnect={noop} reconnecting={false} onDisconnected={noop} initialTab="account" accountExtra={extra} />);
    const old = fixture("workspace-account");
    const cut = old.indexOf('<p class="flex gap-4 text-xs">');
    expect(html.startsWith(old.slice(0, cut))).toBe(true);
    expect(html.indexOf("data-disconnect-button")).toBeLessThan(html.indexOf("data-tiktok-account"));
    expect(text(html)).toContain("TikTok Not connected TikTok is not connected. Connect TikTok");
  });

  it("the gate says what chatmany does on both platforms, and is otherwise the 0.1.5 gate", () => {
    const html = renderToStaticMarkup(<Gate view={{ screen: "sign_in", note: null, waiting: false }} />);
    expect(html).toContain(APP_LINE);
    expect(APP_LINE).toBe("chatmany answers comments on Instagram and TikTok.");
    expect(html.replace(`<p class="text-muted-foreground" data-gate-line="true">${APP_LINE}</p>`, "")).toBe(fixture("gate-sign-in"));
  });
});

describe("the platform switch", () => {
  it("is a labelled radio group: the chosen one is checked and in the tab order", () => {
    const html = renderToStaticMarkup(<PlatformSwitch value="tiktok" onChange={noop} />);
    expect(html).toContain('aria-label="Platform"');
    expect(html).toMatch(/aria-checked="true" tabindex="0"[^>]*data-platform="tiktok"/);
    expect(html).toMatch(/aria-checked="false" tabindex="-1"[^>]*data-platform="instagram"/);
    expect(html).not.toContain("<img");
  });

  describe("kept on this computer", () => {
    const g = globalThis as { window?: unknown };
    afterEach(() => {
      delete g.window;
    });

    it("opens on TikTok when TikTok was the last choice, with the Instagram side hidden", () => {
      g.window = { localStorage: { getItem: (key: string) => (key === "chatmany.platform" ? "tiktok" : null), setItem: noop, removeItem: noop } };
      const html = renderToStaticMarkup(<Home />);
      expect(html).toContain('data-platform="tiktok"');
      expect(html).toContain('<div hidden="" class="flex flex-1 flex-col gap-4" data-platform-view="instagram">');
      expect(html).toContain('data-platform-view="tiktok"');
      expect(html).toContain('data-tiktok-screen="loading"');
    });
  });
});

describe("TikTok, not connected", () => {
  it("the connect card: what it does, the limit said once, what it reads and writes, the app name, one button", () => {
    const html = home({ kind: "ready", status: { connected: false } });
    expect(html).toContain('data-tiktok-screen="connect"');
    for (const line of [TIKTOK_CONNECT.title, TIKTOK_CONNECT.body, TIKTOK_CONNECT.publicReply, TIKTOK_CONNECT.reads, TIKTOK_CONNECT.password]) expect(text(html)).toContain(line);
    expect(text(html)).toContain("TikTok shows the name “Organic Social MCP” on its permission screen.");
    expect(TIKTOK_CONNECT.body).toBe("chatmany answers comments on your TikTok videos. When a comment has your keyword, chatmany posts your reply under it.");
    expect(TIKTOK_CONNECT.publicReply).toBe("TikTok does not let apps send direct messages. The reply is public.");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toMatch(/data-tiktok-connect-button[^>]*>.*Connect TikTok/);
    expect(html).not.toMatch(/Business Account/i);
  });

  it("waiting for the browser: never a dead end", () => {
    const html = home({ kind: "ready", status: { connected: false } }, { phase: { phase: "waiting", connectId: "abcdefgh12345678", until: Date.now() + 600_000 } });
    expect(html).toContain('data-tiktok-screen="connecting"');
    for (const words of [TIKTOK_WAITING.title, TIKTOK_WAITING.body, TIKTOK_WAITING.status, TIKTOK_WAITING.reopen, TIKTOK_WAITING.restart, TIKTOK_WAITING.stop]) expect(text(html)).toContain(words);
    expect(TIKTOK_WAITING.title).toBe("Finish in your browser");
    for (const button of ["data-tiktok-reopen", "data-tiktok-restart", "data-tiktok-stop"]) expect(html).toContain(button);
  });

  it("each failure: its sentence, and a button that asks for a new link", () => {
    const failures: TikTokFailure[] = [
      ...TIKTOK_CONNECT_ERRORS.map((error) => ({ error, text: TIKTOK_CONNECT_ERROR_TEXT[error] })),
      { error: "timeout", text: TIKTOK_TIMEOUT_TEXT },
      { error: "start", text: "Couldn’t reach publik. Check your connection and try again." },
    ];
    for (const failure of failures) {
      const html = home({ kind: "ready", status: { connected: false } }, { failure });
      expect(html, failure.error).toContain(`data-tiktok-failure="${failure.error}"`);
      expect(text(html), failure.error).toContain(failure.text);
      expect(html.match(/<button/g), failure.error).toHaveLength(1);
      const label = failure.error === "expired" ? "Connect TikTok" : "Try again";
      expect(retryLabel(failure)).toBe(label);
      expect(html, failure.error).toMatch(new RegExp(`data-tiktok-connect-button[^>]*>.*<span>${label}</span>`));
    }
    expect(TIKTOK_CONNECT_ERROR_TEXT).toEqual({
      cancelled: "TikTok did not finish the connection. If you changed the account in TikTok, press Try again.",
      expired: "The link expired. Press Connect TikTok again.",
      account_connected_elsewhere: "This TikTok account is already connected to a different publik account. Disconnect it there first, then connect it here.",
      tiktok_account_not_supported: "TikTok did not let this account connect. If the account is private or restricted, change that in TikTok, then press Try again.",
      failed: "TikTok did not finish connecting this account. Try again in a moment.",
    });
  });

  it("loading, publik unreachable and not available: a skeleton, or the reason with Try again", () => {
    expect(home({ kind: "loading" })).toContain('data-tiktok-screen="loading"');
    expect(home({ kind: "loading" })).toContain('aria-busy="true"');
    const down = home({ kind: "error", message: "Couldn’t reach publik. Check your connection and try again." });
    expect(down).toContain('data-tiktok-screen="error"');
    expect(text(down)).toContain("TikTok didn’t load. Couldn’t reach publik. Check your connection and try again. Try again");
    const unavailable = home({ kind: "unavailable" });
    expect(text(unavailable)).toContain("chatmany is not available yet. publik is still setting it up. Try again later. Try again");
  });

  it("the card is the same on a reconnect failure from the workspace: the reason shows above the workspace", () => {
    const html = home({ kind: "ready", status: TT }, { failure: { error: "cancelled", text: TIKTOK_CONNECT_ERROR_TEXT.cancelled } });
    expect(html).toContain('data-tiktok-screen="workspace"');
    expect(text(html)).toContain(TIKTOK_CONNECT_ERROR_TEXT.cancelled);
  });
});

describe("TikTok, connected", () => {
  it("the header: the avatar, @username and the TikTok label; no business flag", () => {
    const html = workspace();
    expect(html).toContain('data-tiktok-header');
    expect(html).toContain(`<img src="${TT.avatar_url}"`);
    expect(text(html)).toContain("@ada.makes TikTok · connected to publik Connected");
    expect(html).not.toMatch(/business/i);
  });

  it("no automation yet: the empty state with one clear button", () => {
    const html = workspace({ preload: { campaigns: { state: "ready", data: [] }, media: { state: "ready", data: VIDEOS }, summary: SUMMARY } });
    expect(text(html)).toContain("No automations yet. Make one: pick a video, a keyword and your reply.");
    expect(html.match(/data-tiktok-new-automation/g)).toHaveLength(1);
    expect(text(html)).toContain("Comments with a keyword 12");
    expect(text(html)).toContain("Replies posted 9");
  });

  it("the list: one row per automation, with its video, keywords, switch and actions", () => {
    const html = workspace();
    expect(html.match(/data-tiktok-automation=/g)).toHaveLength(2);
    expect(text(html)).toContain("Guide Comment guide pdf → public reply");
    expect(html).toContain('<img src="https://p16-sign-va.tiktokcdn.com/cover1.jpeg"');
    expect(html.match(/data-tiktok-new-automation/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Guide is on"');
    expect(html).toContain('aria-label="Delete Plan"');
  });

  it("a row: N comments · N replies, Open the video, and the numbers' failure", () => {
    const row = (counts: Parameters<typeof TikTokRow>[0]["initialCounts"], video: TikTokVideo | null = VIDEOS[0]!) =>
      renderToStaticMarkup(<TikTokRow row={ROWS[0]!} video={video} onEdit={noop} onChanged={noop} initialCounts={counts} />);
    expect(text(row({ state: "ready", comments: 3, replies: 1 }))).toContain("3 comments · 1 reply in the last 30 days");
    expect(text(row({ state: "ready", comments: 1, replies: 2 }))).toContain("1 comment · 2 replies");
    expect(text(row({ state: "error" }))).toContain("The numbers didn’t load.");
    expect(row({ state: "loading" })).toContain('data-slot="skeleton"');
    expect(row({ state: "ready", comments: 0, replies: 0 })).toContain("Open the video");
    expect(row({ state: "ready", comments: 0, replies: 0 }, VIDEOS[1]!)).not.toContain("Open the video");
  });

  it("needs_reconnect: a notice with Connect again, and the Paused badge", () => {
    const html = workspace({ status: { ...TT, status: "needs_reconnect" } });
    expect(html).toContain("data-tiktok-reconnect");
    expect(text(html)).toContain(`${TIKTOK_RECONNECT_TITLE} Connect again`);
    expect(text(html)).toContain("Paused");
  });

  it("Replies are paused: publik's billing notice, or the TikTok status's own", () => {
    const paid = workspace({ billing: BILLING });
    expect(paid).toContain("data-chatmany-no-balance");
    expect(text(paid)).toContain(BILLING.notice!.title);
    const own = workspace({ status: { ...TT, status: "paused_credit" } });
    expect(text(own)).toContain(`${TIKTOK_PAUSED_NOTICE.title} ${TIKTOK_PAUSED_NOTICE.body} Open your wallet`);
    expect(workspace()).not.toContain("data-chatmany-no-balance");
  });

  it("lists that did not load say why, with Try again", () => {
    const html = workspace({ preload: { campaigns: { state: "error", message: "TikTok is not connected. Connect it first." }, media: { state: "loading" }, summary: { state: "error", message: "Try again." } } });
    expect(text(html)).toContain("Your automations didn’t load. TikTok is not connected. Connect it first. Try again");
    expect(text(html)).toContain("These numbers didn’t load.");
    expect(html).not.toContain("data-tiktok-new-automation");
  });

  it("People: username, automation, replied, time, and the CSV download", () => {
    const people = renderToStaticMarkup(
      <TikTokPeople
        campaigns={ROWS}
        initialRows={[
          { igsid: "u1", username: "bo.reads", campaign_id: "tt-guide-1", state: "DONE", status_label: "replied", followed: false, email: null, updated_at: 1_796_749_436 },
          { igsid: "u2", username: null, campaign_id: "tt-plan-2", state: "DONE", status_label: "replied", followed: false, email: null, updated_at: 1_796_749_500 },
        ]}
      />,
    );
    expect(text(people)).toContain("Person Automation Status Time");
    expect(text(people)).toContain("@bo.reads Guide Replied");
    expect(text(people)).toContain("Name not shared Plan Replied");
    expect(people).toContain("data-tiktok-export");
    expect(people).not.toMatch(/Email|Followed/);
    const none = renderToStaticMarkup(<TikTokPeople campaigns={ROWS} initialRows={[]} />);
    expect(text(none)).toContain("No one yet.");
  });

  it("Account: both connections, each with its state and its own Disconnect", () => {
    const both = workspace({ initialTab: "account", billing: BILLING });
    expect(both).toContain("data-chatmany-usage");
    expect(text(both)).toContain("Disconnect TikTok @ada.makes Connected This removes your TikTok automations and people from chatmany. Your TikTok account does not change.");
    expect(both).toContain("data-tiktok-disconnect-button");
    expect(text(both)).toContain("Disconnect Instagram Disconnects @ada.makes from publik and deletes everything publik holds for it here");
    expect(both).toContain('id="tt-ig-disconnect-title"');
    expect(both).not.toContain('id="disconnect-title"');
    const tiktokOnly = workspace({ initialTab: "account", instagram: IG_NONE });
    expect(text(tiktokOnly)).toContain("Instagram Not connected Instagram is not connected. Connect Instagram");
  });
});

describe("the TikTok builder", () => {
  it("has the three steps, the counters, the hint, and the Save bar of the Instagram builder", () => {
    const html = builder();
    expect(text(html)).toContain("New automation Pick a video, a keyword and your reply.");
    expect(text(html)).toContain("1. The video it watches");
    expect(text(html)).toContain("2. Keywords");
    expect(text(html)).toContain("Words to skip (optional)");
    expect(text(html)).toContain("3. Your reply");
    expect(text(html)).toContain("chatmany picks one at random.");
    expect(text(html)).toContain("Reply 1 0/150");
    expect(text(html)).toContain("Add another reply");
    expect(text(html)).toContain("Cancel Save automation");
    expect(html.match(/role="radio"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Video: How I plan a week #guide"');
    expect(html).toContain('aria-label="Video 2"');
    expect(html).not.toMatch(/\bDMs?\b|\blink to send\b|follow|email/i);
  });

  it("validation: every problem next to its field, and Save stays blocked until they are fixed", () => {
    const html = builder({ replies: ["", "  "] }, true);
    expect(html).toMatch(/id="tt-media-problem"[^>]*>Pick the video this automation watches\./);
    expect(html).toMatch(/id="tt-keywords-problem"[^>]*>Add at least one keyword\./);
    expect(html).toMatch(/id="tt-reply-0-problem"[^>]*>Write this reply, or remove it\./);
    expect(html).toMatch(/id="tt-reply-1-problem"[^>]*>Write this reply, or remove it\./);
    expect(html).toMatch(/id="tt-keywords"[^>]*aria-invalid="true"/);
    expect(text(html)).toContain("Fix the 4 fields marked above, then save.");
    expect(html).toContain('aria-label="Remove reply 2"');
    // Before Save is pressed, nothing is marked, except a reply that is already too long.
    const fresh = builder({ replies: ["x".repeat(151)] });
    expect(fresh).not.toContain('id="tt-media-problem"');
    expect(fresh).toMatch(new RegExp(`id="tt-reply-0-problem"[^>]*>${REPLY_TOO_LONG}`));
    expect(fresh).toMatch(/text-destructive" data-tiktok-counter="true">151\/150</);
  });

  it("allows five replies at most", () => {
    const html = builder({ replies: ["a", "b", "c", "d", "e"] });
    expect(html).not.toContain("Add another reply");
    expect(text(html)).toContain("That is the most: 5 replies.");
    expect(html.match(/data-tiktok-reply=/g)).toHaveLength(5);
  });

  it("the preview: a sample comment with the first keyword, and the reply under it", () => {
    const html = builder({ media_id: VIDEOS[0]!.id, keywords: "GUIDE, pdf", replies: ["Check my bio!", "Sent!"] });
    expect(html).toMatch(/data-tiktok-preview-comment[^>]*>GUIDE</);
    expect(text(html)).toContain("@ada.makes Check my bio!");
    expect(text(html)).toContain("chatmany picks one of your 2 replies at random.");
    expect(text(html)).toContain("How I plan a week #guide");
    expect(text(builder({ active: false }))).toContain("Off: nothing is posted until you turn it on.");
  });

  it("the preview keeps a long caption on one line and wraps a 150-letter reply, inside the frame", () => {
    const long: TikTokVideo = { ...VIDEOS[0]!, caption: "I built an app that answers my comments for me, and this caption goes on and on past the frame" };
    const html = renderToStaticMarkup(
      <TikTokBuilder initial={{ ...newTikTokDraft(), media_id: long.id, keywords: "app", replies: ["x".repeat(150)] }} media={{ state: "ready", data: [long] }} onRetryMedia={noop} status={TT} onCancel={noop} onSaved={noop} />,
    );
    const preview = html.slice(html.indexOf("data-tiktok-preview="));
    // Every level from the phone's body down to the text may shrink below its content.
    expect(preview).toMatch(/class="grid grid-cols-\[minmax\(0,1fr\)\] gap-3 p-3 text-xs"/);
    expect(preview).toMatch(/class="flex min-w-0 items-center[^"]*" data-tiktok-preview-video/);
    expect(preview).toMatch(/class="min-w-0 flex-1 truncate[^"]*" data-tiktok-preview-caption="true">I built an app that answers my comments for me/);
    expect(preview).toMatch(/class="grid grid-cols-\[minmax\(0,1fr\)\] gap-2.5"/);
    expect(preview).toMatch(/class="ml-9 flex min-w-0 gap-2" data-tiktok-preview-reply/);
    expect(preview).toMatch(new RegExp(`class="whitespace-pre-wrap \\[overflow-wrap:anywhere\\]" data-tiktok-preview-text="true">${"x".repeat(150)}<`));
    // The phone frame cuts nothing it should show: it is the only box that hides overflow.
    expect(preview).toContain('class="overflow-hidden rounded-[2rem] border-[6px] border-phone bg-background shadow-sm"');
  });

  it("editing: the saved values, and Save changes", () => {
    const html = builder({ campaign_id: "tt-guide-1", name: "Guide", media_id: VIDEOS[0]!.id, keywords: "guide", replies: ["Check my bio!"] });
    expect(text(html)).toContain("Edit automation");
    expect(text(html)).toContain("Save changes");
    expect(html).toMatch(/role="radio" aria-checked="true" aria-label="Video: How I plan a week/);
  });

  it("the videos: loading, failed and none, each with a way on", () => {
    const render = (media: Parameters<typeof TikTokBuilder>[0]["media"]) =>
      renderToStaticMarkup(<TikTokBuilder initial={newTikTokDraft()} media={media} onRetryMedia={noop} status={TT} onCancel={noop} onSaved={noop} />);
    expect(render({ state: "loading" })).toContain('data-slot="skeleton"');
    expect(text(render({ state: "error", message: "TikTok is not connected. Connect it first." }))).toContain("Your videos didn’t load. TikTok is not connected. Connect it first. Try again");
    expect(text(render({ state: "ready", data: [] }))).toContain("This account has no videos yet. Post on TikTok first, then try again. Try again");
  });
});

describe("the toast after Instagram's Disconnect", () => {
  const read = (answer: unknown) => () => Promise.resolve(answer as never);

  it("keeps the 0.1.5 sentence word for word when TikTok is not connected, unknown, or the read failed", async () => {
    expect(INSTAGRAM_DISCONNECTED_TEXT).toBe("Disconnected. publik deleted your automations, their numbers and the people list.");
    expect(await instagramDisconnectedText(read({ ok: true, data: { connected: false } }))).toBe(INSTAGRAM_DISCONNECTED_TEXT);
    expect(await instagramDisconnectedText(read({ ok: false, status: 0, error: "unreachable", message: "x" }))).toBe(INSTAGRAM_DISCONNECTED_TEXT);
    expect(await instagramDisconnectedText(read({ ok: true, data: null }))).toBe(INSTAGRAM_DISCONNECTED_TEXT);
    expect(await instagramDisconnectedText(() => Promise.reject(new Error("ipc closed")))).toBe(INSTAGRAM_DISCONNECTED_TEXT);
  });

  it("says that only Instagram went when TikTok is still connected", async () => {
    expect(INSTAGRAM_DISCONNECTED_TIKTOK_STAYS_TEXT).toBe("Instagram is disconnected. publik deleted your Instagram automations, their numbers and the people list. TikTok stays connected.");
    expect(await instagramDisconnectedText(read({ ok: true, data: TT }))).toBe(INSTAGRAM_DISCONNECTED_TIKTOK_STAYS_TEXT);
    expect(await instagramDisconnectedText(read({ ok: true, data: { ...TT, status: "needs_reconnect" } }))).toBe(INSTAGRAM_DISCONNECTED_TIKTOK_STAYS_TEXT);
  });

  it("is the toast Home shows, after one TikTok status read", () => {
    const source = readFileSync(join(__dirname, "..", "src/renderer/Home.tsx"), "utf8");
    expect(source).toContain("toast.success(await instagramDisconnectedText(() => bridge().workspace.tiktokStatus()));");
    expect(source).not.toContain("Disconnected. publik deleted");
  });
});

describe("the TikTok words", () => {
  it("promise no DM: direct messages are named once, on the connect card, to say there are none", () => {
    const screens = [
      home({ kind: "ready", status: { connected: false } }),
      home({ kind: "ready", status: { connected: false } }, { phase: { phase: "waiting", connectId: "abcdefgh12345678", until: Date.now() + 1 } }),
      workspace(),
      workspace({ initialTab: "people" }),
      workspace({ initialTab: "account", instagram: IG_NONE }),
      workspace({ status: { ...TT, status: "needs_reconnect" } }),
      builder({ media_id: VIDEOS[0]!.id, keywords: "guide", replies: ["Check my bio!"] }),
    ].map(text);
    expect(screens.join(" ").match(/direct message/gi)).toHaveLength(1);
    for (const screen of screens) expect(screen).not.toMatch(/\bDMs?\b/);
  });
});
