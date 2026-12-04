import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectCard, Connecting, OwnAppCard } from "../src/renderer/Home";
import { OWN_APP_PROMPT, OWN_APP_TITLE, TOKEN_SHAPE } from "../src/shared/ownApp";
import { Workspace } from "../src/renderer/components/Workspace";
import type { ConnectedStatus } from "../src/shared/types";
import { Gate, SIGN_IN_BODY } from "../src/renderer/Gate";
import { OFFLINE_TEXT, UNREACHABLE_TEXT } from "../src/shared/messages";
import { APP_VERSION } from "../src/main/publik";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("the gate's screens", () => {
  it("Sign in with publik: one screen, one button, the waiting note", () => {
    const html = renderToStaticMarkup(<Gate view={{ screen: "sign_in", note: "Waiting for you to sign in in your browser.", waiting: true }} />);
    expect(html).toContain('data-screen="sign_in"');
    expect(html).toContain("Sign in with publik");
    expect(html).toContain(SIGN_IN_BODY);
    expect(html).toContain("data-gate-signin");
    expect(html).toContain("Waiting for you to sign in in your browser.");
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it("not reachable and offline: the words and Retry", () => {
    const down = renderToStaticMarkup(<Gate view={{ screen: "unreachable", offline: false, message: UNREACHABLE_TEXT }} />);
    expect(down).toContain("publik is not reachable. Check your connection.");
    expect(down).toContain("data-gate-retry");
    const offline = renderToStaticMarkup(<Gate view={{ screen: "unreachable", offline: true, message: UNREACHABLE_TEXT }} />);
    expect(offline).toContain(OFFLINE_TEXT);
  });

  it("Connect Instagram after sign-in", () => {
    const html = renderToStaticMarkup(<ConnectCard busy={false} onConnect={() => undefined} />);
    expect(html).toContain("Connect your Instagram account");
    expect(html).toContain("Connect Instagram");
    expect(html).toContain("Professional account (Creator or Business)");
    // The own-app way is not offered before Instagram refused a connect.
    expect(html).not.toContain("data-own-app");
  });

  it("after Instagram refused: the reason, the prompt for an AI agent, and a hidden token field", () => {
    const html = renderToStaticMarkup(<OwnAppCard onConnected={() => undefined} />);
    expect(html).toContain(OWN_APP_TITLE);
    expect(html).toContain("publik still hosts chatmany for you in the cloud.");
    expect(html).toContain("data-own-app-copy");
    expect(html).toContain("instagram_business_manage_comments");
    expect(html).toMatch(/<input[^>]*type="password"[^>]*data-own-app-token/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-own-app-connect/);
  });

  it("the prompt tells the agent what to make, and to keep the token and the passwords out of the chat", () => {
    for (const part of ["instagram_business_basic", "instagram_business_manage_messages", "instagram_business_manage_comments", "Generate token", "Instagram Tester", "Development mode"]) {
      expect(OWN_APP_PROMPT).toContain(part);
    }
    expect(OWN_APP_PROMPT).not.toMatch(/Claude|ChatGPT|Gemini/);
    expect(OWN_APP_PROMPT).toContain("do not type my passwords");
    expect(OWN_APP_PROMPT).toContain("Do not read the token");
    expect(TOKEN_SHAPE.test("IGAAown-app-token-0123456789")).toBe(true);
    expect(TOKEN_SHAPE.test("two words")).toBe(false);
  });
});

const CONNECTED: ConnectedStatus = {
  connected: true,
  username: "ada.makes",
  account_type: "MEDIA_CREATOR",
  profile_picture_url: null,
  ig_user_id: "1789",
  expires_at: 1_770_000_000,
  expires_in_days: 55,
  token_expired: false,
};

describe("the workspace's billing parts", () => {
  const usage = { hosting_share: 0.12, used_share: 0.4, resets_at: "2026-12-01T00:00:00Z", prepaid_left_share: null, headline: "chatmany used 12% of your plan’s monthly limit.", detail: "All your apps used 40%. The limit resets on Dec 1.", cost: "Hosting is charged at what it costs publik, plus 10%. While it costs publik nothing, it costs you nothing." };
  const render = (billing: Parameters<typeof Workspace>[0]["billing"]) =>
    renderToStaticMarkup(<Workspace status={CONNECTED} billing={billing} onReconnect={() => undefined} reconnecting={false} onDisconnected={() => undefined} initialTab="account" />);

  it("an empty balance: the paused notice, the usage box and the bar, in percent only", () => {
    const html = render({ can_pay: false, notice: { title: "Replies are paused. Your publik balance is empty.", body: "chatmany sends no DMs and no public replies while your balance is empty." }, usage });
    expect(html).toContain("data-chatmany-no-balance");
    expect(html).toContain("Replies are paused. Your publik balance is empty.");
    expect(html).toContain("What chatmany uses");
    expect(html).toContain("chatmany used 12% of your plan’s monthly limit.");
    expect(html).toContain("All your apps used 40%. The limit resets on Dec 1.");
    expect(html).toContain("data-usage-bar");
    expect(html).toContain('aria-valuenow="12"');
    expect(html).toContain("Open your wallet");
    expect(html).not.toMatch(/\$\s?\d/);
  });

  it("the paused notice shows on every tab, the usage box only on Account", () => {
    const notice = { title: "Replies are paused. Your publik balance is empty.", body: "chatmany sends no DMs and no public replies while your balance is empty." };
    const html = renderToStaticMarkup(
      <Workspace status={CONNECTED} billing={{ can_pay: false, notice, usage }} onReconnect={() => undefined} reconnecting={false} onDisconnected={() => undefined} />,
    );
    expect(html).toContain("data-chatmany-no-balance");
    expect(html).not.toContain("data-chatmany-usage");
    expect(html).toContain('data-tab="people"');
    expect(html).toContain('data-tab="account"');
  });

  it("a balance that can pay: no notice, the box stays", () => {
    const html = render({ can_pay: true, notice: null, usage: { ...usage, hosting_share: null, used_share: null, resets_at: null, prepaid_left_share: 0.35, headline: "You have no plan, so chatmany uses your prepaid balance. 35% of it is left.", detail: null } });
    expect(html).not.toContain("data-chatmany-no-balance");
    expect(html).toContain("35% of it is left.");
    expect(html).not.toContain("data-usage-bar");
  });

  it("no billing read: neither", () => {
    const html = render(null);
    expect(html).not.toContain("data-chatmany-no-balance");
    expect(html).not.toContain("What chatmany uses");
  });
});

describe("waiting for Instagram", () => {
  it("offers I cancelled, start again, so a Cancel that never reached publik does not leave the person waiting", () => {
    const html = renderToStaticMarkup(<Connecting connectId="abcdefgh12345678" until={Date.now() + 600_000} onCancel={() => undefined} onRestart={() => undefined} onDone={() => undefined} />);
    expect(html).toContain("data-connect-restart");
    expect(html).toContain("I cancelled, start again");
    expect(html).toContain("Open Instagram again");
    expect(html).toContain("Stop waiting");
  });
});

describe("the version", () => {
  it("is the same in package.json, the publik module and the preload", () => {
    const root = join(__dirname, "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
    expect(readFileSync(join(root, "src/preload/preload.ts"), "utf8")).toContain(`version: "${pkg.version}"`);
  });
});
