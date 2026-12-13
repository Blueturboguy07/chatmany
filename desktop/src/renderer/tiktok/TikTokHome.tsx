import { CircleAlert, RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { AppBilling } from "../../shared/bridge";
import { UNAVAILABLE } from "../../shared/messages";
import { TIKTOK_CONNECTED_TEXT, TIKTOK_LOAD_FAILED, type TikTokStatusView } from "../../shared/tiktok";
import type { StatusView } from "../../shared/types";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "../components/ui/card";
import { Skeleton } from "../components/ui/skeleton";
import type { Load } from "../components/Workspace";
import { bridge } from "../ui";
import { TIKTOK_CONNECT_LIMIT_MS, TikTokConnectCard, TikTokWaiting, type TikTokConnectOutcome, type TikTokFailure } from "./TikTokConnect";
import { TikTokWorkspace } from "./TikTokWorkspace";

export type TikTokPage = { kind: "loading" } | { kind: "unavailable" } | { kind: "error"; message: string } | { kind: "ready"; status: TikTokStatusView };

/** How the TikTok connect is going. The consent page is in the system browser. */
export type TikTokPhase = { phase: "idle" } | { phase: "starting" } | { phase: "waiting"; connectId: string; until: number };

/**
 * The TikTok side, under the platform switch. One of these screens
 * (`data-tiktok-screen`): loading, error (with Try again), unavailable,
 * connect (one button; a connect that did not finish says why in the card,
 * and the button asks for a new link), connecting (waiting for the browser),
 * workspace. It stays in the page once opened, so a wait or an open builder
 * survives a look at the Instagram side.
 */
export function TikTokHome({
  revision = 0,
  billing,
  instagram,
  onShowInstagram,
  onInstagramDisconnected,
  onChanged,
  initial,
}: {
  /**
   * Goes up when a connection changed elsewhere (TikTok disconnected on Instagram's Account tab,
   * Instagram disconnected): the TikTok status is asked again without a loading screen, so an
   * open builder stays open while TikTok stays connected.
   */
  revision?: number;
  /** From the Instagram status answer: publik reads billing once for both platforms. */
  billing: AppBilling | null;
  instagram: Load<StatusView>;
  onShowInstagram: () => void;
  onInstagramDisconnected: () => void;
  /** TikTok was connected or disconnected here. */
  onChanged: () => void;
  /** A state to start in (a test): nothing is asked on the first draw. */
  initial?: { page: TikTokPage; phase?: TikTokPhase; failure?: TikTokFailure | null };
}) {
  const [page, setPage] = useState<TikTokPage>(initial?.page ?? { kind: "loading" });
  const [phase, setPhase] = useState<TikTokPhase>(initial?.phase ?? { phase: "idle" });
  const [failure, setFailure] = useState<TikTokFailure | null>(initial?.failure ?? null);

  const load = useCallback(async () => {
    setPage({ kind: "loading" });
    const res = await bridge().workspace.tiktokStatus();
    if (res.ok) {
      const { connect: _connect, ...status } = res.data;
      setPage({ kind: "ready", status: status as TikTokStatusView });
    } else if (res.error === UNAVAILABLE) setPage({ kind: "unavailable" });
    else setPage({ kind: "error", message: res.message });
  }, []);

  useEffect(() => {
    if (initial) return;
    void load();
  }, [initial, load]);

  const seenRevision = useRef(revision);
  useEffect(() => {
    if (revision === seenRevision.current) return;
    seenRevision.current = revision;
    let live = true;
    void bridge()
      .workspace.tiktokStatus()
      .then((res) => {
        if (!live || !res.ok) return;
        const { connect: _connect, ...rest } = res.data;
        const status = rest as TikTokStatusView;
        setPage((current) => (current.kind === "ready" && JSON.stringify(current.status) === JSON.stringify(status) ? current : { kind: "ready", status }));
      });
    return () => {
      live = false;
    };
  }, [revision]);

  const startConnect = useCallback(async () => {
    setFailure(null);
    setPhase({ phase: "starting" });
    const res = await bridge().workspace.tiktokConnect();
    if (!res.ok) {
      setPhase({ phase: "idle" });
      setFailure({ error: "start", text: res.message });
      return;
    }
    setPhase({ phase: "waiting", connectId: res.data.connect_id, until: Date.now() + TIKTOK_CONNECT_LIMIT_MS });
  }, []);

  const finish = useCallback(
    async (outcome: TikTokConnectOutcome) => {
      setPhase({ phase: "idle" });
      if (outcome.ok) {
        setFailure(null);
        toast.success(TIKTOK_CONNECTED_TEXT);
        onChanged();
        await load();
      } else {
        setFailure(outcome.failure);
      }
    },
    [load, onChanged],
  );

  const disconnected = useCallback(async () => {
    setFailure(null);
    onChanged();
    await load();
  }, [load, onChanged]);

  const connected = page.kind === "ready" && page.status.connected ? page.status : null;
  let screen = "loading";
  let body: React.ReactNode = <LoadingView />;
  if (phase.phase === "waiting") {
    screen = "connecting";
    body = (
      <Narrow>
        <TikTokWaiting
          key={phase.connectId}
          connectId={phase.connectId}
          until={phase.until}
          onCancel={() => setPhase({ phase: "idle" })}
          onRestart={() => void startConnect()}
          onDone={finish}
        />
      </Narrow>
    );
  } else if (page.kind === "unavailable") {
    screen = "unavailable";
    body = <Plain title="chatmany is not available yet." body="publik is still setting it up. Try again later." onRetry={load} />;
  } else if (page.kind === "error") {
    screen = "error";
    body = <Plain title={TIKTOK_LOAD_FAILED} body={page.message} onRetry={load} />;
  } else if (connected) {
    screen = "workspace";
    body = (
      <TikTokWorkspace
        status={connected}
        billing={billing}
        instagram={instagram}
        onReconnect={() => void startConnect()}
        reconnecting={phase.phase === "starting"}
        onDisconnected={() => void disconnected()}
        onShowInstagram={onShowInstagram}
        onInstagramDisconnected={onInstagramDisconnected}
      />
    );
  } else if (page.kind === "ready") {
    screen = "connect";
    body = (
      <Narrow>
        <TikTokConnectCard busy={phase.phase === "starting"} failure={failure} onConnect={() => void startConnect()} />
      </Narrow>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-4" data-tiktok-screen={screen}>
      {/* A reconnect from the workspace that did not finish says why above it; the connect card says it inside. */}
      {failure && screen === "workspace" ? (
        <Alert variant="destructive" data-tiktok-failure={failure.error}>
          <CircleAlert aria-hidden />
          <AlertDescription>{failure.text}</AlertDescription>
        </Alert>
      ) : null}
      {body}
    </div>
  );
}

function Narrow({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto w-full max-w-lg sm:pt-6">{children}</div>;
}

function LoadingView() {
  return (
    <div className="grid gap-4" aria-busy="true">
      <span className="sr-only" role="status">
        Loading…
      </span>
      <div className="flex items-center gap-3">
        <Skeleton className="size-9 rounded-full" />
        <div className="grid gap-1.5">
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-3 w-24" />
        </div>
      </div>
      <Skeleton className="h-9 w-72 max-w-full" />
      <div className="grid grid-cols-2 gap-3">
        <Skeleton className="h-[74px]" />
        <Skeleton className="h-[74px]" />
      </div>
      <Skeleton className="h-40" />
    </div>
  );
}

function Plain({ title, body, onRetry }: { title: string; body: string; onRetry: () => void }) {
  return (
    <Narrow>
      <Card>
        <CardHeader>
          <h2 className="font-semibold">{title}</h2>
          <CardDescription>{body}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" onClick={onRetry}>
            <RotateCw aria-hidden />
            Try again
          </Button>
        </CardContent>
      </Card>
    </Narrow>
  );
}
