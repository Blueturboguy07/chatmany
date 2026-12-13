import { RotateCw, Unplug } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { TIKTOK_ACCOUNT, TIKTOK_CONNECT, TIKTOK_DISCONNECTED_TEXT, TIKTOK_RECONNECT_TITLE, type TikTokStatusView } from "../../shared/tiktok";
import type { StatusView } from "../../shared/types";
import { DisconnectSection } from "../components/DisconnectSection";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "../components/ui/card";
import { Skeleton } from "../components/ui/skeleton";
import type { Load } from "../components/Workspace";
import { BusyLabel, bridge } from "../ui";

/**
 * The TikTok connection on an Account tab: its state and its own Disconnect.
 * Disconnect removes only the TikTok side (publik's tiktok/disconnect); the
 * Instagram side stays. Not connected: a button that shows the TikTok side,
 * where the connect card is.
 */
export function TikTokConnectionCard({
  status,
  idPrefix,
  onRetry,
  onOpenTikTok,
  onDisconnected,
}: {
  status: Load<TikTokStatusView>;
  /** Keeps the ids apart when both platforms' Account tabs are in the page. */
  idPrefix: string;
  onRetry: () => void;
  onOpenTikTok: () => void;
  onDisconnected: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const titleId = `${idPrefix}-tiktok-title`;

  async function disconnect() {
    setWorking(true);
    setError("");
    const res = await bridge().workspace.tiktokDisconnect();
    setWorking(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setOpen(false);
    toast.success(TIKTOK_DISCONNECTED_TEXT);
    onDisconnected();
  }

  if (status.state !== "ready" || !status.data.connected) {
    return (
      <Card role="region" aria-labelledby={titleId} data-tiktok-account={status.state === "ready" ? "not_connected" : status.state}>
        <CardHeader>
          <h2 id={titleId} className="flex items-center gap-2 font-semibold">
            {TIKTOK_ACCOUNT.title}
            {status.state === "ready" ? (
              <Badge variant="outline" className="font-normal text-muted-foreground">
                Not connected
              </Badge>
            ) : null}
          </h2>
          {status.state === "loading" ? (
            <Skeleton className="h-4 w-48" />
          ) : (
            <CardDescription>{status.state === "error" ? `${TIKTOK_ACCOUNT.statusFailed} ${status.message}` : TIKTOK_ACCOUNT.notConnected}</CardDescription>
          )}
        </CardHeader>
        {status.state === "loading" ? null : (
          <CardContent>
            {status.state === "error" ? (
              <Button variant="outline" onClick={onRetry}>
                <RotateCw aria-hidden />
                Try again
              </Button>
            ) : (
              <Button variant="outline" onClick={onOpenTikTok} data-tiktok-account-connect>
                {TIKTOK_CONNECT.button}
              </Button>
            )}
          </CardContent>
        )}
      </Card>
    );
  }

  const account = status.data;
  const who = account.username ? `@${account.username}` : "Your account";
  const paused = account.status !== "active";

  return (
    <Card className="border-destructive/30" role="region" aria-labelledby={titleId} data-tiktok-account="connected">
      <CardHeader>
        <h2 id={titleId} className="font-semibold">
          {TIKTOK_ACCOUNT.disconnectTitle}
        </h2>
        <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span className="font-medium text-foreground" translate="no">
            {who}
          </span>
          {paused ? (
            <Badge variant="destructive">Paused</Badge>
          ) : (
            <Badge variant="outline" className="text-muted-foreground">
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
              Connected
            </Badge>
          )}
        </p>
        <CardDescription>{account.status === "needs_reconnect" ? TIKTOK_RECONNECT_TITLE : TIKTOK_ACCOUNT.dialogBody}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        {account.status === "needs_reconnect" ? (
          <Button variant="outline" onClick={onOpenTikTok}>
            Connect again
          </Button>
        ) : null}
        <AlertDialog
          open={open}
          onOpenChange={(next) => {
            if (working) return;
            setOpen(next);
            if (next) setError("");
          }}
        >
          <AlertDialogTrigger asChild>
            <Button variant="destructive" data-tiktok-disconnect-button>
              <Unplug aria-hidden />
              {TIKTOK_ACCOUNT.disconnectTitle}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent data-tiktok-disconnect-dialog>
            <AlertDialogHeader>
              <AlertDialogTitle>{TIKTOK_ACCOUNT.dialogTitle}</AlertDialogTitle>
              <AlertDialogDescription>{TIKTOK_ACCOUNT.dialogBody}</AlertDialogDescription>
            </AlertDialogHeader>
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={working} data-tiktok-disconnect-keep>
                Keep it connected
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={working}
                aria-busy={working}
                onClick={(event) => {
                  event.preventDefault();
                  void disconnect();
                }}
                data-tiktok-disconnect-confirm
              >
                <BusyLabel busy={working}>{TIKTOK_ACCOUNT.confirm}</BusyLabel>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}

/**
 * The TikTok connection on the Instagram side's Account tab. It asks publik
 * only while that tab is open, and again when `revision` changes (TikTok was
 * connected or disconnected on the TikTok side).
 */
export function TikTokConnectionLoader({ revision, onOpenTikTok, onChanged }: { revision: number; onOpenTikTok: () => void; onChanged: () => void }) {
  const [status, setStatus] = useState<Load<TikTokStatusView>>({ state: "loading" });

  const load = useCallback(async () => {
    setStatus({ state: "loading" });
    const res = await bridge().workspace.tiktokStatus();
    if (!res.ok) setStatus({ state: "error", message: res.message });
    else {
      const { connect: _connect, ...view } = res.data;
      setStatus({ state: "ready", data: view as TikTokStatusView });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, revision]);

  return (
    <TikTokConnectionCard
      status={status}
      idPrefix="ig-account"
      onRetry={() => void load()}
      onOpenTikTok={onOpenTikTok}
      onDisconnected={() => {
        void load();
        onChanged();
      }}
    />
  );
}

/**
 * The Instagram connection on the TikTok side's Account tab: Instagram's own
 * Disconnect, in its own words, or a button that shows the Instagram side.
 */
export function InstagramConnectionCard({ instagram, onShowInstagram, onDisconnected }: { instagram: Load<StatusView>; onShowInstagram: () => void; onDisconnected: () => void }) {
  if (instagram.state === "ready" && instagram.data.connected) {
    return <DisconnectSection username={instagram.data.username} onDisconnected={onDisconnected} title="Disconnect Instagram" titleId="tt-ig-disconnect-title" />;
  }
  return (
    <Card role="region" aria-labelledby="tt-ig-title" data-instagram-account={instagram.state === "ready" ? "not_connected" : instagram.state}>
      <CardHeader>
        <h2 id="tt-ig-title" className="flex items-center gap-2 font-semibold">
          Instagram
          {instagram.state === "ready" ? (
            <Badge variant="outline" className="font-normal text-muted-foreground">
              Not connected
            </Badge>
          ) : null}
        </h2>
        {instagram.state === "loading" ? (
          <Skeleton className="h-4 w-48" />
        ) : (
          <CardDescription>{instagram.state === "ready" ? "Instagram is not connected." : `The Instagram connection didn’t load. ${instagram.message}`}</CardDescription>
        )}
      </CardHeader>
      {instagram.state === "loading" ? null : (
        <CardContent>
          <Button variant="outline" onClick={onShowInstagram} data-instagram-account-open>
            {instagram.state === "ready" ? "Connect Instagram" : "Show Instagram"}
          </Button>
        </CardContent>
      )}
    </Card>
  );
}
