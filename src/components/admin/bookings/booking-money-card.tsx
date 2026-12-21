// Booking money as an equation: Total − Confirmed = Due. Unverified
// money is shown separately and never counts toward Confirmed until
// staff confirms it.

import { formatPHP } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

export function BookingMoneyCard({
  totalCents,
  totalPaidCents,
  unverifiedCents,
}: {
  totalCents: number;
  totalPaidCents: number;
  unverifiedCents: number;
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
            <Badge
              variant="outline"
              className="border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
            >
              plus {formatPHP(unverifiedCents)} unverified
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="grid gap-4">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-4">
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
        <p className="text-sm text-muted-foreground tabular-nums">
          {formatPHP(totalCents)} − {formatPHP(totalPaidCents)} ={" "}
          {formatPHP(dueCents)} due
          {unverifiedCents > 0
            ? ` · ${formatPHP(unverifiedCents)} submitted but not yet confirmed`
            : ""}
        </p>
      </CardContent>
    </Card>
  );
}
