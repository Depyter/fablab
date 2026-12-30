import { cn } from "@/lib/utils";

/** Canonical pill-shaped filter toggle with an optional result count. */
export function FilterChip({
  label,
  active,
  onClick,
  count,
  ariaControls,
  disabled = false,
  className,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  count?: number;
  ariaControls?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-controls={ariaControls}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-11 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-[13px] leading-none font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 sm:h-8",
        active
          ? "border-foreground bg-foreground text-background hover:border-foreground hover:bg-foreground"
          : "border-input bg-card text-foreground hover:border-foreground/40 hover:bg-muted",
        !active && count === 0 && "text-muted-foreground",
        className,
      )}
    >
      {label}
      {count !== undefined ? (
        <span
          className={cn(
            "font-mono text-xs font-medium tabular-nums",
            active ? "text-background/70" : "text-muted-foreground",
          )}
        >
          {count}
        </span>
      ) : null}
    </button>
  );
}
