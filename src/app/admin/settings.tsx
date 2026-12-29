import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { SettingsPage } from "@/components/admin/settings/settings-page";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/settings")({
  loader: async ({ context }) => {
    await Promise.allSettled([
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
        ...convexQuery(api.webhooks.endpoints.listWebhookEndpoints, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.events.occurrences.listUpcomingOccurrences, {
          limit: 50,
        }),
        staleTime: "static",
      }),
    ]);
  },
  head: () => ({
    meta: [{ title: "Settings · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: SettingsPage,
});
