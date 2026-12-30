import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Pencil, Plus } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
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

type TemplateRow = FunctionReturnType<
  typeof api.notify.templates.listNotificationTemplates
>[number];

type TemplateChannel = TemplateRow["channel"];

// Keys the backend accepts (mirrors the built-in defaults in
// convex/notify/templateData.ts) and the placeholders each key may use.
const TEMPLATE_KEYS: ReadonlyArray<{ key: string; variables: Array<string> }> =
  [
    {
      key: "booking.created",
      variables: ["bookingTitle", "participantName", "totalCents", "kind"],
    },
    {
      key: "booking.statusChanged",
      variables: ["bookingTitle", "participantName", "from", "to"],
    },
    {
      key: "booking.cancelled",
      variables: ["bookingTitle", "participantName"],
    },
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

const DEFAULT_TEMPLATE_KEY = TEMPLATE_KEYS[0]?.key ?? "booking.created";
const TEMPLATE_KEY_VALUES: ReadonlyArray<string> = TEMPLATE_KEYS.map(
  (template) => template.key,
);

const TEMPLATE_CHANNEL_OPTIONS: ReadonlyArray<{
  value: TemplateChannel;
  label: string;
}> = [
  { value: "email", label: "Email" },
  { value: "inApp", label: "In-app" },
];

const TEMPLATE_CHANNEL_VALUES: ReadonlyArray<TemplateChannel> =
  TEMPLATE_CHANNEL_OPTIONS.map((option) => option.value);

function TemplateDialog({
  editing,
  onClose,
}: {
  editing: TemplateRow | null;
  onClose: () => void;
}) {
  const upsertTemplate = useMutation(
    api.notify.templates.upsertNotificationTemplate,
  );
  const [key, setKey] = useState(() => editing?.key ?? DEFAULT_TEMPLATE_KEY);
  const [channel, setChannel] = useState<TemplateChannel>(
    editing?.channel ?? "email",
  );
  const [subject, setSubject] = useState(editing?.subjectTemplate ?? "");
  const [body, setBody] = useState(editing?.bodyTemplate ?? "");
  const [busy, setBusy] = useState(false);

  const selectedVariables =
    TEMPLATE_KEYS.find((template) => template.key === key)?.variables ?? [];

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
      onClose();
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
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
                onValueChange={(value) =>
                  setKey(
                    parseSelectValue(
                      value,
                      TEMPLATE_KEY_VALUES,
                      DEFAULT_TEMPLATE_KEY,
                    ),
                  )
                }
                disabled={editing !== null}
              >
                <SelectTrigger id="tpl-key">
                  <SelectValue placeholder="Pick an event" />
                </SelectTrigger>
                <SelectContent>
                  {TEMPLATE_KEYS.map((template) => (
                    <SelectItem key={template.key} value={template.key}>
                      <span className="font-mono text-xs">{template.key}</span>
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
                  setChannel(
                    parseSelectValue(value, TEMPLATE_CHANNEL_VALUES, "email"),
                  )
                }
                disabled={editing !== null}
              >
                <SelectTrigger id="tpl-channel">
                  <SelectValue placeholder="Pick a channel" />
                </SelectTrigger>
                <SelectContent>
                  {TEMPLATE_CHANNEL_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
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
                ? `Placeholders for ${key}: ${selectedVariables.map((variable) => `{{${variable}}}`).join(", ")}`
                : "No placeholders are defined for this key."}
            </FieldDescription>
          </Field>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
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
  );
}

export function TemplatesSection() {
  const templatesQuery = useQuery(
    convexQuery(api.notify.templates.listNotificationTemplates, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const canManage = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const archiveTemplate = useMutation(
    api.notify.templates.archiveNotificationTemplate,
  );

  const [dialog, setDialog] = useState<{ editing: TemplateRow | null } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<TemplateRow | null>(null);

  const templates: Array<TemplateRow> = templatesQuery.data ?? [];

  const openCreate = () => setDialog({ editing: null });
  const openEdit = (template: TemplateRow) => setDialog({ editing: template });

  const handleArchive = async () => {
    if (!archiveTarget) return;
    setBusy(true);
    try {
      await archiveTemplate({ templateId: archiveTarget._id });
      toast.success("Template archived — the built-in default applies again");
      setArchiveTarget(null);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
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
            message={cleanErrorMessage(templatesQuery.error)}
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
              <div
                key={template._id}
                className="flex flex-wrap items-center gap-x-3 gap-y-2.5 py-3.5"
              >
                <div className="grid min-w-0 flex-1 basis-56 gap-0.5">
                  {canManage ? (
                    <button
                      type="button"
                      onClick={() => openEdit(template)}
                      className="w-fit cursor-pointer text-left font-mono text-xs font-medium break-all hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:text-sm"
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
                      onClick={() => openEdit(template)}
                    >
                      <Pencil aria-hidden="true" /> Edit
                    </Button>
                    {template.status === "active" ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={busy}
                        onClick={() => setArchiveTarget(template)}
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

      {dialog ? (
        <TemplateDialog
          key={dialog.editing?._id ?? "new"}
          editing={dialog.editing}
          onClose={() => setDialog(null)}
        />
      ) : null}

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
