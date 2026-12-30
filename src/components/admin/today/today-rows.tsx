// Row components for the Today queue: one row per waiting item, each
// offering its single next legal action.

import type { Id } from "@convex/_generated/dataModel";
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
const ROW_ACTION_CLASS =
  "hidden h-9 shrink-0 items-center justify-center gap-1.5 rounded-full border border-input bg-card px-3.5 text-[13px] font-medium whitespace-nowrap sm:inline-flex";

function RowTitle({
  children,
  underlineOnRowHover = false,
}: {
  children: ReactNode;
  underlineOnRowHover?: boolean;
}) {
  return (
    <span
      className={cn(
        "text-[15px] leading-snug font-medium tracking-[-0.005em] text-foreground [overflow-wrap:anywhere]",
        underlineOnRowHover &&
          "group-hover/row:underline group-hover/row:underline-offset-3",
      )}
    >
      {children}
    </span>
  );
}

function RowTitleLine({ children }: { children: ReactNode }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {children}
    </span>
  );
}

function RowMeta({
  items,
}: {
  items: Array<{ key: string; content: ReactNode }>;
}) {
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] leading-snug text-muted-foreground">
      {items.map((item, index) => (
        <span key={item.key} className="contents">
          {index > 0 ? (
            <span aria-hidden="true" className="text-muted-foreground">
              ·
            </span>
          ) : null}
          <span>{item.content}</span>
        </span>
      ))}
    </span>
  );
}

function RowAction({ label }: { label: string }) {
  return (
    <span className={ROW_ACTION_CLASS}>
      {label}
      <ArrowRight
        aria-hidden="true"
        className="size-4 text-muted-foreground transition-transform group-hover/row:translate-x-0.5 group-hover/row:text-primary"
      />
    </span>
  );
}

function RowChevron() {
  return (
    <ChevronRight
      aria-hidden="true"
      className="size-4.5 shrink-0 text-muted-foreground sm:hidden"
    />
  );
}

interface DecisionRowData {
  bookingId: Id<"bookings">;
  title: string;
  kind: string;
  participantName: string;
  waitingSince: number;
}

export function DecisionRow({
  row,
  now,
  onOpen,
}: {
  row: DecisionRowData;
  now: number;
  onOpen: (bookingId: Id<"bookings">) => void;
}) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={() => onOpen(row.bookingId)}
      className={LINK_ROW_CLASS}
    >
      <span className="min-w-0 flex-1">
        <RowTitleLine>
          <RowTitle underlineOnRowHover>{row.title}</RowTitle>
          <BookingTypeBadge kind={row.kind} />
        </RowTitleLine>
        <RowMeta
          items={[
            { key: "participant", content: row.participantName },
            {
              key: "wait",
              content: (
                <span className="tabular-nums">
                  {waitingLabel(row.waitingSince, now)}
                </span>
              ),
            },
          ]}
        />
      </span>
      <RowAction label="Review" />
      <RowChevron />
    </button>
  );
}

interface MoneyToVerifyRowData {
  paymentId: Id<"payments">;
  bookingId: Id<"bookings">;
  title: string;
  participantName: string;
  amountCents: number;
  bookingStatus: string;
  createdAt: number;
}

export function MoneyToVerifyRow({
  row,
  now,
  busy,
  onConfirm,
  onOpen,
}: {
  row: MoneyToVerifyRowData;
  now: number;
  busy: boolean;
  onConfirm: (paymentId: Id<"payments">) => void;
  onOpen: (bookingId: Id<"bookings">) => void;
}) {
  return (
    <div className={STATIC_ROW_CLASS}>
      <div className="min-w-0 flex-1">
        <RowTitleLine>
          <RowTitle>{row.title}</RowTitle>
        </RowTitleLine>
        <RowMeta
          items={[
            { key: "participant", content: row.participantName },
            { key: "time", content: relativeLabel(row.createdAt, now) },
          ]}
        />
        {row.bookingStatus === "claimed" ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Claimed — confirm via booking detail after unclaim
          </p>
        ) : null}
      </div>
      <div className="w-full shrink-0 sm:w-auto">
        {row.bookingStatus === "claimed" ? (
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
    </div>
  );
}

interface PendingApprovalRowData {
  registrationId: Id<"registrations">;
  eventTypeName: string;
  participantName: string;
  createdAt: number;
}

export function PendingApprovalRow({
  row,
  now,
  busy,
  blockedReason,
  onApprove,
}: {
  row: PendingApprovalRowData;
  now: number;
  busy: boolean;
  blockedReason: string | null;
  onApprove: (registrationId: Id<"registrations">) => void;
}) {
  return (
    <div className={STATIC_ROW_CLASS}>
      <div className="min-w-0 flex-1">
        <RowTitleLine>
          <RowTitle>{row.eventTypeName}</RowTitle>
        </RowTitleLine>
        <RowMeta
          items={[
            { key: "participant", content: row.participantName },
            {
              key: "requested",
              content: `requested ${relativeLabel(row.createdAt, now)}`,
            },
          ]}
        />
      </div>
      {blockedReason ? (
        <p className="w-full text-[13px] text-muted-foreground sm:ml-auto sm:w-auto sm:max-w-60 sm:text-right">
          {blockedReason}
        </p>
      ) : (
        <div className="w-full shrink-0 sm:w-auto">
          <Button disabled={busy} onClick={() => onApprove(row.registrationId)}>
            {busy ? (
              <LoaderCircle aria-hidden="true" className="animate-spin" />
            ) : null}
            Approve
          </Button>
        </div>
      )}
    </div>
  );
}

interface ExpiringHoldRowData {
  intentId: Id<"paymentIntents">;
  bookingId: Id<"bookings">;
  bookingTitle: string;
  amountCents: number;
  provider: string;
  expiresAt: number;
}

export function ExpiringHoldRow({
  row,
  now,
  onOpen,
}: {
  row: ExpiringHoldRowData;
  now: number;
  onOpen: (bookingId: Id<"bookings">) => void;
}) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={() => onOpen(row.bookingId)}
      className={LINK_ROW_CLASS}
    >
      <span className="min-w-0 flex-1">
        <RowTitleLine>
          <RowTitle underlineOnRowHover>{row.bookingTitle}</RowTitle>
        </RowTitleLine>
        <RowMeta
          items={[
            {
              key: "amount",
              content: (
                <span className="font-semibold text-foreground tabular-nums">
                  {formatPHP(row.amountCents)} hold
                </span>
              ),
            },
            { key: "provider", content: row.provider },
            {
              key: "expires",
              content: (
                <span className="font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                  {expiresLabel(row.expiresAt, now)}
                </span>
              ),
            },
          ]}
        />
      </span>
      <RowAction label="View booking" />
      <RowChevron />
    </button>
  );
}
