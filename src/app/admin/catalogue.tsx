import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { AdminCataloguePage } from "@/components/admin/catalogue/catalogue-page";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/catalogue")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      prefetchStatic(context, api.events.eventTypes.listEventTypes, {}),
      prefetchStatic(context, api.catalog.priceBooks.listPriceBooks, {}),
      prefetchStatic(context, api.catalog.resources.listResources, {}),
      prefetchStatic(context, api.catalog.materials.listMaterials, {}),
      prefetchStatic(context, api.events.occurrences.listUpcomingOccurrences, {
        limit: 100,
      }),
      prefetchStatic(context, api.identity.organizations.getOrganization, {}),
    ]);
  },
  head: () => ({ meta: [{ title: "Catalogue · FabLab Admin" }] }),
  ...pendingRoute,
  component: AdminCataloguePage,
});
