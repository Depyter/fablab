import { createFileRoute } from "@tanstack/react-router";
import { TodayInbox } from "@/components/admin/today/today-inbox";

export const Route = createFileRoute("/admin/today")({
  component: TodayPage,
});

function TodayPage() {
  return <TodayInbox />;
}
