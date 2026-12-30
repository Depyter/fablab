// Shared status/type pills for admin pages. Uses stock Badge variants only.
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
  }
> = {
  pending: { label: "Pending", variant: "default" },
  approved: { label: "Approved", variant: "outline" },
  completed: { label: "Completed", variant: "secondary" },
  paid: { label: "Paid", variant: "outline" },
  claimed: { label: "Claimed", variant: "default" },
  rejected: { label: "Rejected", variant: "destructive" },
  cancelled: { label: "Cancelled", variant: "secondary" },
};

function isBookingStatus(status: string): status is BookingStatus {
  return Object.hasOwn(BOOKING_STATUS_META, status);
}

export function BookingStatusPill({ status }: { status: string }) {
  const meta = isBookingStatus(status)
    ? BOOKING_STATUS_META[status]
    : {
        label: status,
        variant: "secondary" as const,
      };
  return <Badge variant={meta.variant}>{meta.label}</Badge>;
}

export function PaymentStatusPill({ status }: { status: string }) {
  if (status === "recorded") {
    return <Badge>Confirmed</Badge>;
  }
  if (status === "unverified") {
    return <Badge variant="outline">To verify</Badge>;
  }
  return <Badge variant="secondary">Void</Badge>;
}
