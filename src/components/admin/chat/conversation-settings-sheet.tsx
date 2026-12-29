import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import {
  ExternalLink,
  Loader2,
  Search,
  UserMinus,
  UserPlus,
  X,
} from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage as chatErrorMessage } from "@/components/admin/shared/errors";
import { initialsOf } from "@/components/admin/shared/format";
import { ErrorState } from "@/components/admin/shared/states";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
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
import type { ChatMemberDto, ConversationDto } from "./types";

function MemberRow({
  member,
  disabled,
  onRemove,
}: {
  member: ChatMemberDto;
  disabled: boolean;
  onRemove: () => void;
}) {
  return (
    <li className="flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5">
      <Avatar size="sm">
        {member.profilePicUrl ? (
          <AvatarImage src={member.profilePicUrl} alt="" />
        ) : null}
        <AvatarFallback>{initialsOf(member.name)}</AvatarFallback>
      </Avatar>
      <div className="grid min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{member.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {member.email ?? formatOrgRole(member.orgRole)}
        </p>
      </div>
      <Badge variant={roleBadgeVariant(member.orgRole)}>
        {formatOrgRole(member.orgRole)}
      </Badge>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Remove ${member.name} from conversation`}
        title="Remove from conversation"
        disabled={disabled}
        onClick={onRemove}
      >
        <UserMinus aria-hidden="true" />
      </Button>
    </li>
  );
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
  const queryClient = useQueryClient();
  const updateTitle = useMutation(api.comms.chat.updateConversationTitle);
  const addMember = useMutation(api.comms.chat.addConversationMember);
  const removeMember = useMutation(api.comms.chat.removeConversationMember);

  const [title, setTitle] = useState(live.title);
  const [memberSearch, setMemberSearch] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ChatMemberDto | null>(null);

  const membersQuery = useQuery(
    convexQuery(api.comms.chat.listConversationMembers, {
      conversationId: live._id,
    }),
  );
  const addableQuery = useQuery(
    convexQuery(api.comms.chat.listAddableMembers, {
      conversationId: live._id,
      limit: 25,
      ...(memberSearch.trim() ? { search: memberSearch.trim() } : {}),
    }),
  );

  const members = membersQuery.data ?? [];
  const addable = addableQuery.data ?? [];
  const trimmedTitle = title.trim();
  const titleChanged = trimmedTitle.length > 0 && trimmedTitle !== live.title;

  const handleRename = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!titleChanged || busyKey !== null) return;
    setBusyKey("title");
    try {
      await updateTitle({ conversationId: live._id, title: trimmedTitle });
      toast.success("Conversation title updated");
      setTitle(trimmedTitle);
      void queryClient.invalidateQueries();
    } catch (error) {
      toast.error(chatErrorMessage(error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleAdd = async (member: {
    userProfileId: Id<"userProfile">;
    name: string;
  }) => {
    if (busyKey !== null) return;
    setBusyKey(`add:${member.userProfileId}`);
    try {
      await addMember({
        conversationId: live._id,
        userProfileId: member.userProfileId,
      });
      toast.success(`${member.name} added to the conversation`);
      void queryClient.invalidateQueries();
    } catch (error) {
      toast.error(chatErrorMessage(error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemove = async (member: ChatMemberDto) => {
    if (busyKey !== null) return;
    setBusyKey(`remove:${member.userProfileId}`);
    try {
      await removeMember({
        conversationId: live._id,
        userProfileId: member.userProfileId,
      });
      toast.success(`${member.name} removed from the conversation`);
      void queryClient.invalidateQueries();
    } catch (error) {
      toast.error(chatErrorMessage(error));
    } finally {
      setBusyKey(null);
    }
  };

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
              {live.threads.length} thread
              {live.threads.length === 1 ? "" : "s"} ·{" "}
              {membersQuery.isPending
                ? "loading members…"
                : `${members.length} member${members.length === 1 ? "" : "s"}`}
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
                    <ExternalLink aria-hidden="true" />
                  </Link>
                </Button>
              </div>
            ) : null}
          </section>

          <Separator />

          <section className="grid gap-3">
            <h3 className="text-sm font-semibold">Conversation title</h3>
            <form
              className="grid gap-3"
              onSubmit={(event) => {
                void handleRename(event);
              }}
            >
              <Field>
                <FieldLabel htmlFor="conversation-settings-title">
                  Title
                </FieldLabel>
                <Input
                  id="conversation-settings-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={200}
                  disabled={busyKey !== null}
                />
              </Field>
              <div className="flex justify-end">
                <Button
                  type="submit"
                  size="sm"
                  disabled={!titleChanged || busyKey !== null}
                >
                  {busyKey === "title" ? (
                    <Loader2 aria-hidden="true" className="animate-spin" />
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
              {membersQuery.data ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {members.length}
                </span>
              ) : null}
            </div>
            {membersQuery.isPending ? (
              <div className="grid gap-2">
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
              </div>
            ) : membersQuery.isError ? (
              <ErrorState
                title="Couldn’t load members"
                message={chatErrorMessage(membersQuery.error)}
                onRetry={() => void membersQuery.refetch()}
              />
            ) : members.length === 0 ? (
              <p className="rounded-xl border border-border bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
                No members in this conversation yet.
              </p>
            ) : (
              <ul className="grid gap-2">
                {members.map((member) => (
                  <MemberRow
                    key={member.userProfileId}
                    member={member}
                    disabled={busyKey !== null}
                    onRemove={() => setRemoveTarget(member)}
                  />
                ))}
              </ul>
            )}
          </section>

          <Separator />

          <section className="grid gap-3">
            <h3 className="text-sm font-semibold">Add people</h3>
            <InputGroup>
              <InputGroupAddon>
                <Search aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={memberSearch}
                onChange={(event) => setMemberSearch(event.target.value)}
                placeholder="Search active members…"
                aria-label="Search members to add"
                disabled={busyKey !== null}
              />
              {memberSearch ? (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label="Clear member search"
                    onClick={() => setMemberSearch("")}
                  >
                    <X aria-hidden="true" />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
            {addableQuery.isPending ? (
              <div className="grid gap-2">
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
              </div>
            ) : addableQuery.isError ? (
              <ErrorState
                title="Couldn’t load addable members"
                message={chatErrorMessage(addableQuery.error)}
                onRetry={() => void addableQuery.refetch()}
              />
            ) : addable.length === 0 ? (
              <p className="rounded-xl border border-border bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
                {memberSearch.trim()
                  ? "No active members match that search."
                  : "Everyone in the organization is already in this conversation."}
              </p>
            ) : (
              <>
                <ul className="grid gap-2">
                  {addable.map((member) => {
                    const adding = busyKey === `add:${member.userProfileId}`;
                    return (
                      <li key={member.userProfileId}>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleAdd(member)}
                          className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          <Avatar size="sm">
                            {member.profilePicUrl ? (
                              <AvatarImage src={member.profilePicUrl} alt="" />
                            ) : null}
                            <AvatarFallback>
                              {initialsOf(member.name)}
                            </AvatarFallback>
                          </Avatar>
                          <span className="grid min-w-0 flex-1">
                            <span className="truncate text-sm font-medium">
                              {member.name}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">
                              {member.email ?? formatOrgRole(member.orgRole)}
                            </span>
                          </span>
                          <Badge variant={roleBadgeVariant(member.orgRole)}>
                            {formatOrgRole(member.orgRole)}
                          </Badge>
                          <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                            {adding ? (
                              <Loader2
                                aria-hidden="true"
                                className="size-4 animate-spin"
                              />
                            ) : (
                              <UserPlus aria-hidden="true" className="size-4" />
                            )}
                            Add
                          </span>
                        </button>
                      </li>
                    );
                  })}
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

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <UserMinus aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>
              Remove {removeTarget?.name ?? "this person"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              They will lose access to this conversation’s threads. You can add
              them back at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyKey !== null}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busyKey !== null || removeTarget === null}
              onClick={() => {
                if (removeTarget) void handleRemove(removeTarget);
                setRemoveTarget(null);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
