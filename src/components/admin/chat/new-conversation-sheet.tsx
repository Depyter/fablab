import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { Check, Loader2, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { initialsOf } from "@/components/admin/shared/format";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { useChatLayout } from "./chat-context";
import { formatOrgRole } from "./chat-utils";
import { chatErrorMessage } from "./errors";
import type { OrgMemberDto } from "./types";

type ConversationKind = "channel" | "direct";
type ConversationVisibility = "private" | "org";

function MemberOption({
  member,
  selected,
  onToggle,
}: {
  member: OrgMemberDto;
  selected: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onToggle}
      className={cn(
        "flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        selected
          ? "border-primary/50 bg-muted"
          : "border-transparent hover:bg-muted/60",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors",
          selected
            ? "border-primary bg-primary text-primary-foreground"
            : "border-input bg-card",
        )}
      >
        {selected ? <Check className="size-3.5" /> : null}
      </span>
      <Avatar size="sm">
        {member.profilePicUrl ? (
          <AvatarImage src={member.profilePicUrl} alt={member.name} />
        ) : null}
        <AvatarFallback className="text-xs">
          {initialsOf(member.name)}
        </AvatarFallback>
      </Avatar>
      <span className="grid min-w-0 flex-1">
        <span className="truncate text-sm font-medium">{member.name}</span>
        <span className="truncate text-xs text-muted-foreground">
          {member.email ?? formatOrgRole(member.role)}
        </span>
      </span>
      <span className="shrink-0 text-xs font-medium text-muted-foreground">
        {formatOrgRole(member.role)}
      </span>
    </button>
  );
}

