import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { Megaphone } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/admin/shared/states";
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
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "./errors";

type UpcomingOccurrence = {
  _id: Id<"occurrences">;
  eventTypeName: string;
  startsAt: number;
  endsAt: number;
  registeredCount: number;
  capacity: number;
  status: string;
};

function formatWhen(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function AnnouncementsSection() {
  const occurrencesQuery = useQuery(
    convexQuery(api.events.occurrences.listUpcomingOccurrences, {
      limit: 50,
    }),
  );
  const sendAnnouncement = useMutation(
    api.notify.announcements.sendAnnouncement,
  );

  const [occurrenceId, setOccurrenceId] = useState<string>("");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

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
        `Announcement queued for ${result.recipientCount} recipient${result.recipientCount === 1 ? "" : "s"}`,
      );
      setTitle("");
      setMessage("");
      setConfirmOpen(false);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (occurrencesQuery.isPending) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Announcements
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-24 w-full" />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  if (occurrencesQuery.isError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Announcements
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <ErrorState
              title="Couldn’t load upcoming occurrences"
              message={errorMessage(occurrencesQuery.error)}
              onRetry={() => void occurrencesQuery.refetch()}
            />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="text-lg font-semibold tracking-tight">
            Announcements
          </h2>
        </CardTitle>
        <CardDescription>
          Message everyone registered for an upcoming occurrence (excluding
          members who opted out).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <FieldGroup className="gap-5">
          {occurrences.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No upcoming occurrences to announce to right now.
            </p>
          ) : (
            <>
              <FieldGroup className="gap-4">
                <Field>
                  <FieldLabel htmlFor="ann-occurrence">Occurrence</FieldLabel>
                  <Select value={occurrenceId} onValueChange={setOccurrenceId}>
                    <SelectTrigger id="ann-occurrence" className="w-full">
                      <SelectValue placeholder="Pick an upcoming occurrence" />
                    </SelectTrigger>
                    <SelectContent>
                      {occurrences.map((occurrence) => (
                        <SelectItem key={occurrence._id} value={occurrence._id}>
                          {occurrence.eventTypeName} ·{" "}
                          {formatWhen(occurrence.startsAt)} ·{" "}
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
                  <Button className="w-full sm:w-auto" disabled={!canSend}>
                    <Megaphone aria-hidden="true" /> Send announcement
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Send this announcement?</AlertDialogTitle>
                    <AlertDialogDescription>
                      {selected
                        ? `“${title.trim()}” will be emailed to registered participants of ${selected.eventTypeName} on ${formatWhen(selected.startsAt)}, except anyone who opted out of announcements.`
                        : null}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={busy}>
                      Cancel
                    </AlertDialogCancel>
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
      </CardContent>
    </Card>
  );
}
