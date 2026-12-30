import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { SettingsPage } from "@/components/admin/settings/settings-page";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/settings")({
  loader: async ({ context }) => {
    const profile = await context.queryClient
      .query({
        ...convexQuery(api.identity.profiles.getMyProfile, {}),
        staleTime: "static",
      })
      .catch(() => null);

    const requests: Array<Promise<unknown>> = [
      context.queryClient.query({
        ...convexQuery(api.identity.organizations.getOrganization, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.notify.settings.getNotificationSettings, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.notify.templates.listNotificationTemplates, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.notify.preferences.getMyNotificationPreferences, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.events.occurrences.listUpcomingOccurrences, {
          limit: 50,
        }),
        staleTime: "static",
      }),
    ];

    // Webhook endpoints are admin/owner-only; skip the doomed prefetch for the
    // staff who cannot see the webhooks section at all.
    if (viewerHasRole(profile, ["owner", "admin"])) {
      requests.push(
        context.queryClient.query({
          ...convexQuery(api.webhooks.endpoints.listWebhookEndpoints, {}),
          staleTime: "static",
        }),
      );
    }

    await Promise.allSettled(requests);
  },
  head: () => ({
    meta: [{ title: "Settings · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: SettingsPage,
});
