import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import { ExternalLink, Loader2, UserMinus, UserPlus } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { plural } from "@/components/admin/shared/format";
import { ErrorState } from "@/components/admin/shared/states";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatLayout } from "./chat-context";
import {
  formatOrgRole,
  kindLabel,
  roleBadgeVariant,
  visibilityLabel,
} from "./chat-utils";
import { ChatSearchInput, MemberIdentity } from "./member-picker";
import type {
  ChatAddableMemberDto,
  ChatMemberDto,
  ConversationDto,
} from "./types";

function MembersSkeleton() {
  return (
    <div className="grid gap-2">
      {[0, 1].map((row) => (
        <Skeleton key={row} className="h-14 w-full rounded-xl" />
      ))}
    </div>
  );
}

const EMPTY_MEMBERS_CLASS =
  "rounded-xl border border-border bg-muted/30 px-3 py-4 text-sm text-muted-foreground";
const MEMBER_ROW_CLASS =
  "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60";

function RoleBadge({ role }: { role: string }) {
  return <Badge variant={roleBadgeVariant(role)}>{formatOrgRole(role)}</Badge>;
}

function ConversationSettingsContent({
  conversation,
  onOpenChange,
}: {
  conversation: ConversationDto;
  onOpenChange: (open: boolean) => void;
}) {
  const { conversations } = useChatLayout();
  const live =
    conversations?.find((item) => item._id === conversation._id) ??
    conversation;
  const updateTitle = useMutation(api.comms.mutations.updateConversationTitle);
  const addMember = useMutation(api.comms.mutations.addConversationMember);
  const removeMember = useMutation(
    api.comms.mutations.removeConversationMember,
  );
  const { run } = useAdminAction();

  const [title, setTitle] = useState(live.title);
  const [memberSearch, setMemberSearch] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ChatMemberDto | null>(null);

  const membersQuery = useQuery(
    convexQuery(api.comms.queries.listConversationMembers, {
      conversationId: live._id,
    }),
  );
  const addableQuery = useQuery(
    convexQuery(api.comms.queries.listAddableMembers, {
      conversationId: live._id,
      limit: 25,
      ...(memberSearch.trim() ? { search: memberSearch.trim() } : {}),
    }),
  );

  const members = membersQuery.data ?? [];
  const addable = addableQuery.data ?? [];
  const trimmedTitle = title.trim();
  const titleChanged = trimmedTitle.length > 0 && trimmedTitle !== live.title;
  const busy = busyKey !== null;

  const runKeyed = (
    key: string,
    action: () => Promise<unknown>,
    successMessage: string,
  ) => {
    if (busy) return;
    const pending = run(action, {
      actionKey: key,
      successMessage,
      invalidate: true,
    });
    if (!pending) return;
    setBusyKey(key);
    const clearBusy = () =>
      setBusyKey((current) => (current === key ? null : current));
    void pending.then(clearBusy, clearBusy);
  };

  const handleRename = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!titleChanged) return;
    runKeyed(
      "title",
      async () => {
        await updateTitle({ conversationId: live._id, title: trimmedTitle });
        setTitle(trimmedTitle);
      },
      "Conversation title updated",
    );
  };

  const handleAdd = (member: ChatAddableMemberDto) =>
    runKeyed(
      `add:${member.userProfileId}`,
      () =>
        addMember({
          conversationId: live._id,
          userProfileId: member.userProfileId,
        }),
      `${member.name} added to the conversation`,
    );

  return (
    <SheetContent side="right" wide aria-describedby={undefined}>
      <SheetHeader>
        <SheetTitle>{live.title}</SheetTitle>
      </SheetHeader>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto grid w-full max-w-xl gap-6 px-4 pb-6 sm:px-6">
          <section className="grid gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{kindLabel(live.kind)}</Badge>
              <Badge variant="secondary">
                {visibilityLabel(live.visibility)}
              </Badge>
              {live.archived ? (
                <Badge variant="destructive">Archived</Badge>
              ) : null}
            </div>
            <p className="text-sm text-muted-foreground">
              {plural(live.threads.length, "thread")} ·{" "}
              {membersQuery.isPending
                ? "loading members…"
                : plural(members.length, "member")}
            </p>
            {live.linkedType === "booking" && live.bookingId ? (
              <div>
                <Button asChild variant="outline" size="sm">
                  <Link
                    to="/admin/bookings/$bookingId"
                    params={{ bookingId: live.bookingId }}
                    onClick={() => onOpenChange(false)}
                  >
                    Open linked booking
                    <ExternalLink />
                  </Link>
                </Button>
              </div>
            ) : null}
          </section>

          <Separator />

          <section className="grid gap-3">
            <h3 className="text-sm font-semibold">Conversation title</h3>
            <form className="grid gap-3" onSubmit={handleRename}>
              <Field>
                <FieldLabel htmlFor="conversation-settings-title">
                  Title
                </FieldLabel>
                <Input
                  id="conversation-settings-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={200}
                  disabled={busy}
                />
              </Field>
              <div className="flex justify-end">
                <Button
                  type="submit"
                  size="sm"
                  disabled={!titleChanged || busy}
                >
                  {busyKey === "title" ? (
                    <Loader2 className="animate-spin" />
                  ) : null}
                  Save title
                </Button>
              </div>
            </form>
          </section>

          <Separator />

          <section className="grid gap-3">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold">Members</h3>
              {!membersQuery.isPending && !membersQuery.isError ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {members.length}
                </span>
              ) : null}
            </div>
            {membersQuery.isPending ? (
              <MembersSkeleton />
            ) : membersQuery.isError ? (
              <ErrorState
                title="Couldn’t load members"
                message={cleanErrorMessage(membersQuery.error)}
                onRetry={() => void membersQuery.refetch()}
              />
            ) : members.length === 0 ? (
              <p className={EMPTY_MEMBERS_CLASS}>
                No members in this conversation yet.
              </p>
            ) : (
              <ul className="grid gap-2">
                {members.map((m) => (
                  <li
                    key={m.userProfileId}
                    className="flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5"
                  >
                    <MemberIdentity member={m} role={m.orgRole} />
                    <RoleBadge role={m.orgRole} />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove ${m.name} from conversation`}
                      title="Remove from conversation"
                      disabled={busy}
                      onClick={() => setRemoveTarget(m)}
                    >
                      <UserMinus />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <Separator />

          <section className="grid gap-3">
            <h3 className="text-sm font-semibold">Add people</h3>
            <ChatSearchInput
              value={memberSearch}
              onChange={setMemberSearch}
              disabled={busy}
              placeholder="Search active members…"
              ariaLabel="Search members to add"
              clearLabel="Clear member search"
            />
            {addableQuery.isPending ? (
              <MembersSkeleton />
            ) : addableQuery.isError ? (
              <ErrorState
                title="Couldn’t load addable members"
                message={cleanErrorMessage(addableQuery.error)}
                onRetry={() => void addableQuery.refetch()}
              />
            ) : addable.length === 0 ? (
              <p className={EMPTY_MEMBERS_CLASS}>
                {memberSearch.trim()
                  ? "No active members match that search."
                  : "Everyone in the organization is already in this conversation."}
              </p>
            ) : (
              <>
                <ul className="grid gap-2">
                  {addable.map((m) => (
                    <li key={m.userProfileId}>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleAdd(m)}
                        className={MEMBER_ROW_CLASS}
                      >
                        <MemberIdentity member={m} role={m.orgRole} />
                        <RoleBadge role={m.orgRole} />
                        <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                          {busyKey === `add:${m.userProfileId}` ? (
                            <Loader2 className="size-4 animate-spin" />
                          ) : (
                            <UserPlus className="size-4" />
                          )}
                          Add
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {addable.length >= 25 ? (
                  <p className="text-xs text-muted-foreground">
                    Showing the first 25 people — search to narrow the list.
                  </p>
                ) : null}
              </>
            )}
          </section>
        </div>
      </ScrollArea>

      <ConfirmActionDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        title={`Remove ${removeTarget?.name ?? "this person"}?`}
        description="They will lose access to this conversation’s threads. You can add them back at any time."
        icon={<UserMinus />}
        confirmLabel="Remove"
        pendingLabel="Remove"
        variant="destructive"
        invalidate
        disabled={removeTarget === null}
        onConfirm={async () => {
          if (!removeTarget) return;
          setBusyKey("remove");
          try {
            await removeMember({
              conversationId: live._id,
              userProfileId: removeTarget.userProfileId,
            });
          } finally {
            setBusyKey((current) => (current === "remove" ? null : current));
          }
        }}
        successMessage={
          removeTarget
            ? `${removeTarget.name} removed from the conversation`
            : undefined
        }
        onSuccess={() => setRemoveTarget(null)}
      />
    </SheetContent>
  );
}

export function ConversationSettingsSheet({
  open,
  onOpenChange,
  conversation,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversation: ConversationDto | null;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {open && conversation ? (
        <ConversationSettingsContent
          conversation={conversation}
          onOpenChange={onOpenChange}
        />
      ) : null}
    </Sheet>
  );
}
