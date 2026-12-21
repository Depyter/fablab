import { createFileRoute } from "@tanstack/react-router";
import { InviteForm } from "@/components/admin/people/invite-form";
import { MembersTable } from "@/components/admin/people/members-table";

export const Route = createFileRoute("/admin/people")({
  component: PeoplePage,
});

function PeoplePage() {
  return (
    <div className="mx-auto grid w-full max-w-6xl gap-6 px-4 py-8 sm:px-6">
      <header className="grid gap-1">
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
          Admin · People
        </p>
        <h1 className="text-2xl font-medium tracking-tight">People</h1>
        <p className="text-sm text-muted-foreground">
          Members of this organization, their roles, and access.
        </p>
      </header>
      <MembersTable />
      <InviteForm />
    </div>
  );
}
