import { api } from "@convex/_generated/api";
import { useConvex } from "convex/react";
import { Download } from "lucide-react";
import { useState } from "react";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";

const EXPORT_KINDS = ["bookings", "payments"] as const;
type ExportKind = (typeof EXPORT_KINDS)[number];
function sanitizeFilename(filename: string): string {
  let withoutControls = "";
  for (const ch of filename) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) withoutControls += ch;
  }
  const cleaned = withoutControls
    .split(/[/\\]/)
    .pop()
    ?.replace(/[^\w.-]+/g, "_")
    .replace(/^\.+/, "");
  return cleaned && cleaned.length > 0 ? cleaned : "export.csv";
}
function downloadText(filename: string, csv: string) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = sanitizeFilename(filename);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
export function ExportsCard() {
  const convex = useConvex();
  const { run } = useAdminAction();
  const [busy, setBusy] = useState<ExportKind | null>(null);
  function handleExport(kind: ExportKind) {
    setBusy(kind);
    void run(
      async () => {
        const result =
          kind === "bookings"
            ? await convex.query(api.reporting.queries.exportBookingsCsv, {})
            : await convex.query(api.reporting.queries.exportPaymentsCsv, {});
        downloadText(result.filename, result.csv);
      },
      {
        successMessage:
          kind === "bookings"
            ? "Bookings CSV downloaded"
            : "Payments CSV downloaded",
        invalidate: false,
        onSuccess: () => setBusy(null),
        onError: () => setBusy(null),
      },
    );
  }
  return (
    <Card size="sm">
      <CardHeader>
        <h2 className="text-base font-semibold tracking-tight">Exports</h2>
        <CardDescription>
          Download the full organization ledger as CSV (up to 5,000 rows per
          export).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap gap-2">
          {EXPORT_KINDS.map((kind) => (
            <Button
              key={kind}
              variant="outline"
              disabled={busy !== null}
              onClick={() => handleExport(kind)}
            >
              <Download />
              {busy === kind ? "Preparing…" : `Download ${kind} CSV`}
            </Button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
