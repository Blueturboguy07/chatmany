import type { AppBilling } from "../src/shared/bridge";
import type { ConnectedStatus } from "../src/shared/types";

/** One connected Instagram account and an empty balance: the inputs of the 0.1.5 markup in fixtures/instagram-0.1.5. */
export const CONNECTED: ConnectedStatus = {
  connected: true,
  username: "ada.makes",
  account_type: "MEDIA_CREATOR",
  profile_picture_url: null,
  ig_user_id: "1789",
  expires_at: 1_770_000_000,
  expires_in_days: 55,
  token_expired: false,
};

export const BILLING: AppBilling = {
  can_pay: false,
  notice: { title: "Replies are paused. Your publik balance is empty.", body: "chatmany sends no DMs and no public replies while your balance is empty." },
  usage: {
    hosting_share: 0.12,
    used_share: 0.4,
    resets_at: "2026-12-01T00:00:00Z",
    prepaid_left_share: null,
    headline: "chatmany used 12% of your plan’s monthly limit.",
    detail: "All your apps used 40%. The limit resets on Dec 1.",
    cost: "Hosting is charged at what it costs publik, plus 10%.",
  },
};
