import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { InviteForm } from "@/components/admin/people/invite-form";
import { MembersTable } from "@/components/admin/people/members-table";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/people")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.ensureQueryData(
        convexQuery(api.identity.memberships.listMembers, {}),
      ),
    ]);
  },
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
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
