import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { Pencil, Plus } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage as errorMessage } from "@/components/admin/shared/errors";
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
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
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

type TemplateChannel = "email" | "inApp";

type TemplateRow = {
  _id: Id<"notificationTemplates">;
  key: string;
  channel: TemplateChannel;
  subjectTemplate: string;
  bodyTemplate: string;
  status: "active" | "archived";
};

// Keys the backend accepts (mirrors the built-in defaults in
// convex/notify/templateData.ts) and the placeholders each key may use.
const TEMPLATE_KEYS: Array<{ key: string; variables: Array<string> }> = [
  {
    key: "booking.created",
    variables: ["bookingTitle", "participantName", "totalCents", "kind"],
  },
  {
    key: "booking.statusChanged",
    variables: ["bookingTitle", "participantName", "from", "to"],
  },
  { key: "booking.cancelled", variables: ["bookingTitle", "participantName"] },
  { key: "booking.rescheduled", variables: ["title", "startsAt", "endsAt"] },
  {
    key: "occurrence.rescheduled",
    variables: ["eventTypeName", "startsAt", "endsAt"],
  },
  { key: "occurrence.cancelled", variables: ["eventTypeName", "startsAt"] },
  {
    key: "payment.recorded",
    variables: [
      "bookingTitle",
      "participantName",
      "amountCents",
      "reference",
      "verified",
    ],
  },
  {
    key: "payment.submitted",
    variables: [
      "bookingTitle",
      "participantName",
      "amountCents",
      "reference",
      "verified",
    ],
  },
  {
    key: "payment.refunded",
    variables: ["bookingTitle", "participantName", "amountCents"],
  },
  {
    key: "reminder.upcoming",
    variables: ["bookingTitle", "participantName", "startsAt"],
  },
  { key: "announcement.generic", variables: ["title", "message"] },
];

