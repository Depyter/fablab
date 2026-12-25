import { PageHeader } from "@/components/admin/shared/page-header";
import { AttentionList } from "./attention-list";
import { ExportsCard } from "./exports-card";
import { KpiCards } from "./kpi-cards";

export function MoneyPage() {
  return (
    <div className="mx-auto w-full max-w-6xl py-2 sm:py-4">
      <PageHeader
        title="Money"
        description="Revenue, outstanding balances, and ledger exports for this organization."
      />
      <div className="grid gap-4 sm:gap-6">
        <KpiCards />
        <div className="grid items-start gap-4 xl:grid-cols-2">
          <AttentionList />
          <ExportsCard />
        </div>
      </div>
    </div>
  );
}
