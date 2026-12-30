import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Megaphone } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { formatShortDateTime, plural } from "@/components/admin/shared/format";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SettingsQueryCard } from "./settings-card";

type UpcomingOccurrence = FunctionReturnType<
  typeof api.events.occurrences.listUpcomingOccurrences
>[number];

export function AnnouncementsSection() {
  const occurrencesQuery = useQuery(
    convexQuery(api.events.occurrences.listUpcomingOccurrences, {
      limit: 50,
    }),
  );
  const organizationQuery = useQuery(
    convexQuery(api.identity.organizations.getOrganization, {}),
  );
  const sendAnnouncement = useMutation(
    api.notify.announcements.sendAnnouncement,
  );

  const [occurrenceId, setOccurrenceId] = useState<string>("");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const timeZone = organizationQuery.data?.timeZone;
  const occurrences: Array<UpcomingOccurrence> = occurrencesQuery.data ?? [];
  const selected = occurrences.find((o) => o._id === occurrenceId);
  const canSend =
    !busy &&
    selected !== undefined &&
    title.trim() !== "" &&
    message.trim() !== "";

  const handleSend = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const result = await sendAnnouncement({
        occurrenceId: selected._id,
        title: title.trim(),
        message: message.trim(),
      });
      toast.success(
        `Announcement queued for ${plural(result.recipientCount, "recipient")}`,
      );
      setTitle("");
      setMessage("");
      setConfirmOpen(false);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsQueryCard
      title="Announcements"
      description="Message everyone registered for an upcoming occurrence (excluding members who opted out)."
      isPending={occurrencesQuery.isPending}
      isError={occurrencesQuery.isError}
      error={occurrencesQuery.error}
      errorTitle="Couldn’t load upcoming occurrences"
      onRetry={() => void occurrencesQuery.refetch()}
      skeletonRows={3}
    >
      <FieldGroup>
        {occurrences.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No upcoming occurrences to announce to right now.
          </p>
        ) : (
          <>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="ann-occurrence">Occurrence</FieldLabel>
                <Select value={occurrenceId} onValueChange={setOccurrenceId}>
                  <SelectTrigger id="ann-occurrence">
                    <SelectValue placeholder="Pick an upcoming occurrence" />
                  </SelectTrigger>
                  <SelectContent>
                    {occurrences.map((occurrence) => (
                      <SelectItem key={occurrence._id} value={occurrence._id}>
                        {occurrence.eventTypeName} ·{" "}
                        {formatShortDateTime(occurrence.startsAt, timeZone)} ·{" "}
                        {occurrence.registeredCount}/{occurrence.capacity}{" "}
                        registered
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="ann-title">Title</FieldLabel>
                <Input
                  id="ann-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="e.g. Room change for Saturday's session"
                  maxLength={200}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="ann-message">Message</FieldLabel>
                <Textarea
                  id="ann-message"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  placeholder="What should participants know?"
                  rows={4}
                  maxLength={4000}
                />
              </Field>
            </FieldGroup>
            <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
              <AlertDialogTrigger asChild>
                <Button disabled={!canSend}>
                  <Megaphone aria-hidden="true" /> Send announcement
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Send this announcement?</AlertDialogTitle>
                  <AlertDialogDescription>
                    {selected
                      ? `“${title.trim()}” will be emailed to registered participants of ${selected.eventTypeName} on ${formatShortDateTime(selected.startsAt, timeZone)}, except anyone who opted out of announcements.`
                      : null}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={!canSend}
                    onClick={() => void handleSend()}
                  >
                    {busy ? "Sending…" : "Send announcement"}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        )}
      </FieldGroup>
    </SettingsQueryCard>
  );
}
