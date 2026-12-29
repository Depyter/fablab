import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { Hash, Loader2 } from "lucide-react";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage as chatErrorMessage } from "@/components/admin/shared/errors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { ConversationDto } from "./types";

function NewThreadDialogBody({
  open,
  conversation,
  busy,
  setBusy,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  conversation: ConversationDto | null;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onOpenChange: (open: boolean) => void;
  onCreated: (
    conversationId: Id<"commsConversations">,
    threadId: Id<"commsThreads">,
  ) => void;
}) {
  const queryClient = useQueryClient();
  const createThread = useMutation(api.comms.chat.createThread);
  const [title, setTitle] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!conversation) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setFormError("Give the thread a title.");
      return;
    }
    setFormError(null);
    setBusy(true);
    try {
      const created = await createThread({
        conversationId: conversation._id,
        title: trimmed,
      });
      void queryClient.invalidateQueries();
      onCreated(conversation._id, created.threadId);
    } catch (error) {
      const message = chatErrorMessage(error);
      setFormError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>New thread</DialogTitle>
        <DialogDescription>
          {conversation
            ? `Add a topic thread to ${conversation.title}.`
            : "Add a topic thread to this conversation."}
        </DialogDescription>
      </DialogHeader>
      <form
        className="grid gap-5"
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="new-thread-title">Thread title</FieldLabel>
            <Input
              ref={inputRef}
              id="new-thread-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Scheduling, Filament order…"
              maxLength={200}
              disabled={busy}
              required
            />
          </Field>
        </FieldGroup>
        {formError ? (
          <p
            role="alert"
            className="rounded-xl border border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {formError}
          </p>
        ) : null}
        <DialogFooter>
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
            disabled={busy || !conversation || !title.trim()}
          >
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <Hash aria-hidden="true" />
            )}
            Create thread
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

export function NewThreadDialog({
  open,
  onOpenChange,
  conversation,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversation: ConversationDto | null;
  onCreated: (
    conversationId: Id<"commsConversations">,
    threadId: Id<"commsThreads">,
  ) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);
  const [sessionKey, setSessionKey] = useState(0);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setSessionKey((k) => k + 1);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent>
        <NewThreadDialogBody
          key={`${sessionKey}:${conversation?._id ?? "none"}`}
          open={open}
          conversation={conversation}
          busy={busy}
          setBusy={setBusy}
          onOpenChange={onOpenChange}
          onCreated={onCreated}
        />
      </DialogContent>
    </Dialog>
  );
}
