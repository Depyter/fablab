import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { PROJECT_ARCHIVE_STATUSES } from "../constants";
import {
  authQuery,
  getEffectiveLegacyRole,
  isPrivilegedProfile,
} from "../helper";
import { checkRoomMembership } from "./helper";

const ARCHIVE_STATUSES = new Set(PROJECT_ARCHIVE_STATUSES);

export const getRoom = authQuery({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    await checkRoomMembership(args.roomId, ctx, ctx.profile);
    return await ctx.db.get(args.roomId);
  },
});
// Use paginated query
export const getRoomMessages = authQuery({
  args: {
    paginationOpts: paginationOptsValidator,
    room: v.id("rooms"),
    threadId: v.id("threads"),
  },
  handler: async (ctx, args) => {
    await checkRoomMembership(args.room, ctx, ctx.profile);

    const messages = await ctx.db
      .query("messages")
      .withIndex("by_room_and_thread", (q) =>
        q.eq("room", args.room).eq("threadId", args.threadId),
      )
      .order("desc")
      .paginate(args.paginationOpts);

    return {
      ...messages,
      page: await Promise.all(
        messages.page.map(async (message) => {
          let senderName = message.sender;
          let senderRole: string | null = null;
          let senderProfilePicUrl: string | null = null;
          const senderId = ctx.db.normalizeId("userProfile", message.sender);
          if (senderId) {
            const profile = await ctx.db.get(senderId);
            if (profile) {
              senderName = profile.name;
              senderRole = await getEffectiveLegacyRole(ctx, profile);
              if (profile.profilePic) {
                senderProfilePicUrl = await ctx.storage.getUrl(
                  profile.profilePic,
                );
              }
            }
          }

          if (!message.file || message.file.length === 0) {
            return {
              ...message,
              sender: senderName,
              senderRole,
              senderProfilePicUrl,
              files: [],
              fileUrl: null,
              fileType: null,
            };
          }

          const filesData = await Promise.all(
            message.file.map(async (fileId) => {
              const [url, fileRecord] = await Promise.all([
                ctx.storage.getUrl(fileId),
                ctx.db
                  .query("files")
                  .withIndex("by_storageId", (q) => q.eq("storageId", fileId))
                  .first(),
              ]);
              return {
                fileUrl: url,
                fileType: fileRecord?.type ?? null,
                originalName: fileRecord?.originalName ?? null,
              };
            }),
          );

          return {
            ...message,
            sender: senderName,
            senderRole,
            senderProfilePicUrl,
            files: filesData,
            // Legacy single-file fields kept for backward compatibility
            fileUrl: filesData[0]?.fileUrl ?? null,
            fileType: filesData[0]?.fileType ?? null,
            originalName: filesData[0]?.originalName ?? null,
          };
        }),
      ),
    };
  },
});

export const getRooms = authQuery({
  args: {},
  handler: async (ctx) => {
    // TODO: PAGINATED QUERY INSTEAD
    // TODO: Split this into lightweight room summaries plus per-room thread
    // queries as chat grows so the shell does not preload every thread up front.
    const isStaff = await isPrivilegedProfile(ctx, ctx.profile);

    const rooms: Doc<"rooms">[] = await (async () => {
      if (isStaff) return ctx.db.query("rooms").collect();
      const members = await ctx.db
        .query("roomMembers")
        .withIndex("by_participantId", (q) =>
          q.eq("participantId", ctx.profile._id),
        )
        .collect();
      const resolved = await Promise.all(
        members.map((m) => ctx.db.get(m.roomId)),
      );
      return resolved.filter((r): r is Doc<"rooms"> => r !== null);
    })();

    const roomsWithThreads = await Promise.all(
      rooms.map(async (room) => {
        const threads = await ctx.db
          .query("threads")
          .withIndex("by_roomId", (q) => q.eq("roomId", room._id))
          .order("desc")
          .collect();

        const threadsWithUnreads = await Promise.all(
          threads.map(async (thread) => {
            const threadRead = await ctx.db
              .query("threadReads")
              .withIndex("by_userId_threadId", (q) =>
                q.eq("userId", ctx.profile._id).eq("threadId", thread._id),
              )
              .first();

            const totalMessages = thread.messageCount ?? 0;
            const readMessages = threadRead?.lastReadMessageCount ?? 0;

            const unreadCount = Math.max(0, totalMessages - readMessages);

            return { ...thread, unreadCount };
          }),
        );

        return {
          ...room,
          threads: threadsWithUnreads,
          unreadCount: threadsWithUnreads.reduce(
            (sum, t) => sum + t.unreadCount,
            0,
          ),
        };
      }),
    );

    roomsWithThreads.sort((a, b) => {
      const timeA = a.lastMessageAt ?? a._creationTime;
      const timeB = b.lastMessageAt ?? b._creationTime;
      return timeB - timeA;
    });

    return roomsWithThreads;
  },
});

export const getThreads = authQuery({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("threads")
      .withIndex("by_roomId", (q) => q.eq("roomId", args.roomId))
      .order("desc")
      .collect();
  },
});

export const getRoomMembers = authQuery({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    const memberships = await ctx.db
      .query("roomMembers")
      .withIndex("by_roomId_participantId", (q) => q.eq("roomId", args.roomId))
      .collect();

    const members = await Promise.all(
      memberships.map((m) => ctx.db.get(m.participantId)),
    );

    const validMembers = members.filter(
      (m): m is NonNullable<typeof m> => m !== null,
    );

    return await Promise.all(
      validMembers.map(async (member) => ({
        ...member,
        role: await getEffectiveLegacyRole(ctx, member),
        profilePicUrl: member.profilePic
          ? await ctx.storage.getUrl(member.profilePic)
          : null,
      })),
    );
  },
});

export const getAddableUsers = authQuery({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    // Admins and makers can see all users — they can add anyone to any room
    if (await isPrivilegedProfile(ctx, ctx.profile)) {
      const all = await ctx.db.query("userProfile").collect();
      return await Promise.all(
        all.map(async (u) => ({
          ...u,
          role: await getEffectiveLegacyRole(ctx, u),
        })),
      );
    }

    // Clients can only see users who aren't already members
    const memberships = await ctx.db
      .query("roomMembers")
      .withIndex("by_roomId_participantId", (q) => q.eq("roomId", args.roomId))
      .collect();

    const memberIds = new Set(memberships.map((m) => m.participantId));

    const allUsers = await ctx.db.query("userProfile").collect();

    const addable = allUsers.filter((u) => !memberIds.has(u._id));
    return await Promise.all(
      addable.map(async (u) => ({
        ...u,
        role: await getEffectiveLegacyRole(ctx, u),
      })),
    );
  },
});

// ── Thread archival banner info ──────────────────────────────────────────────
// Returns the project status if the thread belongs to a project that has reached
// a terminal state and is pending archival (thread not yet archived).

export const getThreadProjectStatus = authQuery({
  args: { threadId: v.id("threads") },
  handler: async (ctx, args) => {
    const thread = await ctx.db.get(args.threadId);
    if (!thread?.projectId) return null;

    const project = await ctx.db.get(thread.projectId);
    if (!project) return null;

    if (thread.archived === "Archived") return null;
    if (!ARCHIVE_STATUSES.has(project.status)) return null;

    return {
      status: project.status,
      type: project.type,
      archivalDeadline: project.archivalDeadline ?? null,
    };
  },
});
