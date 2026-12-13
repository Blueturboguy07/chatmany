import { CircleAlert, Plus, RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { AppBilling } from "../../shared/bridge";
import { newTikTokDraft, tiktokDraftFromCampaign, type TikTokDraft } from "../../shared/campaign";
import { TIKTOK_ACCOUNT_LINE, TIKTOK_PAUSED_NOTICE, TIKTOK_RECONNECT_TITLE, type TikTokCampaignRow, type TikTokConnectedStatus, type TikTokVideo } from "../../shared/tiktok";
import type { DashboardView, StatusView } from "../../shared/types";
import { EmptyState } from "../components/EmptyState";
import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Skeleton } from "../components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { HostingUsage, NoBalanceNotice, type Load, type Tab } from "../components/Workspace";
import { BusyLabel, ExternalLink, bridge } from "../ui";
import { InstagramConnectionCard, TikTokConnectionCard } from "./TikTokAccount";
import { TikTokBuilder } from "./TikTokBuilder";
import { TikTokPeople } from "./TikTokPeople";
import { TikTokRow } from "./TikTokRow";
import { TikTokImage } from "./parts";

const COUNT = new Intl.NumberFormat("en-US");

/** Only TikTok automations: a service that ignored `platform` would send Instagram ones. */
function tiktokOnly(rows: unknown): TikTokCampaignRow[] {
  return Array.isArray(rows) ? rows.filter((r): r is TikTokCampaignRow => Boolean(r) && typeof r === "object" && (r as { platform?: unknown }).platform === "tiktok") : [];
}

/**
 * The connected TikTok view, in the layout of the Instagram one: whose
 * account it is and the same three tabs. Automations: the last 30 days in
 * two numbers and the automations (the builder takes the tab while one is
 * open). People: everyone who got a reply, with the CSV. Account: what
 * chatmany uses, and both connections. A connection TikTok ended, or an
 * empty balance, shows above the tabs, on every tab.
 */
