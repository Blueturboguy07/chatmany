import { ExternalLink as ExternalIcon, Pencil, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { TikTokCampaignRow, TikTokVideo } from "../../shared/tiktok";
import type { DashboardView } from "../../shared/types";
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
import { Label } from "../components/ui/label";
import { Skeleton } from "../components/ui/skeleton";
import { Switch } from "../components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip";
import { BusyLabel, ExternalLink, bridge } from "../ui";
import { TikTokImage, countsLine } from "./parts";

const DAYS = 30;

/** The row's numbers: what it shows while they load, or after they failed. */
export type RowCounts = { state: "loading" } | { state: "ready"; comments: number; replies: number } | { state: "error" };

/**
 * One TikTok automation in the list: its video, name and keywords, "N
 * comments · N replies" (last 30 days), the On switch, Edit, Open the video
 * and Delete, with the same dialog as an Instagram automation. The switch
 * moves at once and moves back if the save fails.
 */
export function TikTokRow({
  row,
  video,
  onEdit,
  onChanged,
  initialCounts,
}: {
  row: TikTokCampaignRow;
  video: TikTokVideo | null;
  onEdit: () => void;
  onChanged: () => void;
  /** Numbers already known (a test); otherwise the row asks publik. */
  initialCounts?: RowCounts;
}) {
  const [active, setActive] = useState(row.active);
  const [switching, setSwitching] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [counts, setCounts] = useState<RowCounts>(initialCounts ?? { state: "loading" });
  const name = row.name || row.campaign_id;
  const safeId = row.campaign_id.replace(/[^A-Za-z0-9_-]/g, "");
  const switchId = `tt-on-${safeId}`;

  useEffect(() => setActive(row.active), [row.active]);

  const loadCounts = useCallback(async () => {
    const res = await bridge().workspace.api<DashboardView>(`dashboard?campaign_id=${encodeURIComponent(row.campaign_id)}&days=${DAYS}&platform=tiktok`, { platform: "tiktok" });
    setCounts(res.ok && res.data?.cards ? { state: "ready", comments: res.data.cards.comments ?? 0, replies: res.data.cards.sends ?? 0 } : { state: "error" });
  }, [row.campaign_id]);

  useEffect(() => {
    if (initialCounts) return;
    void loadCounts();
  }, [initialCounts, loadCounts, row.updated_at]);

  async function toggle(next: boolean) {
    setActive(next);
    setSwitching(true);
    const res = await bridge().workspace.api("campaigns/status", { method: "POST", body: { campaign_id: row.campaign_id, active: next }, platform: "tiktok" });
    setSwitching(false);
    if (!res.ok) {
      setActive(!next);
      toast.error(res.message);
    }
  }

  async function remove() {
    setDeleting(true);
    setDeleteError("");
    const res = await bridge().workspace.api("campaigns/delete", { method: "POST", body: { campaign_id: row.campaign_id }, platform: "tiktok" });
    setDeleting(false);
    if (!res.ok) {
      setDeleteError(res.message);
      return;
    }
    setConfirmOpen(false);
    toast.success(`Deleted “${name}”.`);
    onChanged();
  }

  return (
    <li data-tiktok-automation={row.campaign_id} className="grid gap-3 p-4">
      <div className="flex items-start gap-3">
        <TikTokImage src={video?.thumbnail_url} className="h-16 w-12 rounded-md border" />
        <div className="grid min-w-0 flex-1 gap-1.5">
          <p className="truncate font-medium">{name}</p>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>Comment</span>
            {row.keywords.map((k) => (
              <Badge key={k} variant="secondary" translate="no">
                {k}
              </Badge>
            ))}
            <span>→ public reply</span>
          </div>
          <div className="text-xs text-muted-foreground tabular-nums" title={`Last ${DAYS} days`} data-tiktok-counts>
            {counts.state === "ready" ? (
              <>
                {countsLine(counts.comments, counts.replies)}
                <span className="sr-only"> in the last {DAYS} days</span>
              </>
            ) : counts.state === "error" ? (
              "The numbers didn’t load."
            ) : (
              <Skeleton className="h-3 w-32" />
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          <Switch id={switchId} checked={active} disabled={switching} onCheckedChange={(next) => void toggle(next)} aria-label={`${name} is on`} />
          <Label htmlFor={switchId} className="w-6 font-normal text-muted-foreground">
            {active ? "On" : "Off"}
          </Label>
        </div>
      </div>

      <div className="-ml-2 flex flex-wrap items-center gap-1 sm:ml-13">
        <Button variant="ghost" size="sm" onClick={onEdit} data-tiktok-edit>
          <Pencil aria-hidden />
          Edit
        </Button>
        {video?.permalink ? (
          <Button variant="ghost" size="sm" asChild>
            <ExternalLink href={video.permalink} className="text-foreground hover:no-underline">
              <ExternalIcon aria-hidden />
              Open the video
            </ExternalLink>
          </Button>
        ) : null}
        <AlertDialog
          open={confirmOpen}
          onOpenChange={(open) => {
            if (deleting) return;
            setConfirmOpen(open);
            if (open) setDeleteError("");
          }}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="icon" className="ml-auto size-8 text-muted-foreground hover:text-destructive" aria-label={`Delete ${name}`} data-tiktok-delete>
                  <Trash2 aria-hidden />
                </Button>
              </AlertDialogTrigger>
            </TooltipTrigger>
            <TooltipContent>Delete</TooltipContent>
          </Tooltip>
          <AlertDialogContent data-tiktok-delete-confirm>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete “{name}”?</AlertDialogTitle>
              <AlertDialogDescription>Its numbers go with it. This cannot be undone.</AlertDialogDescription>
            </AlertDialogHeader>
            {deleteError ? (
              <p role="alert" className="text-destructive">
                {deleteError}
              </p>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>Keep it</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={deleting}
                aria-busy={deleting}
                onClick={(event) => {
                  event.preventDefault();
                  void remove();
                }}
              >
                <BusyLabel busy={deleting}>Delete</BusyLabel>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </li>
  );
}
