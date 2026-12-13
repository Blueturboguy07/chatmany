import { useRef, type KeyboardEvent } from "react";
import { PLATFORMS, PLATFORM_NAME, type Platform } from "../../shared/tiktok";
import { cn } from "../lib/utils";

/** The last choice, kept on this computer. First run: Instagram. */
export const PLATFORM_KEY = "chatmany.platform";

export function readPlatform(): Platform {
  try {
    return window.localStorage.getItem(PLATFORM_KEY) === "tiktok" ? "tiktok" : "instagram";
  } catch {
    return "instagram";
  }
}

export function writePlatform(platform: Platform): void {
  try {
    window.localStorage.setItem(PLATFORM_KEY, platform);
  } catch {
    // no storage: the next start shows Instagram
  }
}

/**
 * "Instagram | TikTok": which platform the page below shows. A radio group
 * in the look of the tab list: Tab reaches the chosen one, the arrow keys
 * (and Home, End) move the choice. The names are plain text.
 */
export function PlatformSwitch({ value, onChange }: { value: Platform; onChange: (platform: Platform) => void }) {
  const buttons = useRef<Partial<Record<Platform, HTMLButtonElement | null>>>({});

  function onKey(event: KeyboardEvent<HTMLButtonElement>) {
    const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const index = PLATFORMS.indexOf(value);
    const next =
      event.key === "Home"
        ? PLATFORMS[0]
        : event.key === "End"
          ? PLATFORMS[PLATFORMS.length - 1]
          : PLATFORMS[(index + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? PLATFORMS.length - 1 : 1)) % PLATFORMS.length];
    if (!next) return;
    onChange(next);
    buttons.current[next]?.focus();
  }

  return (
    <div role="radiogroup" aria-label="Platform" className="inline-flex h-9 w-fit items-center rounded-lg bg-muted p-[3px] text-muted-foreground" data-platform-switch>
      {PLATFORMS.map((platform) => {
        const checked = platform === value;
        return (
          <button
            key={platform}
            ref={(node) => {
              buttons.current[platform] = node;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(platform)}
            onKeyDown={onKey}
            data-platform={platform}
            data-state={checked ? "active" : "inactive"}
            className={cn(
              "inline-flex h-[calc(100%-1px)] min-w-24 flex-1 items-center justify-center rounded-md border border-transparent px-3 py-1 text-sm font-medium whitespace-nowrap text-foreground transition-[color,box-shadow] outline-none",
              "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:text-muted-foreground",
              checked && "bg-background shadow-sm dark:border-input dark:bg-input/30 dark:text-foreground",
            )}
          >
            {PLATFORM_NAME[platform]}
          </button>
        );
      })}
    </div>
  );
}
