// Booking money as an equation: Total − Confirmed = Due. Unverified
// money is shown separately and never counts toward Confirmed until
// staff confirms it.

import { formatPHP } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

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
    <Card className="rounded-2xl">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base font-medium">Money</CardTitle>
          {unverifiedCents > 0 ? (
            <Badge variant="info">
              plus {formatPHP(unverifiedCents)} unverified
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="grid gap-4">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          {stats.map((stat) => (
            <div key={stat.label} className="grid gap-0.5">
              <dt className="font-mono text-[11px] tracking-wide text-muted-foreground">
                {stat.label.toUpperCase()}
              </dt>
              <dd className="text-lg font-medium tabular-nums">
                {formatPHP(stat.value)}
              </dd>
            </div>
          ))}
        </dl>
        <p className="font-mono text-xs text-muted-foreground">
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
