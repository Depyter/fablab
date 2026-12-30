import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { SettingsPage } from "@/components/admin/settings/settings-page";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/settings")({
  loader: async ({ context }) => {
    const profilePromise = prefetchStatic(
      context,
      api.identity.profiles.getMyProfile,
      {},
    ).catch(() => null);
    const requests: Array<Promise<unknown>> = [
      prefetchStatic(
        context,
        api.identity.organizations.getOrganization,
        {},
      ).catch(() => null),
      prefetchStatic(
        context,
        api.notify.settings.getNotificationSettings,
        {},
      ).catch(() => null),
      prefetchStatic(
        context,
        api.notify.templates.listNotificationTemplates,
        {},
      ).catch(() => null),
      prefetchStatic(
        context,
        api.notify.preferences.getMyNotificationPreferences,
        {},
      ).catch(() => null),
      prefetchStatic(context, api.events.occurrences.listUpcomingOccurrences, {
        limit: 50,
      }).catch(() => null),
    ];
    // Webhook endpoints are admin/owner-only; skip the doomed prefetch for the
    // staff who cannot see the webhooks section. Unconditional prefetches and
    // the profile fetch start together so the gate adds no waterfall.
    const profile = await profilePromise;
    if (viewerHasRole(profile, ["owner", "admin"])) {
      requests.push(
        prefetchStatic(
          context,
          api.webhooks.endpoints.listWebhookEndpoints,
          {},
        ).catch(() => null),
      );
    }
    await Promise.allSettled(requests);
  },
  head: () => ({ meta: [{ title: "Settings · FabLab Admin" }] }),
  ...pendingRoute,
  component: SettingsPage,
});
