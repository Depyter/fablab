// Shared status/type pills for admin pages. Type colors come from
// src/lib/type-colors (Fabrication sky, Workshop amber, Resource lilac);
// status pills follow the Figma mapping: decisions waiting = brand
// magenta (default), money to verify = sky (info), expiring = amber
// (warning), confirmed/paid = success, needs retry = inverse.
import { Badge } from "@/components/ui/badge";
import { bookingTypeColor } from "@/lib/type-colors";

export function BookingTypeBadge({ kind }: { kind: string }) {
  const color = bookingTypeColor(kind);
  return <Badge variant={color.badgeVariant}>{color.label}</Badge>;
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
    variant: "default" | "success" | "secondary" | "inverse" | "destructive";
  }
> = {
  pending: { label: "Pending", variant: "default" },
  approved: { label: "Approved", variant: "success" },
  completed: { label: "Completed", variant: "secondary" },
  paid: { label: "Paid", variant: "success" },
  claimed: { label: "Claimed", variant: "inverse" },
  rejected: { label: "Rejected", variant: "destructive" },
  cancelled: { label: "Cancelled", variant: "secondary" },
};

export function BookingStatusPill({ status }: { status: string }) {
  const meta = BOOKING_STATUS_META[status as BookingStatus] ?? {
    label: status,
    variant: "secondary" as const,
  };
  return <Badge variant={meta.variant}>{meta.label}</Badge>;
}

export function PaymentStatusPill({ status }: { status: string }) {
  if (status === "recorded") {
    return <Badge variant="success">Confirmed</Badge>;
  }
  if (status === "unverified") {
    return <Badge variant="info">To verify</Badge>;
  }
  return <Badge variant="secondary">Void</Badge>;
}
