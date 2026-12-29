import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { FilesPage } from "@/components/admin/files/files-page";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/files")({
  loader: async ({ context }) => {
    // Initial filter is "attention": flagged + pending + skipped queues.
    await Promise.allSettled([
      context.queryClient.query({
        ...convexQuery(api.filesGateway.admin.listModeratableFiles, {
          moderationStatus: "flagged",
          limit: 100,
        }),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.filesGateway.admin.listModeratableFiles, {
          moderationStatus: "pending",
          limit: 100,
        }),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.filesGateway.admin.listModeratableFiles, {
          moderationStatus: "skipped",
          limit: 100,
        }),
        staleTime: "static",
      }),
    ]);
  },
  head: () => ({
    meta: [{ title: "Files · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: FilesPage,
});
