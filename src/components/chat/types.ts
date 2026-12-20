import type { Id } from "@convex/_generated/dataModel";

export interface MessageFile {
  fileId?: string;
  fileUrl: string;
  fileType: string | null;
  originalName: string | null;
}

export interface PendingAttachment {
  fileId: string;
  storageId?: string;
  fileName: string;
  fileType: string;
  previewUrl: string;
}

export interface ChatInterfaceProps {
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
  threadTitle?: string;
  currentUserName: string;
  showBackButton?: boolean;
}
