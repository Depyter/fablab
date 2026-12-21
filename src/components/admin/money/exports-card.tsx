import { api } from "@convex/_generated/api";
import { useConvex } from "convex/react";
import { Download } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { errorMessage } from "./errors";

function sanitizeFilename(filename: string): string {
  const withoutControls = [...filename]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("");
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

type ExportKind = "bookings" | "payments";

export function ExportsCard() {
  const convex = useConvex();
  const [busy, setBusy] = useState<ExportKind | null>(null);

  const handleExport = async (kind: ExportKind) => {
    setBusy(kind);
    try {
      const result =
        kind === "bookings"
          ? await convex.query(api.reporting.exports.exportBookingsCsv, {})
          : await convex.query(api.reporting.exports.exportPaymentsCsv, {});
      downloadText(result.filename, result.csv);
      toast.success(
        kind === "bookings"
          ? "Bookings CSV downloaded"
          : "Payments CSV downloaded",
      );
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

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
          <Button
            variant="outline"
            className="w-full sm:w-auto"
            disabled={busy !== null}
            onClick={() => void handleExport("bookings")}
          >
            <Download />
            {busy === "bookings" ? "Preparing…" : "Download bookings CSV"}
          </Button>
          <Button
            variant="outline"
            className="w-full sm:w-auto"
            disabled={busy !== null}
            onClick={() => void handleExport("payments")}
          >
            <Download />
            {busy === "payments" ? "Preparing…" : "Download payments CSV"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
