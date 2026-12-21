import { createFileRoute } from "@tanstack/react-router";
import { AdminCataloguePage } from "@/components/admin/catalogue/catalogue-page";

export const Route = createFileRoute("/admin/catalogue")({
  component: AdminCataloguePage,
});
