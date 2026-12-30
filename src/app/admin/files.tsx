import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { FilesPage } from "@/components/admin/files/files-page";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

const ATTENTION_STATUSES = ["flagged", "failed", "skipped", "pending"] as const;

export const Route = createFileRoute("/admin/files")({
  loader: async ({ context }) => {
    // Initial filter is "attention": flagged + failed + skipped + pending queues.
    await Promise.allSettled(
      ATTENTION_STATUSES.map((moderationStatus) =>
        context.queryClient.query({
          ...convexQuery(api.filesGateway.admin.listModeratableFiles, {
            moderationStatus,
            limit: 100,
          }),
          staleTime: "static",
        }),
      ),
    );
  },
  head: () => ({
    meta: [{ title: "Files · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: FilesPage,
});
