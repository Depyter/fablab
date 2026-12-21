import { AttentionList } from "./attention-list";
import { ExportsCard } from "./exports-card";
import { KpiCards } from "./kpi-cards";

export function MoneyPage() {
  return (
    <div className="mx-auto grid w-full max-w-6xl gap-6 px-4 py-8 sm:px-6">
      <header className="grid gap-1">
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
          Admin · Money
        </p>
        <h1 className="text-2xl font-medium tracking-tight">Money</h1>
        <p className="text-sm text-muted-foreground">
          Revenue, outstanding balances, and ledger exports for this
          organization.
        </p>
      </header>
      <KpiCards />
      <div className="grid gap-4 xl:grid-cols-2">
        <AttentionList />
        <ExportsCard />
      </div>
    </div>
  );
}
