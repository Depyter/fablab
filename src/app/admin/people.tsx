import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { InviteForm } from "@/components/admin/people/invite-form";
import { MembersTable } from "@/components/admin/people/members-table";
import { PageHeader } from "@/components/admin/shared/page-header";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/people")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      prefetchStatic(context, api.identity.memberships.listMembers, {}),
    ]);
  },
  head: () => ({ meta: [{ title: "People · FabLab Admin" }] }),
  ...pendingRoute,
  component: PeoplePage,
});
function PeoplePage() {
  return (
    <div className="mx-auto grid w-full max-w-6xl gap-6 py-2 sm:py-4">
      <PageHeader
        title="People"
        description="Members of this organization, their roles, and access."
      />
      <MembersTable />
      <InviteForm />
    </div>
  );
}
