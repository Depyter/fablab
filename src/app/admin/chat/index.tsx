import { createFileRoute } from "@tanstack/react-router";
import { ChatIndexPane } from "@/components/admin/chat/chat-index-pane";

export const Route = createFileRoute("/admin/chat/")({
  component: ChatIndexPane,
});
