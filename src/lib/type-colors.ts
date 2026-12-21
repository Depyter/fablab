// Type color-coding for bookings and workshops (Figma FabLab tokens).
// Fabrication, workshops, and resource bookings stay visually distinct at a
// glance; individual workshop/event types rotate through the content palette.
//
// Palette source: docs/shadcn.md token table (Figma page 06) — content/*
// colors are accents for data-bearing elements (badges/avatars/tiles), while
// chrome stays neutral navy/off-white and brand magenta stays reserved for
// primary actions.

export type BookingTypeColor = {
  label: string;
  hex: string;
  textHex: string;
  badgeVariant: "info" | "warning" | "lilac";
};

/** Canonical color per booking/project type. */
export const BOOKING_TYPE_COLORS: Record<string, BookingTypeColor> = {
  fabrication: {
    label: "Fabrication",
    hex: "#7AD8FF",
    textHex: "#302D43",
    badgeVariant: "info",
  },
  workshop: {
    label: "Workshop",
    hex: "#EBAA57",
    textHex: "#302D43",
    badgeVariant: "warning",
  },
  resource_booking: {
    label: "Resource booking",
    hex: "#B9A7FF",
    textHex: "#302D43",
    badgeVariant: "lilac",
  },
};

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

/**
 * Rotating accent palette for individual workshop/event types so recurring
 * workshops are distinguishable from one another at a glance. Deterministic
 * by slug/id so the same event type always gets the same color.
 */
export const WORKSHOP_ACCENTS: Array<{
  hex: string;
  textHex: string;
  badgeVariant:
    | "default"
    | "info"
    | "warning"
    | "lilac"
    | "success"
    | "inverse";
}> = [
  { hex: "#EBAA57", textHex: "#302D43", badgeVariant: "warning" },
  { hex: "#B9A7FF", textHex: "#302D43", badgeVariant: "lilac" },
  { hex: "#7AD8FF", textHex: "#302D43", badgeVariant: "info" },
  { hex: "#1A7F52", textHex: "#FFFFFF", badgeVariant: "success" },
  { hex: "#302D43", textHex: "#F4F6EC", badgeVariant: "inverse" },
  { hex: "#9D1A58", textHex: "#FFFFFF", badgeVariant: "default" },
];

/** Deterministic workshop/event-type accent by slug or id. */
export function workshopAccent(seed: string | null | undefined) {
  const value = seed ?? "";
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return WORKSHOP_ACCENTS[hash % WORKSHOP_ACCENTS.length];
}
