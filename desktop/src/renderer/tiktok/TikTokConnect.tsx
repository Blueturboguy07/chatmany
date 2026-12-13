import { Check, CircleAlert, ExternalLink as ExternalIcon, Loader2, RotateCcw, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { TIKTOK_CONNECT, TIKTOK_CONNECT_ERROR_TEXT, TIKTOK_TIMEOUT_TEXT, TIKTOK_WAITING, type TikTokConnectError } from "../../shared/tiktok";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader } from "../components/ui/card";
import { BusyLabel, ExternalLink, Status, bridge } from "../ui";

export const TIKTOK_POLL_MS = 3_000;
export const TIKTOK_CONNECT_LIMIT_MS = 10 * 60_000;

/** Why the last TikTok connect did not finish. `start`: publik gave no link; `timeout`: 10 minutes passed. */
export type TikTokFailure = { error: TikTokConnectError | "timeout" | "start"; text: string };

export type TikTokConnectOutcome = { ok: true } | { ok: false; failure: TikTokFailure };

/** The button under a failure: "Try again", except after an expired link, whose sentence says "Connect TikTok". */
export function retryLabel(failure: TikTokFailure | null): string {
  if (!failure || failure.error === "expired") return TIKTOK_CONNECT.button;
  return TIKTOK_CONNECT.retry;
}

/**
 * TikTok, not connected: what chatmany does there, the one limit (no DMs,
 * the reply is public), what it reads and writes, the app name TikTok shows,
 * and one button. A connect that did not finish shows its sentence at the
 * top, and the button asks publik for a new link.
 */
export function TikTokConnectCard({ busy, failure = null, onConnect }: { busy: boolean; failure?: TikTokFailure | null; onConnect: () => void }) {
  const label = retryLabel(failure);
  return (
    <Card aria-labelledby="tt-connect-title" role="region" data-tiktok-connect>
      <CardHeader>
        <h2 id="tt-connect-title" className="text-base font-semibold">
          {TIKTOK_CONNECT.title}
        </h2>
        <CardDescription>{TIKTOK_CONNECT.body}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {failure ? (
          <Alert variant="destructive" data-tiktok-failure={failure.error}>
            <CircleAlert aria-hidden />
            <AlertDescription>
              <p>{failure.text}</p>
            </AlertDescription>
          </Alert>
        ) : null}
        <p data-tiktok-public-reply>{TIKTOK_CONNECT.publicReply}</p>
        <ul className="grid gap-2 text-muted-foreground">
          {[TIKTOK_CONNECT.reads, TIKTOK_CONNECT.appName, TIKTOK_CONNECT.password].map((line) => (
            <li key={line} className="flex gap-2">
              <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
              <span>{line}</span>
            </li>
          ))}
        </ul>
        <Button size="lg" className="w-full sm:w-fit" onClick={onConnect} disabled={busy} aria-busy={busy} data-tiktok-connect-button>
          <BusyLabel busy={busy} icon={label === TIKTOK_CONNECT.retry ? <RotateCw aria-hidden /> : undefined}>
            {label}
          </BusyLabel>
        </Button>
      </CardContent>
      <CardFooter className="gap-4 border-t text-xs">
        <ExternalLink href="https://publikhq.com/privacy#chatmany" className="text-muted-foreground hover:text-foreground">
          What publik keeps
        </ExternalLink>
        <ExternalLink href="https://publikhq.com/data-deletion#chatmany" className="text-muted-foreground hover:text-foreground">
          Data deletion
        </ExternalLink>
      </CardFooter>
    </Card>
  );
}

/**
 * Waiting for TikTok: the consent page is open in the system browser. Asks
 * publik every 3 seconds, for at most 10 minutes, how this connect went.
 *
 * TikTok binds the sign-in to the browser tab that opened the link: a page
 * left open and finished later can fail at TikTok and never reach publik.
 * So this is never a dead end: "Open the link again", "Start again" (a new
 * link), and "Stop waiting".
 */
export function TikTokWaiting({
  connectId,
  until,
  onCancel,
  onRestart,
  onDone,
}: {
  connectId: string;
  until: number;
  onCancel: () => void;
  onRestart: () => void;
  onDone: (outcome: TikTokConnectOutcome) => void;
}) {
  const [note, setNote] = useState("");
  const done = useRef(false);

  useEffect(() => {
    done.current = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const end = (outcome: TikTokConnectOutcome) => {
      if (done.current) return;
      done.current = true;
      onDone(outcome);
    };
    const tick = async () => {
      if (done.current) return;
      if (Date.now() >= until) return end({ ok: false, failure: { error: "timeout", text: TIKTOK_TIMEOUT_TEXT } });
      const res = await bridge().workspace.tiktokStatus(connectId);
      if (done.current) return;
      if (res.ok) {
        setNote("");
        const progress = res.data.connect;
        if (progress?.state === "connected") return end({ ok: true });
        if (progress?.state === "failed") return end({ ok: false, failure: { error: progress.error, text: TIKTOK_CONNECT_ERROR_TEXT[progress.error] } });
        if (progress?.state === "unknown") return end({ ok: false, failure: { error: "expired", text: TIKTOK_CONNECT_ERROR_TEXT.expired } });
        if (!progress && res.data.connected && res.data.status !== "needs_reconnect") return end({ ok: true });
      } else if (res.status === 401) {
        return; // the gate takes over
      } else {
        setNote(res.message);
      }
      timer = setTimeout(() => void tick(), TIKTOK_POLL_MS);
    };
    timer = setTimeout(() => void tick(), TIKTOK_POLL_MS);
    return () => {
      done.current = true;
      if (timer) clearTimeout(timer);
    };
  }, [connectId, until, onDone]);

  return (
    <Card aria-labelledby="tt-connecting-title" role="region" data-tiktok-waiting>
      <CardHeader>
        <h2 id="tt-connecting-title" className="text-base font-semibold">
          {TIKTOK_WAITING.title}
        </h2>
        <CardDescription>{TIKTOK_WAITING.body}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <p className="flex items-center gap-2 rounded-md bg-muted px-3 py-2 text-muted-foreground" role="status">
          <Loader2 aria-hidden className="size-4 animate-spin text-primary" /> {TIKTOK_WAITING.status}
        </p>
        <Status className="text-destructive">{note}</Status>
        <p className="text-muted-foreground">{TIKTOK_WAITING.help}</p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => {
              void bridge()
                .workspace.tiktokReopenConnect()
                .then((ok) => {
                  if (ok) toast(TIKTOK_WAITING.reopened);
                });
            }}
            data-tiktok-reopen
          >
            <ExternalIcon aria-hidden />
            {TIKTOK_WAITING.reopen}
          </Button>
          <Button variant="outline" onClick={onRestart} data-tiktok-restart>
            <RotateCcw aria-hidden />
            {TIKTOK_WAITING.restart}
          </Button>
          <Button variant="ghost" onClick={onCancel} data-tiktok-stop>
            {TIKTOK_WAITING.stop}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
