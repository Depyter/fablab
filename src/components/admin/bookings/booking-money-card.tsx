// Booking money summary: Total / Confirmed / Unverified / Due.
// Unverified money is shown separately and never counts toward
// Confirmed until staff confirms it. Optional children (the booking
// actions) render below the stats in the same card.

import type * as React from "react";
import { formatPHP } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

export function BookingMoneyCard({
  totalCents,
  totalPaidCents,
  unverifiedCents,
  children,
}: {
  totalCents: number;
  totalPaidCents: number;
  unverifiedCents: number;
  children?: React.ReactNode;
}) {
  const dueCents = totalCents - totalPaidCents;
  const stats = [
    { label: "Total", value: totalCents },
    { label: "Confirmed", value: totalPaidCents },
    { label: "Unverified", value: unverifiedCents },
    { label: "Due", value: dueCents },
  ];

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold tracking-tight">Money</h2>
          {unverifiedCents > 0 ? (
            <Badge variant="outline">
              plus {formatPHP(unverifiedCents)} unverified
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-4">
          {stats.map((stat) => (
            <div key={stat.label} className="grid gap-0.5">
              <dt className="text-xs font-medium text-muted-foreground">
                {stat.label}
              </dt>
              <dd className="text-lg font-semibold tabular-nums">
                {formatPHP(stat.value)}
              </dd>
            </div>
          ))}
        </dl>
        {children ? (
          <div className="mt-6 border-t border-border pt-5">{children}</div>
        ) : null}
      </CardContent>
    </Card>
  );
}
