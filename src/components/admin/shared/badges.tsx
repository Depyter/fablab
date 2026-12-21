// Shared status/type pills for admin pages. Type colors come from
// src/lib/type-colors (Fabrication sky, Workshop amber, Resource lilac);
// status pills use the stock Badge variants plus Tailwind color classes:
// decisions waiting = default (primary), money to verify = sky (info),
// expiring = amber (warning), confirmed/paid = emerald (success),
// needs retry = default (inverse).
import { Badge } from "@/components/ui/badge";
import { bookingTypeColor } from "@/lib/type-colors";

const SUCCESS_BADGE_CLASSNAME =
  "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300";
const INFO_BADGE_CLASSNAME =
  "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300";

export function BookingTypeBadge({ kind }: { kind: string }) {
  const color = bookingTypeColor(kind);
  return (
    <Badge variant={color.badgeVariant} className={color.badgeClassName}>
      {color.label}
    </Badge>
  );
}

type BookingStatus =
  | "pending"
  | "approved"
  | "completed"
  | "paid"
  | "claimed"
  | "rejected"
  | "cancelled";

const BOOKING_STATUS_META: Record<
  BookingStatus,
  {
    label: string;
    variant: "default" | "outline" | "secondary" | "destructive";
    badgeClassName?: string;
  }
> = {
  pending: { label: "Pending", variant: "default" },
  approved: {
    label: "Approved",
    variant: "outline",
    badgeClassName: SUCCESS_BADGE_CLASSNAME,
  },
  completed: { label: "Completed", variant: "secondary" },
  paid: {
    label: "Paid",
    variant: "outline",
    badgeClassName: SUCCESS_BADGE_CLASSNAME,
  },
  claimed: { label: "Claimed", variant: "default" },
  rejected: { label: "Rejected", variant: "destructive" },
  cancelled: { label: "Cancelled", variant: "secondary" },
};

export function BookingStatusPill({ status }: { status: string }) {
  const meta: {
    label: string;
    variant: "default" | "outline" | "secondary" | "destructive";
    badgeClassName?: string;
  } = BOOKING_STATUS_META[status as BookingStatus] ?? {
    label: status,
    variant: "secondary" as const,
  };
  return (
    <Badge variant={meta.variant} className={meta.badgeClassName}>
      {meta.label}
    </Badge>
  );
}

export function PaymentStatusPill({ status }: { status: string }) {
  if (status === "recorded") {
    return (
      <Badge variant="outline" className={SUCCESS_BADGE_CLASSNAME}>
        Confirmed
      </Badge>
    );
  }
  if (status === "unverified") {
    return (
      <Badge variant="outline" className={INFO_BADGE_CLASSNAME}>
        To verify
      </Badge>
    );
  }
  return <Badge variant="secondary">Void</Badge>;
}