export function NewConversationSheet({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (
    conversationId: Id<"commsConversations">,
    threadId: Id<"commsThreads">,
  ) => void;
}) {
  const { members, profile } = useChatLayout();
  const queryClient = useQueryClient();
  const createConversation = useMutation(api.comms.chat.createConversation);
  const createThread = useMutation(api.comms.chat.createThread);

  const [title, setTitle] = useState("");
  const [threadTitle, setThreadTitle] = useState("General");
  const [kind, setKind] = useState<ConversationKind>("channel");
  const [visibility, setVisibility] =
    useState<ConversationVisibility>("private");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [memberSearch, setMemberSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setThreadTitle("General");
    setKind("channel");
    setVisibility("private");
    setSelectedIds(new Set());
    setMemberSearch("");
    setFormError(null);
  }, [open]);

  const candidates = useMemo(() => {
    const selfId = profile?._id;
    const active = (members ?? []).filter(
      (member) => member.status === "active" && member.userProfileId !== selfId,
    );
    const query = memberSearch.trim().toLowerCase();
    if (!query) return active;
    return active.filter((member) => {
      const nameMatch = member.name.toLowerCase().includes(query);
      const emailMatch = member.email?.toLowerCase().includes(query) ?? false;
      return nameMatch || emailMatch;
    });
  }, [members, memberSearch, profile?._id]);

  const toggleMember = (userProfileId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(userProfileId)) next.delete(userProfileId);
      else next.add(userProfileId);
      return next;
    });
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    const trimmedThread = threadTitle.trim();
    if (!trimmedTitle) {
      setFormError("Give the conversation a title.");
      return;
    }
    if (!trimmedThread) {
      setFormError("Give the first thread a title.");
      return;
    }
    setFormError(null);
    setBusy(true);
    try {
      const memberProfileIds = [...selectedIds] as Array<Id<"userProfile">>;
      const created = await createConversation({
        title: trimmedTitle,
        kind,
        visibility,
        ...(memberProfileIds.length > 0 ? { memberProfileIds } : {}),
      });
      try {
        const thread = await createThread({
          conversationId: created.conversationId,
          title: trimmedThread,
        });
        void queryClient.invalidateQueries();
        onCreated(created.conversationId, thread.threadId);
      } catch (threadError) {
        // The conversation exists; tell the user so they can add a thread
        // from the list instead of retrying the whole creation blindly.
        void queryClient.invalidateQueries();
        toast.error(
          `Conversation created, but the first thread failed: ${chatErrorMessage(threadError)}`,
        );
        onOpenChange(false);
      }
    } catch (error) {
      const message = chatErrorMessage(error);
      setFormError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <SheetContent side="right" wide>
        <SheetHeader>
          <SheetTitle>New conversation</SheetTitle>
          <SheetDescription>
            Start a channel or direct workspace for your lab team. Linked
            booking conversations are created automatically when bookings need
            updates.
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <form
            id="new-conversation-form"
            className="grid w-full gap-6 px-6 pb-6 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] sm:gap-8"
            onSubmit={handleSubmit}
          >
            <div className="grid content-start gap-5">
              <Field>
                <FieldLabel htmlFor="new-conversation-title">
                  Conversation title
                </FieldLabel>
                <Input
                  id="new-conversation-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Laser queue, Front desk…"
                  maxLength={200}
                  autoFocus
                  disabled={busy}
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="new-conversation-thread">
                  First thread
                </FieldLabel>
                <Input
                  id="new-conversation-thread"
                  value={threadTitle}
                  onChange={(event) => setThreadTitle(event.target.value)}
                  placeholder="General"
                  maxLength={200}
                  disabled={busy}
                  required
                />
                <FieldDescription>
                  Threads keep topics separated inside a conversation. You can
                  add more later.
                </FieldDescription>
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="new-conversation-kind">Kind</FieldLabel>
                  <Select
                    value={kind}
                    onValueChange={(value) =>
                      setKind(value as ConversationKind)
                    }
                    disabled={busy}
                  >
                    <SelectTrigger id="new-conversation-kind">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="channel">Channel</SelectItem>
                      <SelectItem value="direct">Direct</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel htmlFor="new-conversation-visibility">
                    Visibility
                  </FieldLabel>
                  <Select
                    value={visibility}
                    onValueChange={(value) =>
                      setVisibility(value as ConversationVisibility)
                    }
                    disabled={busy}
                  >
                    <SelectTrigger id="new-conversation-visibility">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="private">Private</SelectItem>
                      <SelectItem value="org">Organization</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              </div>
              <p className="-mt-2 text-xs leading-snug text-muted-foreground">
                {visibility === "org"
                  ? "Organization conversations are visible to every member of the lab."
                  : "Private conversations are visible only to their members and staff."}
              </p>
            </div>
            <div className="grid content-start gap-4">
              <Field>
                <FieldLabel>Members</FieldLabel>
                <FieldDescription>
                  You are added automatically
                  {selectedIds.size > 0
                    ? ` · ${selectedIds.size} selected`
                    : " · optional"}
                </FieldDescription>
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
                    disabled={busy}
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
                <div className="rounded-xl border border-border">
                  {candidates.length === 0 ? (
                    <p className="px-3 py-4 text-center text-sm text-muted-foreground">
                      {memberSearch.trim()
                        ? "No active members match that search."
                        : "No other active members are available to add right now."}
                    </p>
                  ) : (
                    <ScrollArea className="h-64 sm:h-72">
                      <div className="grid gap-1 p-1.5">
                        {candidates.map((member) => (
                          <MemberOption
                            key={member.userProfileId}
                            member={member}
                            selected={selectedIds.has(member.userProfileId)}
                            onToggle={() => toggleMember(member.userProfileId)}
                          />
                        ))}
                      </div>
                    </ScrollArea>
                  )}
                </div>
              </Field>
            </div>
            {formError ? (
              <p
                role="alert"
                className="rounded-xl border border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive sm:col-span-2"
              >
                {formError}
              </p>
            ) : null}
          </form>
        </ScrollArea>
        <div className="border-t border-border">
          <SheetFooter>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={busy}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                form="new-conversation-form"
                disabled={busy || !title.trim()}
              >
                {busy ? (
                  <Loader2 aria-hidden="true" className="animate-spin" />
                ) : (
                  <Plus aria-hidden="true" />
                )}
                Create conversation
              </Button>
            </div>
          </SheetFooter>
        </div>
      </SheetContent>
    </Sheet>
  );
}
