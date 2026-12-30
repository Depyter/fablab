// Frozen booking lines with their material allocations.
import type { api } from "@convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import type { ReactNode } from "react";
import { formatDateTime, formatPHP } from "@/components/admin/shared/format";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

export type BookingLineView = FunctionReturnType<
  typeof api.bookings.queries.getBookingDetails
>["lines"][number];
const COLUMNS = [
  { label: "Line", align: "" },
  { label: "Window", align: "" },
  { label: "Qty", align: "text-right" },
  { label: "Total", align: "text-right" },
] as const;
function lineWindow(line: BookingLineView): string {
  return `${formatDateTime(line.startsAt)} – ${formatDateTime(line.endsAt)}`;
}
function LineDetails({
  line,
  materialClass,
  children,
}: {
  line: BookingLineView;
  materialClass: string;
  children?: ReactNode;
}) {
  return (
    <>
      {line.resourceDetails ? (
        <p className="text-sm text-muted-foreground">
          {line.resourceDetails.name}
        </p>
      ) : null}
      {children}
      {line.materials.length > 0 ? (
        <ul className={materialClass}>
          {line.materials.map((material) => (
            <li key={material._id}>
              {material.name} · {material.quantityMilli / 1000} {material.unit}{" "}
              · {formatPHP(material.lineCostCents)}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
export function BookingLinesTable({
  lines,
}: {
  lines: Array<BookingLineView>;
}) {
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold tracking-tight">
          Lines &amp; materials
        </h2>
      </CardHeader>
      <CardContent>
        {lines.length === 0 ? (
          <p className="px-5 py-6 text-sm text-muted-foreground">
            No priced lines on this booking yet.
          </p>
        ) : (
          <>
            {/* Mobile: stacked cards */}
            <ul className="divide-y divide-border md:hidden">
              {lines.map((line) => (
                <li key={line._id} className="grid gap-1.5 px-5 py-4">
                  <div className="flex items-start justify-between gap-3">
                    <p className="min-w-0 font-medium wrap-break-word">
                      {line.description}
                    </p>
                    <p className="shrink-0 font-medium tabular-nums">
                      {formatPHP(line.lineTotalCents)}
                    </p>
                  </div>
                  <LineDetails
                    line={line}
                    materialClass="mt-1 grid gap-0.5 text-sm text-muted-foreground"
                  >
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {lineWindow(line)} · Qty {line.quantity}
                    </p>
                  </LineDetails>
                </li>
              ))}
            </ul>
            {/* Desktop: table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <caption className="sr-only">
                  Booking lines and material allocations
                </caption>
                <thead>
                  <tr className="border-b border-border text-left">
                    {COLUMNS.map((column) => (
                      <th
                        key={column.label}
                        scope="col"
                        className={`px-5 py-3 text-xs font-semibold text-muted-foreground ${column.align}`}
                      >
                        {column.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line) => (
                    <tr
                      key={line._id}
                      className="border-b border-border align-top last:border-b-0"
                    >
                      <td className="px-5 py-3">
                        <p className="font-medium">{line.description}</p>
                        <LineDetails
                          line={line}
                          materialClass="mt-1.5 grid gap-0.5 text-sm text-muted-foreground"
                        />
                      </td>
                      <td className="px-5 py-3 whitespace-nowrap text-muted-foreground">
                        {lineWindow(line)}
                      </td>
                      <td className="px-5 py-3 text-right tabular-nums">
                        {line.quantity}
                      </td>
                      <td className="px-5 py-3 text-right font-medium tabular-nums">
                        {formatPHP(line.lineTotalCents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
