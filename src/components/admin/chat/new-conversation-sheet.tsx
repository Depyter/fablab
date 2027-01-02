import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useMutation } from "convex/react";
import { Check, Loader2, Plus } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  EnumSelect,
  type EnumSelectOption,
} from "@/components/admin/shared/form-controls";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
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
import { formatOrgRole, matchesMemberSearch, toggleInSet } from "./chat-utils";
import { ChatSearchInput, FormError, MemberIdentity } from "./member-picker";

type ConversationKind = "channel" | "direct";
type ConversationVisibility = "private" | "org";

const KIND_OPTIONS: ReadonlyArray<EnumSelectOption<ConversationKind>> = [
  { value: "channel", label: "Channel" },
  { value: "direct", label: "Direct" },
];
const VISIBILITY_OPTIONS: ReadonlyArray<
  EnumSelectOption<ConversationVisibility>
> = [
  { value: "private", label: "Private" },
  { value: "org", label: "Organization" },
];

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
  const { pending, run } = useAdminAction();
  const createConversation = useMutation(
    api.comms.mutations.createConversation,
  );
  const createThread = useMutation(api.comms.mutations.createThread);
  const [title, setTitle] = useState("");
  const [threadTitle, setThreadTitle] = useState("General");
  const [kind, setKind] = useState<ConversationKind>("channel");
  const [visibility, setVisibility] =
    useState<ConversationVisibility>("private");
  const [selectedIds, setSelectedIds] = useState<Set<Id<"userProfile">>>(
    new Set(),
  );
  const [memberSearch, setMemberSearch] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const reset = () => {
    setTitle("");
    setThreadTitle("General");
    setKind("channel");
    setVisibility("private");
    setSelectedIds(new Set());
    setMemberSearch("");
    setFormError(null);
  };

  const handleOpenChange = (next: boolean) => {
    if (pending) return;
    if (!next) reset();
    onOpenChange(next);
  };

  const selfId = profile?._id;
  const candidates = (members ?? []).filter(
    (m) =>
      m.status === "active" &&
      m.userProfileId !== selfId &&
      matchesMemberSearch(m, memberSearch),
  );

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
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
    const memberProfileIds = [...selectedIds];
    const outcome = await run(
      async () => {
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
          return {
            kind: "created" as const,
            conversationId: created.conversationId,
            threadId: thread.threadId,
          };
        } catch (threadError) {
          // The conversation exists; tell the user so they can add a thread
          // from the list instead of retrying the whole creation blindly.
          return {
            kind: "failed" as const,
            message: cleanErrorMessage(threadError),
          };
        }
      },
      {
        onError: (error) => setFormError(cleanErrorMessage(error)),
        invalidate: true,
      },
    );
    if (!outcome) return;
    if (outcome.kind === "created") {
      reset();
      onCreated(outcome.conversationId, outcome.threadId);
    } else {
      toast.error(
        `Conversation created, but the first thread failed: ${outcome.message}`,
      );
      handleOpenChange(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      {open ? (
        <SheetContent side="right" medium>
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
              className="grid w-full gap-5 px-6 pb-6"
              onSubmit={(event) => {
                void handleSubmit(event);
              }}
            >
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
                  disabled={pending}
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
                  disabled={pending}
                  required
                />
                <FieldDescription>
                  Threads keep topics separated inside a conversation. You can
                  add more later.
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="new-conversation-kind">Kind</FieldLabel>
                <EnumSelect
                  id="new-conversation-kind"
                  value={kind}
                  onValueChange={setKind}
                  options={KIND_OPTIONS}
                  disabled={pending}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="new-conversation-visibility">
                  Visibility
                </FieldLabel>
                <EnumSelect
                  id="new-conversation-visibility"
                  value={visibility}
                  onValueChange={setVisibility}
                  options={VISIBILITY_OPTIONS}
                  disabled={pending}
                />
                <FieldDescription>
                  {visibility === "org"
                    ? "Organization conversations are visible to every member of the lab."
                    : "Private conversations are visible only to their members and staff."}
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel>Members</FieldLabel>
                <FieldDescription>
                  You are added automatically
                  {selectedIds.size > 0
                    ? ` · ${selectedIds.size} selected`
                    : " · optional"}
                </FieldDescription>
                <ChatSearchInput
                  value={memberSearch}
                  onChange={setMemberSearch}
                  disabled={pending}
                  placeholder="Search active members…"
                  ariaLabel="Search members to add"
                  clearLabel="Clear member search"
                />
                <div className="rounded-xl border border-border">
                  {candidates.length === 0 ? (
                    <p className="px-3 py-4 text-center text-sm text-muted-foreground">
                      {memberSearch.trim()
                        ? "No active members match that search."
                        : "No other active members are available to add right now."}
                    </p>
                  ) : (
                    <ScrollArea className="h-56">
                      <div className="grid gap-1 p-1.5">
                        {candidates.map((m) => {
                          const selected = selectedIds.has(m.userProfileId);
                          return (
                            <button
                              key={m.userProfileId}
                              type="button"
                              aria-pressed={selected}
                              onClick={() =>
                                setSelectedIds((prev) =>
                                  toggleInSet(prev, m.userProfileId),
                                )
                              }
                              className={cn(
                                "flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                                selected
                                  ? "border-primary/50 bg-muted"
                                  : "border-transparent hover:bg-muted/60",
                              )}
                            >
                              <span
                                aria-hidden
                                className={cn(
                                  "flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors",
                                  selected
                                    ? "border-primary bg-primary text-primary-foreground"
                                    : "border-input bg-card",
                                )}
                              >
                                {selected ? (
                                  <Check className="size-3.5" />
                                ) : null}
                              </span>
                              <MemberIdentity member={m} role={m.role} />
                              <span className="shrink-0 text-xs font-medium text-muted-foreground">
                                {formatOrgRole(m.role)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </ScrollArea>
                  )}
                </div>
              </Field>
              {formError ? <FormError message={formError} /> : null}
            </form>
          </ScrollArea>
          <div className="border-t border-border">
            <SheetFooter>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => handleOpenChange(false)}
                  disabled={pending}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  form="new-conversation-form"
                  disabled={pending || !title.trim()}
                >
                  {pending ? <Loader2 className="animate-spin" /> : <Plus />}
                  Create conversation
                </Button>
              </div>
            </SheetFooter>
          </div>
        </SheetContent>
      ) : null}
    </Sheet>
  );
}