export function TikTokWorkspace({
  status,
  billing = null,
  instagram,
  onReconnect,
  reconnecting,
  onDisconnected,
  onShowInstagram,
  onInstagramDisconnected,
  initialTab = "automations",
  preload,
}: {
  status: TikTokConnectedStatus;
  billing?: AppBilling | null;
  /** The Instagram connection, for the Account tab. */
  instagram: Load<StatusView>;
  onReconnect: () => void;
  reconnecting: boolean;
  /** TikTok was disconnected here. */
  onDisconnected: () => void;
  onShowInstagram: () => void;
  onInstagramDisconnected: () => void;
  initialTab?: Tab;
  /** Lists already known (a test): nothing is asked on the first draw. */
  preload?: { campaigns: Load<TikTokCampaignRow[]>; media: Load<TikTokVideo[]>; summary: Load<DashboardView> };
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [media, setMedia] = useState<Load<TikTokVideo[]>>(preload?.media ?? { state: "loading" });
  const [campaigns, setCampaigns] = useState<Load<TikTokCampaignRow[]>>(preload?.campaigns ?? { state: "loading" });
  const [summary, setSummary] = useState<Load<DashboardView>>(preload?.summary ?? { state: "loading" });
  const [draft, setDraft] = useState<TikTokDraft | null>(null);

  // The video covers are signed links that expire: the list is asked again each time the builder opens.
  const loadMedia = useCallback(async () => {
    setMedia({ state: "loading" });
    const res = await bridge().workspace.api<{ media?: TikTokVideo[] }>("tiktok/media", { platform: "tiktok" });
    setMedia(res.ok ? { state: "ready", data: Array.isArray(res.data?.media) ? res.data.media : [] } : { state: "error", message: res.message });
  }, []);

  const loadCampaigns = useCallback(async () => {
    const res = await bridge().workspace.api<{ campaigns?: unknown }>("campaigns?platform=tiktok", { platform: "tiktok" });
    setCampaigns(res.ok ? { state: "ready", data: tiktokOnly(res.data?.campaigns) } : { state: "error", message: res.message });
  }, []);

  const loadSummary = useCallback(async () => {
    const res = await bridge().workspace.api<DashboardView>("dashboard?days=30&platform=tiktok", { platform: "tiktok" });
    setSummary(res.ok ? { state: "ready", data: res.data } : { state: "error", message: res.message });
  }, []);

  useEffect(() => {
    if (preload) return;
    void loadMedia();
    void loadCampaigns();
    void loadSummary();
  }, [preload, loadMedia, loadCampaigns, loadSummary]);

  const rows = campaigns.state === "ready" ? campaigns.data : [];
  const videoById = new Map((media.state === "ready" ? media.data : []).map((m) => [m.id, m]));
  const empty = campaigns.state === "ready" && rows.length === 0;

  function open(next: TikTokDraft) {
    setDraft(next);
    setTab("automations");
    void loadMedia();
    window.scrollTo({ top: 0 });
  }

  const trigger = (value: Tab, label: string) => (
    <TabsTrigger value={value} onClick={() => setTab(value)} data-tiktok-tab={value}>
      {label}
    </TabsTrigger>
  );

  const notice = billing && !billing.can_pay && billing.notice ? billing.notice : status.status === "paused_credit" ? TIKTOK_PAUSED_NOTICE : null;

  return (
    <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)} className="gap-4" data-tiktok-workspace>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TikTokAccountHeader status={status} />
        <TabsList className="w-full sm:w-fit">
          {trigger("automations", "Automations")}
          {trigger("people", "People")}
          {trigger("account", "Account")}
        </TabsList>
      </div>

      {status.status === "needs_reconnect" ? (
        <Alert variant="destructive" data-tiktok-reconnect>
          <CircleAlert aria-hidden />
          <AlertTitle>{TIKTOK_RECONNECT_TITLE}</AlertTitle>
          <AlertDescription>
            <Button variant="outline" size="sm" className="mt-1 text-foreground" onClick={onReconnect} disabled={reconnecting} aria-busy={reconnecting}>
              <BusyLabel busy={reconnecting}>Connect again</BusyLabel>
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {notice ? <NoBalanceNotice notice={notice} /> : null}

      <TabsContent value="automations" className="grid gap-6">
        {draft ? (
          <TikTokBuilder
            key={draft.campaign_id || "new"}
            initial={draft}
            media={media}
            onRetryMedia={() => void loadMedia()}
            status={status}
            onCancel={() => setDraft(null)}
            onSaved={(name) => {
              setDraft(null);
              toast.success(`Saved “${name}”.`);
              void loadCampaigns();
              void loadSummary();
            }}
          />
        ) : (
          <>
            <SummaryTiles summary={summary} />
            <section className="grid gap-3" aria-labelledby="tt-automations-title">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="grid gap-0.5">
                  <h2 id="tt-automations-title" className="text-base font-semibold">
                    Automations
                  </h2>
                  <p className="text-muted-foreground">Each one watches one video for a keyword and posts one public reply.</p>
                </div>
                {empty || campaigns.state !== "ready" ? null : (
                  <Button onClick={() => open(newTikTokDraft())} data-tiktok-new-automation>
                    <Plus aria-hidden />
                    New automation
                  </Button>
                )}
              </div>

              {campaigns.state === "loading" ? (
                <Card className="gap-0 py-0" aria-busy="true">
                  {[0, 1].map((i) => (
                    <div key={i} className="flex items-center gap-3 border-b p-4 last:border-0">
                      <Skeleton className="h-16 w-12" />
                      <div className="grid flex-1 gap-2">
                        <Skeleton className="h-4 w-40" />
                        <Skeleton className="h-3 w-56 max-w-full" />
                      </div>
                    </div>
                  ))}
                </Card>
              ) : campaigns.state === "error" ? (
                <EmptyState text={`Your automations didn’t load. ${campaigns.message}`}>
                  <Button variant="outline" size="sm" onClick={() => void loadCampaigns()}>
                    <RotateCw aria-hidden />
                    Try again
                  </Button>
                </EmptyState>
              ) : empty ? (
                <EmptyState text="No automations yet. Make one: pick a video, a keyword and your reply.">
                  <Button size="sm" onClick={() => open(newTikTokDraft())} data-tiktok-new-automation>
                    <Plus aria-hidden />
                    New automation
                  </Button>
                </EmptyState>
              ) : (
                <Card className="gap-0 py-0">
                  <ul className="divide-y">
                    {rows.map((row) => (
                      <TikTokRow
                        key={row.campaign_id}
                        row={row}
                        video={videoById.get(row.media_id) ?? null}
                        onEdit={() => open(tiktokDraftFromCampaign(row))}
                        onChanged={() => {
                          void loadCampaigns();
                          void loadSummary();
                        }}
                      />
                    ))}
                  </ul>
                </Card>
              )}
            </section>
          </>
        )}
      </TabsContent>

      <TabsContent value="people">
        <TikTokPeople campaigns={rows} />
      </TabsContent>

      <TabsContent value="account" className="grid gap-4">
        {billing ? <HostingUsage billing={billing} titleId="tt-usage-title" /> : null}
        <TikTokConnectionCard status={{ state: "ready", data: status }} idPrefix="tt-account" onRetry={() => undefined} onOpenTikTok={onReconnect} onDisconnected={onDisconnected} />
        <InstagramConnectionCard instagram={instagram} onShowInstagram={onShowInstagram} onDisconnected={onInstagramDisconnected} />
        <p className="flex gap-4 text-xs">
          <ExternalLink href="https://publikhq.com/privacy#chatmany" className="text-muted-foreground hover:text-foreground">
            What publik keeps
          </ExternalLink>
          <ExternalLink href="https://publikhq.com/data-deletion#chatmany" className="text-muted-foreground hover:text-foreground">
            Data deletion
          </ExternalLink>
        </p>
      </TabsContent>
    </Tabs>
  );
}

/** The avatar, @username and the platform's name. A business flag is never shown: any creator account works. */
function TikTokAccountHeader({ status }: { status: TikTokConnectedStatus }) {
  const name = status.username ? `@${status.username}` : (status.display_name ?? "Your account");
  const paused = status.status !== "active";
  return (
    <div className="flex min-w-0 items-center gap-3" data-tiktok-header>
      <TikTokImage src={status.avatar_url} className="size-9 rounded-full border font-semibold" fallback={(status.username ?? status.display_name ?? "?").slice(0, 1).toUpperCase()} />
      <div className="min-w-0">
        <p className="truncate font-medium" translate="no">
          {name}
        </p>
        <p className="truncate text-xs text-muted-foreground">{TIKTOK_ACCOUNT_LINE}</p>
      </div>
      {paused ? (
        <Badge variant="destructive">Paused</Badge>
      ) : (
        <Badge variant="outline" className="text-muted-foreground">
          <span aria-hidden className="size-1.5 rounded-full bg-success" />
          Connected
        </Badge>
      )}
    </div>
  );
}

function SummaryTiles({ summary }: { summary: Load<DashboardView> }) {
  const cards = summary.state === "ready" ? summary.data?.cards : null;
  const tiles: Array<[string, number | null]> = [
    ["Comments with a keyword", cards ? (cards.comments ?? 0) : null],
    ["Replies posted", cards ? (cards.sends ?? 0) : null],
  ];
  return (
    <section className="grid gap-2" aria-labelledby="tt-summary-title">
      <h2 id="tt-summary-title" className="text-xs font-medium text-muted-foreground">
        Last 30 days, all automations
      </h2>
      {summary.state === "error" ? (
        <p className="text-muted-foreground">These numbers didn’t load. {summary.message}</p>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          {tiles.map(([label, value]) => (
            <Card key={label} className="gap-1 px-4 py-3" data-tiktok-summary-tile>
              <p className="text-xs leading-tight text-muted-foreground">{label}</p>
              {value === null ? <Skeleton className="h-7 w-12" /> : <p className="text-2xl font-semibold tabular-nums">{COUNT.format(value)}</p>}
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
