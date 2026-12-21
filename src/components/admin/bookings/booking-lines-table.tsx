// Frozen booking lines with their material allocations. Line prices are
// quotes frozen at booking time; this table only displays them.

import { formatDateTime, formatPHP } from "@/components/admin/shared/format";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export type BookingLineView = {
  _id: string;
  description: string;
  startsAt: number;
  endsAt: number;
  quantity: number;
  lineTotalCents: number;
  resourceDetails: { name: string } | null;
  materials: Array<{
    _id: string;
    name: string;
    unit: string;
    quantityMilli: number;
    lineCostCents: number;
  }>;
};

export function BookingLinesTable({
  lines,
}: {
  lines: Array<BookingLineView>;
}) {
  return (
    <Card className="rounded-2xl">
      <CardHeader>
        <CardTitle className="text-base font-medium">
          Lines &amp; materials
        </CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        {lines.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            No priced lines on this booking yet.
          </p>
        ) : (
          <div className="relative">
            <div className="overflow-x-auto">
              <table className="w-full min-w-160 text-sm">
                <thead>
                  <tr className="border-b border-border text-left">
                    <th className="px-4 py-3 font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      LINE
                    </th>
                    <th className="px-4 py-3 font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      WINDOW
                    </th>
                    <th className="px-4 py-3 text-right font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      QTY
                    </th>
                    <th className="px-4 py-3 text-right font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      TOTAL
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line) => (
                    <tr
                      key={line._id}
                      className="border-b border-border align-top last:border-b-0"
                    >
                      <td className="px-4 py-3">
                        <p className="font-medium">{line.description}</p>
                        {line.resourceDetails ? (
                          <p className="text-sm text-muted-foreground">
                            {line.resourceDetails.name}
                          </p>
                        ) : null}
                        {line.materials.length > 0 ? (
                          <ul className="mt-1.5 grid gap-0.5 text-sm text-muted-foreground">
                            {line.materials.map((material) => (
                              <li key={material._id}>
                                {material.name} ·{" "}
                                {material.quantityMilli / 1000} {material.unit}{" "}
                                · {formatPHP(material.lineCostCents)}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                        {formatDateTime(line.startsAt)} –{" "}
                        {formatDateTime(line.endsAt)}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {line.quantity}
                      </td>
                      <td className="px-4 py-3 text-right font-medium tabular-nums">
                        {formatPHP(line.lineTotalCents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-card to-transparent sm:hidden"
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
