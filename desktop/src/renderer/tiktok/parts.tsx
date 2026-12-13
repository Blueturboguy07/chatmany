import { useState } from "react";
import { cn } from "../lib/utils";

/**
 * A TikTok picture (avatar or video cover). TikTok signs these links for a
 * short time, so they are loaded fresh with every list and never stored; one
 * that no longer loads shows the plain box instead of a broken picture.
 */
export function TikTokImage({ src, className, fallback }: { src: string | null | undefined; className?: string; fallback?: React.ReactNode }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (!src || broken === src) {
    return (
      <span aria-hidden className={cn("grid shrink-0 place-items-center overflow-hidden bg-muted text-muted-foreground", className)}>
        {fallback ?? null}
      </span>
    );
  }
  return <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(src)} className={cn("shrink-0 object-cover", className)} />;
}

const COUNT = new Intl.NumberFormat("en-US");

/** "1 comment · 3 replies". */
export function countsLine(comments: number, replies: number): string {
  return `${COUNT.format(comments)} ${comments === 1 ? "comment" : "comments"} · ${COUNT.format(replies)} ${replies === 1 ? "reply" : "replies"}`;
}

/** A video's name for a screen reader and a label: its caption, or its place in the list. */
export function videoLabel(caption: string | null | undefined, index: number): string {
  const text = (caption ?? "").replace(/\s+/g, " ").trim();
  return text ? `Video: ${text.slice(0, 80)}` : `Video ${index + 1}`;
}
