import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { ModerationQueue } from "@/components/admin/files/moderation-queue";
import { pendingRoute, prefetchStatic } from "./-queries";

const ATTENTION_STATUSES = ["flagged", "failed", "skipped", "pending"] as const;
export const Route = createFileRoute("/admin/files")({
  loader: async ({ context }) => {
    // Initial filter is "attention": flagged + failed + skipped + pending queues.
    await Promise.allSettled(
      ATTENTION_STATUSES.map((moderationStatus) =>
        prefetchStatic(context, api.filesGateway.queries.listModeratableFiles, {
          moderationStatus,
          limit: 100,
        }),
      ),
    );
  },
  head: () => ({ meta: [{ title: "Files · FabLab Admin" }] }),
  ...pendingRoute,
  component: ModerationQueue,
});
