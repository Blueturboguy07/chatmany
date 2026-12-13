import { Check, Plus, RotateCw, Trash2 } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import {
  REPLY_TOO_LONG,
  TIKTOK_REPLIES_MAX,
  TIKTOK_REPLY_MAX,
  replyLength,
  splitWords,
  tiktokCampaignFromDraft,
  tiktokDraftProblems,
  type TikTokDraft,
  type TikTokDraftProblem,
  type TikTokField,
} from "../../shared/campaign";
import { TIKTOK, TIKTOK_NO_VIDEOS, type TikTokConnectedStatus, type TikTokVideo } from "../../shared/tiktok";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../components/ui/alert-dialog";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Skeleton } from "../components/ui/skeleton";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import type { Load } from "../components/Workspace";
import { cn } from "../lib/utils";
import { BusyLabel, Status, bridge } from "../ui";
import { TikTokImage, videoLabel } from "./parts";

const SHOWN_VIDEOS = 12;

function idSuffix(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The element a problem points at, so Save can move the focus there. */
const fieldId = (field: TikTokField) => `tt-${field}`;

/**
 * "New automation" and "Edit" for TikTok, in the layout of the Instagram
 * builder with fewer steps: (1) the video, (2) the keywords and the words to
 * skip, (3) the reply: 1 to 5 texts of at most 150 characters, of which
 * chatmany picks one at random. On a wide window the preview is on the
 * right: a sample comment with the first keyword, and the reply under it.
 * Save and Cancel stay in view at the bottom. A problem shows next to its
 * field and stops the save; a reply that is too long says so while it is
 * typed. Closing with unsaved changes asks first, in a dialog in the page.
 */
export function TikTokBuilder({
  initial,
  media,
  onRetryMedia,
  status,
  onCancel,
  onSaved,
  showProblems = false,
}: {
  initial: TikTokDraft;
  media: Load<TikTokVideo[]>;
  onRetryMedia: () => void;
  status: TikTokConnectedStatus;
  onCancel: () => void;
  onSaved: (name: string) => void;
  /** Show every problem from the start (as after a Save press). */
  showProblems?: boolean;
}) {
  const [draft, setDraft] = useState<TikTokDraft>(initial);
  const [tried, setTried] = useState(showProblems);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [closing, setClosing] = useState(false);
  const [shownReply, setShownReply] = useState(0);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const editing = Boolean(initial.campaign_id);

  const problems = tiktokDraftProblems(draft);
  // Before the first Save press, only a reply that is already too long says so.
  const visible = tried ? problems : problems.filter((p) => p.message === REPLY_TOO_LONG);
  const problemFor = (field: TikTokField): TikTokDraftProblem | undefined => visible.find((p) => p.field === field);

  const set = <K extends keyof TikTokDraft>(key: K, value: TikTokDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setSaveError("");
  };
  const setReply = (index: number, text: string) => set("replies", draft.replies.map((r, i) => (i === index ? text : r)));
  const addReply = () => {
    if (draft.replies.length >= TIKTOK_REPLIES_MAX) return;
    const next = draft.replies.length;
    set("replies", [...draft.replies, ""]);
    setShownReply(next);
    // The new field takes the focus once it is drawn.
    setTimeout(() => document.getElementById(fieldId(`reply-${next}`))?.focus(), 0);
  };
  const removeReply = (index: number) => {
    set(
      "replies",
      draft.replies.filter((_, i) => i !== index),
    );
    setShownReply((shown) => (shown >= index && shown > 0 ? shown - 1 : shown));
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    const first = problems[0];
    if (first) {
      document.getElementById(fieldId(first.field))?.focus();
      return;
    }
    const campaign = tiktokCampaignFromDraft(draft, idSuffix());
    setSaving(true);
    setSaveError("");
    const res = await bridge().workspace.api<{ ok: boolean; campaign_id?: string }>("campaigns", { method: "POST", body: { campaign, active: draft.active }, platform: "tiktok" });
    setSaving(false);
    if (!res.ok) {
      setSaveError(res.message);
      return;
    }
    onSaved(campaign.name ?? campaign.campaign_id);
  }

  function cancel() {
    if (dirty) setClosing(true);
    else onCancel();
  }

  const items = media.state === "ready" ? media.data : [];
  const shown = showAll ? items : items.slice(0, SHOWN_VIDEOS);
  // An older video an automation already watches stays in view when the grid is short.
  const picked = items.find((m) => m.id === draft.media_id);
  if (picked && !shown.includes(picked)) shown.push(picked);
  const selectedMissing = Boolean(draft.media_id) && media.state === "ready" && !items.some((m) => m.id === draft.media_id);
  const invalid = (field: TikTokField) => (problemFor(field) ? true : undefined);
  const count = problems.length;

  return (
    <Card id="tt-builder" className="gap-0 py-0" role="region" aria-labelledby="tt-builder-title" data-tiktok-builder>
      <form onSubmit={save} noValidate>
        <div className="grid gap-0.5 border-b px-4 py-3">
          <h2 id="tt-builder-title" className="text-base font-semibold">
            {editing ? "Edit automation" : "New automation"}
          </h2>
          <p className="text-xs text-muted-foreground">Pick a video, a keyword and your reply.</p>
        </div>

        <div className="grid gap-6 p-4 md:grid-cols-[minmax(0,1fr)_minmax(260px,300px)]">
          <div className="grid content-start gap-6">
            <fieldset className="grid gap-2">
              <legend className="mb-2 text-sm font-medium">1. The video it watches</legend>
              {media.state === "loading" ? (
                <div className="grid grid-cols-4 gap-2 sm:grid-cols-6" aria-busy="true">
                  {Array.from({ length: 6 }, (_, i) => (
                    <Skeleton key={i} className="aspect-[3/4]" />
                  ))}
                </div>
              ) : media.state === "error" ? (
                <VideoNote text={`Your videos didn’t load. ${media.message}`} onRetry={onRetryMedia} />
              ) : items.length === 0 ? (
                <VideoNote text={TIKTOK_NO_VIDEOS} onRetry={onRetryMedia} />
              ) : (
                <>
                  <div
                    id={fieldId("media")}
                    role="radiogroup"
                    aria-label="Pick a video"
                    aria-invalid={invalid("media")}
                    aria-describedby={problemFor("media") ? "tt-media-problem" : undefined}
                    tabIndex={-1}
                    className="grid grid-cols-4 gap-2 rounded-md outline-none sm:grid-cols-6"
                    data-tiktok-video-picker
                  >
                    {shown.map((m, i) => {
                      const selected = m.id === draft.media_id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          aria-label={videoLabel(m.caption, i)}
                          onClick={() => set("media_id", m.id)}
                          className={cn(
                            "relative aspect-[3/4] overflow-hidden rounded-md border bg-muted outline-none transition-shadow focus-visible:ring-[3px] focus-visible:ring-ring/50",
                            selected ? "ring-2 ring-primary ring-offset-2 ring-offset-card" : "hover:opacity-90",
                          )}
                        >
                          <TikTokImage src={m.thumbnail_url} className="size-full" fallback={<span className="p-1 text-center text-[11px]">No preview</span>} />
                          {selected ? (
                            <span aria-hidden className="absolute top-1 right-1 grid size-5 place-items-center rounded-full bg-primary text-primary-foreground shadow-sm">
                              <Check className="size-3" strokeWidth={3} />
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                  {items.length > SHOWN_VIDEOS ? (
                    <Button type="button" variant="link" size="sm" className="h-auto justify-self-start px-0" onClick={() => setShowAll((v) => !v)}>
                      {showAll ? "Show fewer" : `Show all ${items.length}`}
                    </Button>
                  ) : null}
                  {selectedMissing ? <Help>The video this automation watches is older than your {items.length} most recent. It stays picked.</Help> : null}
                </>
              )}
              <Problem id="tt-media-problem">{problemFor("media")?.message}</Problem>
            </fieldset>

            <fieldset className="grid gap-4">
              <legend className="mb-2 text-sm font-medium">2. Keywords</legend>
              <Field id={fieldId("keywords")} label="Keywords" help="Separate them with commas. A comment that has one of these words gets your reply. Capital letters do not matter.">
                <Input
                  id={fieldId("keywords")}
                  value={draft.keywords}
                  onChange={(e) => set("keywords", e.target.value)}
                  placeholder="LINK, GUIDE"
                  autoComplete="off"
                  aria-invalid={invalid("keywords")}
                  aria-describedby={[problemFor("keywords") ? "tt-keywords-problem" : null, "tt-keywords-help"].filter(Boolean).join(" ")}
                />
                <Problem id="tt-keywords-problem">{problemFor("keywords")?.message}</Problem>
              </Field>
              <Field id="tt-exclude" label="Words to skip" hint=" (optional)" help="A comment with one of these words gets no reply, even with a keyword in it.">
                <Input id="tt-exclude" value={draft.exclude} onChange={(e) => set("exclude", e.target.value)} placeholder="scam, fake" autoComplete="off" aria-describedby="tt-exclude-help" />
              </Field>
            </fieldset>

            <fieldset className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3" data-tiktok-replies>
              <legend className="mb-1 text-sm font-medium">3. Your reply</legend>
              <Help id="tt-replies-help">chatmany posts it under each comment that has a keyword. Write up to {TIKTOK_REPLIES_MAX}: chatmany picks one at random.</Help>
              {draft.replies.map((text, i) => {
                const field = `reply-${i}` as const;
                const length = replyLength(text);
                const over = length > TIKTOK_REPLY_MAX;
                const problem = problemFor(field);
                return (
                  <div key={i} className="grid gap-1.5" data-tiktok-reply={i}>
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor={fieldId(field)}>Reply {i + 1}</Label>
                      <span id={`tt-${field}-count`} className={cn("text-xs tabular-nums", over ? "font-medium text-destructive" : "text-muted-foreground")} data-tiktok-counter>
                        {length}/{TIKTOK_REPLY_MAX}
                      </span>
                    </div>
                    <div className="flex items-start gap-2">
                      <Textarea
                        id={fieldId(field)}
                        value={text}
                        onChange={(e) => setReply(i, e.target.value)}
                        onFocus={() => setShownReply(i)}
                        rows={2}
                        // The text box sizes itself to its text: without this, one long word (a link) makes it wider than the page.
                        className="min-w-0 [overflow-wrap:anywhere]"
                        placeholder={i === 0 ? "Thanks! The link is in my bio." : "Another way to say it"}
                        aria-invalid={problem ? true : undefined}
                        aria-describedby={[`tt-${field}-count`, problem ? `tt-${field}-problem` : null, i === 0 ? "tt-replies-help" : null].filter(Boolean).join(" ")}
                      />
                      {draft.replies.length > 1 ? (
                        <Button type="button" variant="ghost" size="icon" className="size-9 shrink-0 text-muted-foreground hover:text-destructive" onClick={() => removeReply(i)} aria-label={`Remove reply ${i + 1}`}>
                          <Trash2 aria-hidden />
                        </Button>
                      ) : null}
                    </div>
                    <Problem id={`tt-${field}-problem`}>{problem?.message}</Problem>
                  </div>
                );
              })}
              {draft.replies.length < TIKTOK_REPLIES_MAX ? (
                <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={addReply} data-tiktok-add-reply>
                  <Plus aria-hidden />
                  Add another reply
                </Button>
              ) : (
                <Help>That is the most: {TIKTOK_REPLIES_MAX} replies.</Help>
              )}
            </fieldset>

            <Field id="tt-name" label="Name" hint=" (only you see it)">
              <Input id="tt-name" value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder={`Comment ${splitWords(draft.keywords)[0] ?? "keyword"}`} autoComplete="off" />
            </Field>

            <div className="flex items-start gap-3">
              <Switch id="tt-active" checked={draft.active} onCheckedChange={(on) => set("active", on)} aria-describedby="tt-active-help" className="mt-0.5" />
              <div className="grid gap-1">
                <Label htmlFor="tt-active">On</Label>
                <Help id="tt-active-help">{draft.active ? "publik answers new comments on this video as soon as you save." : "Saved, but publik does not answer comments until you turn it on."}</Help>
              </div>
            </div>
          </div>

          <ReplyPreview draft={draft} status={status} video={items.find((m) => m.id === draft.media_id) ?? null} shownReply={shownReply} />
        </div>

        {/* Save stays in view at the bottom of the window while the form scrolls. */}
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-card px-4 py-3" data-tiktok-builder-footer>
          <div className="mr-auto min-w-0 flex-1">
            <Status assertive className="text-destructive">
              {saveError || (tried && count > 0 ? (count === 1 ? "Fix the field marked above, then save." : `Fix the ${count} fields marked above, then save.`) : "")}
            </Status>
          </div>
          <Button type="button" variant="outline" onClick={cancel} disabled={saving} data-tiktok-builder-cancel>
            Cancel
          </Button>
          <Button type="submit" disabled={saving} aria-busy={saving} data-tiktok-save>
            <BusyLabel busy={saving}>{editing ? "Save changes" : "Save automation"}</BusyLabel>
          </Button>
        </div>
      </form>

      <AlertDialog open={closing} onOpenChange={setClosing}>
        <AlertDialogContent data-tiktok-close-confirm>
          <AlertDialogHeader>
            <AlertDialogTitle>Close without saving?</AlertDialogTitle>
            <AlertDialogDescription>Your changes to this automation are not saved.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={onCancel} data-tiktok-close-discard>
              Close without saving
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function Help({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="text-xs text-muted-foreground">
      {children}
    </p>
  );
}

/** A problem next to its field: in the page all the time, empty until there is one. */
function Problem({ id, children }: { id: string; children?: ReactNode }) {
  if (!children) return null;
  return (
    <p id={id} className="text-xs font-medium text-destructive" data-tiktok-problem>
      {children}
    </p>
  );
}

function Field({ id, label, hint, help, children }: { id: string; label: string; hint?: string; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>
        {label}
        {hint ? <span className="font-normal text-muted-foreground">{hint}</span> : null}
      </Label>
      {children}
      {help ? <Help id={`${id}-help`}>{help}</Help> : null}
    </div>
  );
}

function VideoNote({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="grid justify-items-center gap-3 rounded-lg border border-dashed px-4 py-6 text-center">
      <p className="text-muted-foreground">{text}</p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        <RotateCw aria-hidden />
        Try again
      </Button>
    </div>
  );
}

/**
 * What everyone sees under the video: a sample comment with the first
 * keyword, and the reply under it (the reply field last in focus).
 */
function ReplyPreview({ draft, status, video, shownReply }: { draft: TikTokDraft; status: TikTokConnectedStatus; video: TikTokVideo | null; shownReply: number }) {
  const you = status.username ?? "you";
  const keyword = splitWords(draft.keywords)[0] ?? "LINK";
  const written = draft.replies.map((r) => r.trim()).filter(Boolean);
  const reply = draft.replies[shownReply]?.trim() || written[0] || "…";

  return (
    <aside aria-labelledby="tt-preview-title" className="grid content-start gap-2 self-start md:sticky md:top-16" data-tiktok-preview>
      <h3 id="tt-preview-title" className="text-xs font-medium text-muted-foreground">
        What everyone sees
      </h3>
      <div className="overflow-hidden rounded-[2rem] border-[6px] border-phone bg-background shadow-sm">
        <div className="flex items-center gap-2 border-b px-3 py-2.5">
          <TikTokImage src={status.avatar_url} className="size-7 rounded-full text-xs font-semibold" fallback={you.slice(0, 1).toUpperCase()} />
          <div className="min-w-0 leading-tight">
            <p className="truncate text-xs font-semibold" translate="no">
              @{you}
            </p>
            <p className="text-[11px] text-muted-foreground">{TIKTOK}</p>
          </div>
        </div>

        {/* minmax(0,1fr) and min-w-0 all the way down: a long caption or reply never widens the phone past its frame. */}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3 p-3 text-xs">
          <div className="flex min-w-0 items-center gap-2 rounded-xl bg-muted/60 p-2" data-tiktok-preview-video>
            <TikTokImage src={video?.thumbnail_url} className="h-12 w-9 rounded" />
            <p className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" data-tiktok-preview-caption>
              {video?.caption?.trim() || "On your video"}
            </p>
          </div>

          <p className="text-[11px] font-medium text-muted-foreground">Comments</p>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
            <div className="flex min-w-0 gap-2">
              <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-[11px] font-semibold text-muted-foreground">
                S
              </span>
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <p className="text-[11px] font-semibold text-muted-foreground">someone</p>
                <p data-tiktok-preview-comment>{keyword}</p>
              </div>
            </div>
            <div className="ml-9 flex min-w-0 gap-2" data-tiktok-preview-reply>
              <TikTokImage src={status.avatar_url} className="size-6 rounded-full text-[10px] font-semibold" fallback={you.slice(0, 1).toUpperCase()} />
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <p className="truncate text-[11px] font-semibold text-muted-foreground" translate="no">
                  @{you}
                </p>
                {/* overflow-wrap:anywhere (not break-word): it also lets the min-content width shrink, so 150 letters without a space wrap. */}
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]" data-tiktok-preview-text>
                  {reply}
                </p>
              </div>
            </div>
          </div>
          {written.length > 1 ? <p className="text-center text-[11px] text-muted-foreground">chatmany picks one of your {written.length} replies at random.</p> : null}
          {!draft.active ? <p className="text-center text-[11px] font-medium text-muted-foreground">Off: nothing is posted until you turn it on.</p> : null}
        </div>
      </div>
    </aside>
  );
}
