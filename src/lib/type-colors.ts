// Type color-coding for bookings and workshops: stock Badge variants plus
// Tailwind color classNames (`badgeClassName`); `hex`/`textHex` for calendar
// dots/squares rendered inline.

export type BookingTypeColor = {
  label: string;
  hex: string;
  textHex: string;
  badgeVariant: "outline";
  badgeClassName: string;
};

const SKY_BADGE =
  "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300";
const AMBER_BADGE =
  "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300";
const VIOLET_BADGE =
  "border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300";
const EMERALD_BADGE =
  "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300";
const INVERSE_BADGE = "border-transparent bg-primary text-primary-foreground";

/** Canonical color per booking/project type. */
export const BOOKING_TYPE_COLORS = {
  fabrication: {
    label: "Fabrication",
    hex: "#7AD8FF",
    textHex: "#302D43",
    badgeVariant: "outline",
    badgeClassName: SKY_BADGE,
  },
  workshop: {
    label: "Workshop",
    hex: "#EBAA57",
    textHex: "#302D43",
    badgeVariant: "outline",
    badgeClassName: AMBER_BADGE,
  },
  resource_booking: {
    label: "Resource booking",
    hex: "#B9A7FF",
    textHex: "#302D43",
    badgeVariant: "outline",
    badgeClassName: VIOLET_BADGE,
  },
} satisfies Record<string, BookingTypeColor>;

/** Map backend booking kinds / legacy type strings to a type color. */
export function bookingTypeColor(
  kindOrType: string | null | undefined,
): BookingTypeColor {
  switch ((kindOrType ?? "").toUpperCase()) {
    case "FABRICATION":
    case "SERVICE_JOB":
      return BOOKING_TYPE_COLORS.fabrication;
    case "WORKSHOP":
    case "EVENT":
      return BOOKING_TYPE_COLORS.workshop;
    case "RESOURCE_BOOKING":
    case "RESOURCE":
      return BOOKING_TYPE_COLORS.resource_booking;
    default:
      return BOOKING_TYPE_COLORS.workshop;
  }
}

type WorkshopAccent = {
  hex: string;
  textHex: string;
  badgeVariant: "default" | "outline";
  badgeClassName: string;
};

const DEFAULT_WORKSHOP_ACCENT: WorkshopAccent = {
  hex: "#EBAA57",
  textHex: "#302D43",
  badgeVariant: "outline",
  badgeClassName: AMBER_BADGE,
};

const WORKSHOP_ACCENTS: ReadonlyArray<WorkshopAccent> = [
  DEFAULT_WORKSHOP_ACCENT,
  {
    hex: "#B9A7FF",
    textHex: "#302D43",
    badgeVariant: "outline",
    badgeClassName: VIOLET_BADGE,
  },
  {
    hex: "#7AD8FF",
    textHex: "#302D43",
    badgeVariant: "outline",
    badgeClassName: SKY_BADGE,
  },
  {
    hex: "#1A7F52",
    textHex: "#FFFFFF",
    badgeVariant: "outline",
    badgeClassName: EMERALD_BADGE,
  },
  {
    hex: "#302D43",
    textHex: "#F4F6EC",
    badgeVariant: "default",
    badgeClassName: INVERSE_BADGE,
  },
  {
    hex: "#9D1A58",
    textHex: "#FFFFFF",
    badgeVariant: "default",
    badgeClassName: INVERSE_BADGE,
  },
];

/** Deterministic workshop/event-type accent by slug or id. */
export function workshopAccent(
  seed: string | null | undefined,
): WorkshopAccent {
  const value = seed ?? "";
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return (
    WORKSHOP_ACCENTS[hash % WORKSHOP_ACCENTS.length] ?? DEFAULT_WORKSHOP_ACCENT
  );
}