export function TemplatesSection() {
  const templatesQuery = useQuery(
    convexQuery(api.notify.templates.listNotificationTemplates, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;
  const canView = (roles: Array<string>): boolean =>
    (profileQuery.data?.privileges ?? []).includes("platform.admin") ||
    roles.includes(viewerOrgRole ?? "");
  const canManage = canView(["owner", "admin"]);
  const upsertTemplate = useMutation(
    api.notify.templates.upsertNotificationTemplate,
  );
  const archiveTemplate = useMutation(
    api.notify.templates.archiveNotificationTemplate,
  );

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<TemplateRow | null>(null);
  const [key, setKey] = useState(TEMPLATE_KEYS[0]?.key ?? "booking.created");
  const [channel, setChannel] = useState<TemplateChannel>("email");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<TemplateRow | null>(null);

  const templates: Array<TemplateRow> = templatesQuery.data ?? [];
  const selectedVariables =
    TEMPLATE_KEYS.find((t) => t.key === key)?.variables ?? [];

  const openCreate = () => {
    setEditing(null);
    setKey(TEMPLATE_KEYS[0]?.key ?? "booking.created");
    setChannel("email");
    setSubject("");
    setBody("");
    setDialogOpen(true);
  };

  const openEdit = (template: TemplateRow) => {
    setEditing(template);
    setKey(template.key);
    setChannel(template.channel);
    setSubject(template.subjectTemplate);
    setBody(template.bodyTemplate);
    setDialogOpen(true);
  };

  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    try {
      await upsertTemplate({
        key,
        channel,
        subjectTemplate: subject,
        bodyTemplate: body,
      });
      toast.success(editing ? "Template updated" : "Template saved");
      setDialogOpen(false);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleArchive = async () => {
    if (!archiveTarget) return;
    setBusy(true);
    try {
      await archiveTemplate({ templateId: archiveTarget._id });
      toast.success("Template archived — the built-in default applies again");
      setArchiveTarget(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1">
            <h2 className="text-lg font-semibold tracking-tight">
              Notification templates
            </h2>
            <CardDescription>
              Custom overrides per event and channel. Templates you archive fall
              back to the built-in default.
              {!canManage
                ? " Only owners and admins can change templates."
                : ""}
            </CardDescription>
          </div>
          {canManage ? (
            <Button size="sm" onClick={openCreate}>
              <Plus aria-hidden="true" /> New template
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {templatesQuery.isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : templatesQuery.isError ? (
          <ErrorState
            title="Couldn’t load templates"
            message={errorMessage(templatesQuery.error)}
            onRetry={() => void templatesQuery.refetch()}
          />
        ) : templates.length === 0 ? (
          <p className="py-1 text-sm text-muted-foreground">
            No custom templates yet — built-in defaults are used for every
            notification until you save an override.
          </p>
        ) : (
          <div className="divide-y divide-border/60">
            {templates.map((template) => (
              // biome-ignore lint/a11y/noStaticElementInteractions: Row click is a pointer enhancement; the template key <button> below is the keyboard path.
              // biome-ignore lint/a11y/useKeyWithClickEvents: Row click is a pointer enhancement; the template key <button> below is the keyboard path.
              <div
                key={template._id}
                onClick={canManage ? () => openEdit(template) : undefined}
                className={
                  canManage
                    ? "flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-2.5 py-3.5 transition-colors hover:bg-muted/50"
                    : "flex flex-wrap items-center gap-x-3 gap-y-2.5 py-3.5"
                }
              >
                <div className="grid min-w-0 flex-1 basis-56 gap-0.5">
                  {canManage ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        openEdit(template);
                      }}
                      className="cursor-pointer text-left font-mono text-xs font-medium break-all sm:text-sm"
                    >
                      {template.key}
                    </button>
                  ) : (
                    <span className="font-mono text-xs font-medium break-all sm:text-sm">
                      {template.key}
                    </span>
                  )}
                  <span
                    className="truncate text-xs text-muted-foreground"
                    title={template.subjectTemplate}
                  >
                    {template.subjectTemplate}
                  </span>
                </div>
                <Badge variant="outline">{template.channel}</Badge>
                {template.status === "active" ? (
                  <Badge variant="outline">Active</Badge>
                ) : (
                  <Badge variant="secondary">Archived</Badge>
                )}
                {canManage ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={(event) => {
                        event.stopPropagation();
                        openEdit(template);
                      }}
                    >
                      <Pencil aria-hidden="true" /> Edit
                    </Button>
                    {template.status === "active" ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          setArchiveTarget(template);
                        }}
                      >
                        Archive
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editing ? "Edit template" : "New template"}
            </DialogTitle>
            <DialogDescription>
              Saving creates an override for this event key and channel in this
              organization.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              void handleSave(event);
            }}
            className="grid gap-4"
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="tpl-key">Event key</FieldLabel>
                <Select
                  value={key}
                  onValueChange={setKey}
                  disabled={editing !== null}
                >
                  <SelectTrigger id="tpl-key">
                    <SelectValue placeholder="Pick an event" />
                  </SelectTrigger>
                  <SelectContent>
                    {TEMPLATE_KEYS.map((t) => (
                      <SelectItem key={t.key} value={t.key}>
                        <span className="font-mono text-xs">{t.key}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="tpl-channel">Channel</FieldLabel>
                <Select
                  value={channel}
                  onValueChange={(value) =>
                    setChannel(value as TemplateChannel)
                  }
                  disabled={editing !== null}
                >
                  <SelectTrigger id="tpl-channel">
                    <SelectValue placeholder="Pick a channel" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="email">Email</SelectItem>
                    <SelectItem value="inApp">In-app</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </FieldGroup>
            <Field>
              <FieldLabel htmlFor="tpl-subject">Subject</FieldLabel>
              <Input
                id="tpl-subject"
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                placeholder="Booking received: {{bookingTitle}}"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="tpl-body">Body</FieldLabel>
              <Textarea
                id="tpl-body"
                value={body}
                onChange={(event) => setBody(event.target.value)}
                placeholder="Hello {{participantName}}, …"
                rows={5}
              />
              <FieldDescription>
                {selectedVariables.length > 0
                  ? `Placeholders for ${key}: ${selectedVariables.map((v) => `{{${v}}}`).join(", ")}`
                  : "No placeholders are defined for this key."}
              </FieldDescription>
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDialogOpen(false)}
                disabled={busy}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={busy || subject.trim() === "" || body.trim() === ""}
              >
                {busy ? "Saving…" : "Save template"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={archiveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Archive template {archiveTarget?.key}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Notifications for this event will fall back to the built-in
              default template. You can save a new override any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy || archiveTarget === null}
              onClick={() => void handleArchive()}
            >
              Archive template
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
