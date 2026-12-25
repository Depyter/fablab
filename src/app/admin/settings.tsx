import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { SettingsPage } from "@/components/admin/settings/settings-page";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/settings")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.ensureQueryData(
        convexQuery(api.identity.organizations.getOrganization, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.notify.settings.getNotificationSettings, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.notify.templates.listNotificationTemplates, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.notify.preferences.getMyNotificationPreferences, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.webhooks.endpoints.listWebhookEndpoints, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.events.occurrences.listUpcomingOccurrences, {
          limit: 50,
        }),
      ),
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
