import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import {
  ChatLayout,
  ChatLayoutSkeleton,
} from "@/components/admin/chat/chat-layout";
import { prefetchStatic } from "../-queries";
export const Route = createFileRoute("/admin/chat")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      prefetchStatic(context, api.comms.queries.listConversations, {}),
      prefetchStatic(context, api.identity.queries.listMembers, {}),
      prefetchStatic(context, api.identity.queries.getMyProfile, {}),
    ]);
  },
  head: () => ({ meta: [{ title: "Chat · FabLab Admin" }] }),
  pendingComponent: ChatLayoutSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: ChatLayout,
});
