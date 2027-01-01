// Row components for the Today queue: one row per waiting item.
import type { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { ArrowRight, ChevronRight, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { BookingTypeBadge } from "@/components/admin/shared/badges";
import {
  expiresLabel,
  formatPHP,
  relativeLabel,
  waitingLabel,
} from "@/components/admin/shared/format";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const LINK_ROW_CLASS =
  "group/row flex min-h-16 w-full cursor-pointer items-center gap-2.5 px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none sm:gap-4 sm:px-5";
const STATIC_ROW_CLASS =
  "flex min-h-16 flex-wrap items-start gap-x-2.5 gap-y-2.5 px-4 py-3 sm:flex-nowrap sm:items-center sm:gap-4 sm:px-5";
type MetaItem = [key: string, content: ReactNode];
type RowProps = {
  title: string;
  badge?: ReactNode;
  meta: Array<MetaItem>;
  note?: ReactNode;
  action?: ReactNode;
  link?: { actionLabel: string; onClick: () => void };
};
type InboxData = FunctionReturnType<typeof api.admin.inbox.getStaffInbox>;
type DecisionRowData = InboxData["decisions"][number];
type MoneyToVerifyRowData = InboxData["moneyToVerify"][number];
type PendingApprovalRowData = InboxData["pendingApprovals"][number];
type ExpiringHoldRowData = InboxData["expiringIntents"][number];
type DecisionRowProps = {
  row: DecisionRowData;
  now: number;
  onOpen: (bookingId: Id<"bookings">) => void;
};
type MoneyToVerifyRowProps = {
  row: MoneyToVerifyRowData;
  now: number;
  busy: boolean;
  onConfirm: (paymentId: Id<"payments">) => void;
  onOpen: (bookingId: Id<"bookings">) => void;
};
type PendingApprovalRowProps = {
  row: PendingApprovalRowData;
  now: number;
  busy: boolean;
  blockedReason: string | null;
  onApprove: (registrationId: Id<"registrations">) => void;
};
type ExpiringHoldRowProps = {
  row: ExpiringHoldRowData;
  now: number;
  onOpen: (bookingId: Id<"bookings">) => void;
};
function QueueRow({ title, badge, meta, note, action, link }: RowProps) {
  const content = (
    <>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className={cn(
            "text-[15px] leading-snug font-medium tracking-[-0.005em] text-foreground [overflow-wrap:anywhere]",
            link &&
              "group-hover/row:underline group-hover/row:underline-offset-3",
          )}
        >
          {title}
        </span>
        {badge}
      </span>
      <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] leading-snug text-muted-foreground">
        {meta.map(([key, content], index) => (
          <span key={key} className="contents">
            {index > 0 ? (
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
            ) : null}
            <span>{content}</span>
          </span>
        ))}
      </span>
      {note}
    </>
  );
  const body = (
    <>
      {link ? (
        <span className="min-w-0 flex-1">{content}</span>
      ) : (
        <div className="min-w-0 flex-1">{content}</div>
      )}
      {link ? (
        <>
          <span className="hidden h-9 shrink-0 items-center justify-center gap-1.5 rounded-full border border-input bg-card px-3.5 text-[13px] font-medium whitespace-nowrap sm:inline-flex">
            {link.actionLabel}
            <ArrowRight
              aria-hidden="true"
              className="size-4 text-muted-foreground transition-transform group-hover/row:translate-x-0.5 group-hover/row:text-primary"
            />
          </span>
          <ChevronRight
            aria-hidden="true"
            className="size-4.5 shrink-0 text-muted-foreground sm:hidden"
          />
        </>
      ) : (
        action
      )}
    </>
  );
  if (link) {
    return (
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={link.onClick}
        className={LINK_ROW_CLASS}
      >
        {body}
      </button>
    );
  }
  return <div className={STATIC_ROW_CLASS}>{body}</div>;
}
export function DecisionRow({ row, now, onOpen }: DecisionRowProps) {
  return (
    <QueueRow
      title={row.title}
      badge={<BookingTypeBadge kind={row.kind} />}
      meta={[
        ["participant", row.participantName],
        [
          "wait",
          <span key="wait" className="tabular-nums">
            {waitingLabel(row.waitingSince, now)}
          </span>,
        ],
      ]}
      link={{ actionLabel: "Review", onClick: () => onOpen(row.bookingId) }}
    />
  );
}
export function MoneyToVerifyRow({
  row,
  now,
  busy,
  onConfirm,
  onOpen,
}: MoneyToVerifyRowProps) {
  const claimed = row.bookingStatus === "claimed";
  return (
    <QueueRow
      title={row.title}
      meta={[
        ["participant", row.participantName],
        ["time", relativeLabel(row.createdAt, now)],
      ]}
      note={
        claimed ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Claimed — confirm via booking detail after unclaim
          </p>
        ) : undefined
      }
      action={
        <div className="w-full shrink-0 sm:w-auto">
          {claimed ? (
            <Button variant="outline" onClick={() => onOpen(row.bookingId)}>
              Review
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => onConfirm(row.paymentId)}>
              {busy ? (
                <LoaderCircle aria-hidden="true" className="animate-spin" />
              ) : null}
              Confirm {formatPHP(row.amountCents)}
            </Button>
          )}
        </div>
      }
    />
  );
}
export function PendingApprovalRow({
  row,
  now,
  busy,
  blockedReason,
  onApprove,
}: PendingApprovalRowProps) {
  return (
    <QueueRow
      title={row.eventTypeName}
      meta={[
        ["participant", row.participantName],
        ["requested", `requested ${relativeLabel(row.createdAt, now)}`],
      ]}
      action={
        blockedReason ? (
          <p className="w-full text-[13px] text-muted-foreground sm:ml-auto sm:w-auto sm:max-w-60 sm:text-right">
            {blockedReason}
          </p>
        ) : (
          <div className="w-full shrink-0 sm:w-auto">
            <Button
              disabled={busy}
              onClick={() => onApprove(row.registrationId)}
            >
              {busy ? (
                <LoaderCircle aria-hidden="true" className="animate-spin" />
              ) : null}
              Approve
            </Button>
          </div>
        )
      }
    />
  );
}
export function ExpiringHoldRow({ row, now, onOpen }: ExpiringHoldRowProps) {
  return (
    <QueueRow
      title={row.bookingTitle}
      meta={[
        [
          "amount",
          <span
            key="amount"
            className="font-semibold text-foreground tabular-nums"
          >
            {formatPHP(row.amountCents)} hold
          </span>,
        ],
        ["provider", row.provider],
        [
          "expires",
          <span
            key="expires"
            className="font-semibold text-amber-700 dark:text-amber-300 tabular-nums"
          >
            {expiresLabel(row.expiresAt, now)}
          </span>,
        ],
      ]}
      link={{
        actionLabel: "View booking",
        onClick: () => onOpen(row.bookingId),
      }}
    />
  );
}
