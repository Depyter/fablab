import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  ChatLayout,
  ChatLayoutSkeleton,
} from "@/components/admin/chat/chat-layout";

export const Route = createFileRoute("/admin/chat")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.query({
        ...convexQuery(api.comms.chat.listConversations, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.identity.memberships.listMembers, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.identity.profiles.getMyProfile, {}),
        staleTime: "static",
      }),
    ]);
  },
  head: () => ({
    meta: [{ title: "Chat · FabLab Admin" }],
  }),
  pendingComponent: ChatLayoutSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: ChatLayout,
});
