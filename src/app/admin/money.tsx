import { createFileRoute } from "@tanstack/react-router";
import { MoneyPage } from "@/components/admin/money/money-page";

export const Route = createFileRoute("/admin/money")({
  component: MoneyPage,
});
