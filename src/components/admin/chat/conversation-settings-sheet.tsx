import { api } from "@convex/_generated/api";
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
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { plural } from "@/components/admin/shared/format";
import { ErrorState } from "@/components/admin/shared/states";
import { UserAvatar } from "@/components/admin/shared/user-avatar";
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
import type {
  ChatAddableMemberDto,
  ChatMemberDto,
  ConversationDto,
} from "./types";

const SKELETON_ROWS = [0, 1];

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
      <UserAvatar name={member.name} src={member.profilePicUrl} size="sm" />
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

function RenameForm({
  title,
  onTitleChange,
  titleChanged,
  busy,
  saving,
  onSubmit,
}: {
  title: string;
  onTitleChange: (title: string) => void;
  titleChanged: boolean;
  busy: boolean;
  saving: boolean;
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
}) {
  return (
    <section className="grid gap-3">
      <h3 className="text-sm font-semibold">Conversation title</h3>
      <form className="grid gap-3" onSubmit={onSubmit}>
        <Field>
          <FieldLabel htmlFor="conversation-settings-title">Title</FieldLabel>
          <Input
            id="conversation-settings-title"
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
            maxLength={200}
            disabled={busy}
          />
        </Field>
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={!titleChanged || busy}>
            {saving ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : null}
            Save title
          </Button>
        </div>
      </form>
    </section>
  );
}

function MembersList({
  members,
  pending,
  isError,
  error,
  onRetry,
  disabled,
  onRemove,
}: {
  members: Array<ChatMemberDto>;
  pending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  disabled: boolean;
  onRemove: (member: ChatMemberDto) => void;
}) {
  return (
    <section className="grid gap-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">Members</h3>
        {!pending && !isError ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {members.length}
          </span>
        ) : null}
      </div>
      {pending ? (
        <div className="grid gap-2">
          {SKELETON_ROWS.map((row) => (
            <Skeleton key={row} className="h-14 w-full rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        <ErrorState
          title="Couldn’t load members"
          message={cleanErrorMessage(error)}
          onRetry={onRetry}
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
              disabled={disabled}
              onRemove={() => onRemove(member)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function AddMembersSection({
  search,
  onSearchChange,
  addable,
  pending,
  isError,
  error,
  onRetry,
  busyKey,
  disabled,
  onAdd,
}: {
  search: string;
  onSearchChange: (search: string) => void;
  addable: Array<ChatAddableMemberDto>;
  pending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  busyKey: string | null;
  disabled: boolean;
  onAdd: (member: ChatAddableMemberDto) => void;
}) {
  return (
    <section className="grid gap-3">
      <h3 className="text-sm font-semibold">Add people</h3>
      <InputGroup>
        <InputGroupAddon>
          <Search aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder="Search active members…"
          aria-label="Search members to add"
          disabled={disabled}
        />
        {search ? (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label="Clear member search"
              onClick={() => onSearchChange("")}
            >
              <X aria-hidden="true" />
            </InputGroupButton>
          </InputGroupAddon>
        ) : null}
      </InputGroup>
      {pending ? (
        <div className="grid gap-2">
          {SKELETON_ROWS.map((row) => (
            <Skeleton key={row} className="h-14 w-full rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        <ErrorState
          title="Couldn’t load addable members"
          message={cleanErrorMessage(error)}
          onRetry={onRetry}
        />
      ) : addable.length === 0 ? (
        <p className="rounded-xl border border-border bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
          {search.trim()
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
                    disabled={disabled}
                    onClick={() => onAdd(member)}
                    className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <UserAvatar
                      name={member.name}
                      src={member.profilePicUrl}
                      size="sm"
                    />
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

  const runBusy = async (key: string, action: () => Promise<void>) => {
    if (busyKey !== null) return;
    setBusyKey(key);
    try {
      await action();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRename = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!titleChanged) return;
    await runBusy("title", async () => {
      await updateTitle({ conversationId: live._id, title: trimmedTitle });
      toast.success("Conversation title updated");
      setTitle(trimmedTitle);
      void queryClient.invalidateQueries();
    });
  };

  const handleAdd = async (member: ChatAddableMemberDto) => {
    await runBusy(`add:${member.userProfileId}`, async () => {
      await addMember({
        conversationId: live._id,
        userProfileId: member.userProfileId,
      });
      toast.success(`${member.name} added to the conversation`);
      void queryClient.invalidateQueries();
    });
  };

  const handleRemove = async (member: ChatMemberDto) => {
    await runBusy(`remove:${member.userProfileId}`, async () => {
      await removeMember({
        conversationId: live._id,
        userProfileId: member.userProfileId,
      });
      toast.success(`${member.name} removed from the conversation`);
      void queryClient.invalidateQueries();
    });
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
                    <ExternalLink aria-hidden="true" />
                  </Link>
                </Button>
              </div>
            ) : null}
          </section>

          <Separator />

          <RenameForm
            title={title}
            onTitleChange={setTitle}
            titleChanged={titleChanged}
            busy={busyKey !== null}
            saving={busyKey === "title"}
            onSubmit={(event) => {
              void handleRename(event);
            }}
          />

          <Separator />

          <MembersList
            members={members}
            pending={membersQuery.isPending}
            isError={membersQuery.isError}
            error={membersQuery.error}
            onRetry={() => void membersQuery.refetch()}
            disabled={busyKey !== null}
            onRemove={(member) => setRemoveTarget(member)}
          />

          <Separator />

          <AddMembersSection
            search={memberSearch}
            onSearchChange={setMemberSearch}
            addable={addable}
            pending={addableQuery.isPending}
            isError={addableQuery.isError}
            error={addableQuery.error}
            onRetry={() => void addableQuery.refetch()}
            busyKey={busyKey}
            disabled={busyKey !== null}
            onAdd={(member) => {
              void handleAdd(member);
            }}
          />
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
