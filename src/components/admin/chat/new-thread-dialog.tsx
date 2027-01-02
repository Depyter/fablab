import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useMutation } from "convex/react";
import { Hash, Loader2 } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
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
import { FormError } from "./member-picker";
import type { ConversationDto } from "./types";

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
  const { pending, run } = useAdminAction();
  const createThread = useMutation(api.comms.mutations.createThread);
  const [title, setTitle] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    if (pending) return;
    if (!next) {
      setTitle("");
      setFormError(null);
    }
    onOpenChange(next);
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!conversation) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setFormError("Give the thread a title.");
      return;
    }
    setFormError(null);
    const created = await run(
      () => createThread({ conversationId: conversation._id, title: trimmed }),
      {
        onError: (error) => setFormError(cleanErrorMessage(error)),
        invalidate: true,
      },
    );
    if (!created) return;
    setTitle("");
    onCreated(conversation._id, created.threadId);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {open ? (
        <DialogContent>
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
                  id="new-thread-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Scheduling, Filament order…"
                  maxLength={200}
                  disabled={pending}
                  autoFocus
                  required
                />
              </Field>
            </FieldGroup>
            {formError ? <FormError message={formError} /> : null}
            <DialogFooter>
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
                disabled={pending || !conversation || !title.trim()}
              >
                {pending ? <Loader2 className="animate-spin" /> : <Hash />}
                Create thread
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
