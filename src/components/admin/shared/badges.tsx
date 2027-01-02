import { Badge } from "@/components/ui/badge";
import { bookingTypeColor } from "@/lib/type-colors";
import { cn } from "@/lib/utils";

export function BookingTypeBadge({
  kind,
  className,
}: {
  kind: string;
  className?: string;
}) {
  const color = bookingTypeColor(kind);
  return (
    <Badge
      variant={color.badgeVariant}
      className={cn(color.badgeClassName, className)}
    >
      {color.label}
    </Badge>
  );
}

const BOOKING_STATUS_META = {
  pending: { label: "Pending", variant: "default" },
  approved: { label: "Approved", variant: "outline" },
  completed: { label: "Completed", variant: "secondary" },
  paid: { label: "Paid", variant: "outline" },
  claimed: { label: "Claimed", variant: "default" },
  rejected: { label: "Rejected", variant: "destructive" },
  cancelled: { label: "Cancelled", variant: "secondary" },
} as const;

type BookingStatus = keyof typeof BOOKING_STATUS_META;

export function BookingStatusPill({ status }: { status: string }) {
  const meta = Object.hasOwn(BOOKING_STATUS_META, status)
    ? BOOKING_STATUS_META[status as BookingStatus]
    : { label: status, variant: "secondary" as const };
  return <Badge variant={meta.variant}>{meta.label}</Badge>;
}

export function PaymentStatusPill({ status }: { status: string }) {
  if (status === "recorded") return <Badge>Confirmed</Badge>;
  if (status === "unverified")
    return <Badge variant="outline">To verify</Badge>;
  return <Badge variant="secondary">Void</Badge>;
}
