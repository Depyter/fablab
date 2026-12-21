import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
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
  CardTitle,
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
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "./errors";

type WebhookEndpoint = {
  _id: Id<"webhookEndpoints">;
  url: string;
  description: string | null;
  active: boolean;
  events: Array<string>;
  createdAt: number;
};

type WebhookDelivery = {
  _id: string;
  eventId: string;
  eventType: string;
  status: string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  createdAt: number;
};

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function formatWhen(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function DeliveryStatusPill({ status }: { status: string }) {
  if (status === "delivered") return <Badge variant="success">Delivered</Badge>;
  if (status === "failed") return <Badge variant="warning">Failed</Badge>;
  if (status === "deadLetter") {
    return <Badge variant="destructive">Dead letter</Badge>;
  }
  if (status === "pending") return <Badge variant="info">Pending</Badge>;
  return <Badge variant="secondary">{status}</Badge>;
}

function DeliveriesList({
  endpointId,
  endpointLabel,
}: {
  endpointId: Id<"webhookEndpoints">;
  endpointLabel: string;
}) {
  const deliveriesQuery = useQuery(
    convexQuery(api.webhooks.endpoints.listWebhookDeliveries, {
      endpointId,
      limit: 50,
    }),
  );
  const deliveries: Array<WebhookDelivery> = deliveriesQuery.data ?? [];

  return (
    <div className="grid gap-3">
      <h3 className="text-base font-medium tracking-tight">
        Recent deliveries{" "}
        <span className="text-sm font-normal text-muted-foreground">
          to {endpointLabel}
        </span>
      </h3>
      <Card size="sm" className="gap-0 py-0">
        <CardContent className="px-0 py-0">
          {deliveriesQuery.isPending ? (
            <div className="grid gap-3 p-4">
              <Skeleton className="h-11 w-full" />
              <Skeleton className="h-11 w-full" />
            </div>
          ) : deliveriesQuery.isError ? (
            <p className="p-4 text-sm text-destructive">
              {errorMessage(deliveriesQuery.error)}
            </p>
          ) : deliveries.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              No deliveries yet for this endpoint.
            </p>
          ) : (
            <div className="divide-y divide-border/60">
              {deliveries.map((delivery) => (
                <div
                  key={delivery._id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm"
                >
                  <span className="min-w-0 flex-1 basis-48 truncate font-mono text-xs font-medium">
                    {delivery.eventType}
                  </span>
                  <DeliveryStatusPill status={delivery.status} />
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {delivery.attempts}{" "}
                    {delivery.attempts === 1 ? "attempt" : "attempts"}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {formatWhen(delivery.createdAt)}
                  </span>
                  {delivery.lastError ? (
                    <span className="w-full truncate text-xs text-destructive">
                      {delivery.lastError}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function WebhooksSection() {
  const endpointsQuery = useQuery(
    convexQuery(api.webhooks.endpoints.listWebhookEndpoints, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;
  const canView = (roles: Array<string>): boolean =>
    (profileQuery.data?.privileges ?? []).includes("platform.admin") ||
    roles.includes(viewerOrgRole ?? "");
  const canManage = canView(["owner", "admin"]);
  const createEndpoint = useMutation(
    api.webhooks.endpoints.createWebhookEndpoint,
  );
  const updateEndpoint = useMutation(
    api.webhooks.endpoints.updateWebhookEndpoint,
  );
  const rotateSecret = useMutation(api.webhooks.endpoints.rotateWebhookSecret);
  const deleteEndpoint = useMutation(
    api.webhooks.endpoints.deleteWebhookEndpoint,
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [eventsText, setEventsText] = useState("");
  const [secretInput, setSecretInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [secretState, setSecretState] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WebhookEndpoint | null>(
    null,
  );
  const [rotateTarget, setRotateTarget] = useState<WebhookEndpoint | null>(
    null,
  );
  const [selectedEndpointId, setSelectedEndpointId] =
    useState<Id<"webhookEndpoints"> | null>(null);

  const endpoints: Array<WebhookEndpoint> = endpointsQuery.data ?? [];
  const selectedEndpoint = endpoints.find((e) => e._id === selectedEndpointId);

  const resetCreateForm = () => {
    setUrl("");
    setDescription("");
    setEventsText("");
    setSecretInput("");
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const events = eventsText
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    setBusy(true);
    try {
      const result = await createEndpoint({
        url: url.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(events.length > 0 ? { events } : {}),
        ...(secretInput.trim() ? { secret: secretInput.trim() } : {}),
      });
      setCreateOpen(false);
      resetCreateForm();
      setSecretState(result.secret);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleActive = async (endpoint: WebhookEndpoint) => {
    setBusyId(endpoint._id);
    try {
      await updateEndpoint({
        endpointId: endpoint._id,
        active: !endpoint.active,
      });
      toast.success(
        endpoint.active
          ? "Webhook endpoint paused"
          : "Webhook endpoint activated",
      );
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRotate = async (endpoint: WebhookEndpoint) => {
    setBusyId(endpoint._id);
    try {
      const result = await rotateSecret({ endpointId: endpoint._id });
      setSecretState(result.secret);
      setRotateTarget(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget._id);
    try {
      await deleteEndpoint({ endpointId: deleteTarget._id });
      toast.success("Webhook endpoint deleted");
      if (selectedEndpointId === deleteTarget._id) {
        setSelectedEndpointId(null);
      }
      setDeleteTarget(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCopySecret = async () => {
    if (!secretState) return;
    try {
      await navigator.clipboard.writeText(secretState);
      toast.success("Secret copied");
    } catch {
      toast.error("Copy failed — select the secret and copy it manually");
    }
  };

  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid gap-1">
              <CardTitle className="text-lg font-medium tracking-tight">
                Webhooks
              </CardTitle>
              <CardDescription>
                Signed event deliveries to external systems. Secrets are shown
                once — on creation and on rotation — and never again.
              </CardDescription>
            </div>
            {canManage ? (
              <Button
                size="sm"
                onClick={() => {
                  resetCreateForm();
                  setCreateOpen(true);
                }}
              >
                <Plus /> New endpoint
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {endpointsQuery.isPending ? (
            <div className="grid gap-3">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : endpointsQuery.isError ? (
            <p className="text-sm text-destructive">
              {errorMessage(endpointsQuery.error)}
            </p>
          ) : endpoints.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">
              No webhook endpoints yet. Create one to start receiving signed
              organization events.
            </p>
          ) : (
            <div className="divide-y divide-border/60">
              {endpoints.map((endpoint) => {
                const rowBusy = busyId === endpoint._id;
                const isSelected = selectedEndpointId === endpoint._id;
                return (
                  <div key={endpoint._id} className="grid gap-3 py-4">
                    <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
                      <div className="grid min-w-0 flex-1 basis-64 gap-0.5">
                        <span className="truncate font-medium">
                          {hostOf(endpoint.url)}
                        </span>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {endpoint.url}
                        </span>
                        {endpoint.description ? (
                          <span className="truncate text-sm text-muted-foreground">
                            {endpoint.description}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex max-w-full flex-wrap items-center gap-1.5">
                        {endpoint.events.map((event) => (
                          <Badge
                            key={event}
                            variant="outline"
                            className="font-mono text-[11px]"
                          >
                            {event}
                          </Badge>
                        ))}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {canManage ? (
                        <Button
                          size="xs"
                          variant={endpoint.active ? "secondary" : "outline"}
                          aria-pressed={endpoint.active}
                          disabled={rowBusy}
                          onClick={() => void handleToggleActive(endpoint)}
                        >
                          <span
                            className={
                              endpoint.active
                                ? "size-1.5 rounded-full bg-[#1A7F52]"
                                : "size-1.5 rounded-full bg-muted-foreground/60"
                            }
                          />
                          {endpoint.active ? "Active" : "Paused"}
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="outline"
                        aria-pressed={isSelected}
                        onClick={() =>
                          setSelectedEndpointId(
                            isSelected ? null : endpoint._id,
                          )
                        }
                      >
                        Deliveries
                      </Button>
                      {canManage ? (
                        <>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={rowBusy}
                            onClick={() => setRotateTarget(endpoint)}
                          >
                            <KeyRound /> Rotate secret
                          </Button>
                          <Button
                            size="xs"
                            variant="destructive"
                            disabled={rowBusy}
                            onClick={() => setDeleteTarget(endpoint)}
                          >
                            <Trash2 /> Delete
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {selectedEndpoint ? (
        <DeliveriesList
          key={selectedEndpoint._id}
          endpointId={selectedEndpoint._id}
          endpointLabel={hostOf(selectedEndpoint.url)}
        />
      ) : null}

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) resetCreateForm();
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New webhook endpoint</DialogTitle>
            <DialogDescription>
              Deliveries are POSTed with a signature header. Use the shared
              secret to verify them.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="grid gap-4">
            <FieldGroup className="gap-4">
              <Field>
                <FieldLabel htmlFor="wh-url">URL</FieldLabel>
                <Input
                  id="wh-url"
                  type="url"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://example.org/webhooks/fablab"
                />
                <FieldDescription>Must be a public https URL.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="wh-desc">
                  Description (optional)
                </FieldLabel>
                <Input
                  id="wh-desc"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="e.g. Accounting sync"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="wh-events">Events</FieldLabel>
                <Input
                  id="wh-events"
                  value={eventsText}
                  onChange={(event) => setEventsText(event.target.value)}
                  placeholder="booking.created, payment.recorded"
                />
                <FieldDescription>
                  Comma-separated event types, or * for all events. Leave blank
                  for all events.
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="wh-secret">
                  Signing secret (optional)
                </FieldLabel>
                <Input
                  id="wh-secret"
                  type="password"
                  autoComplete="new-password"
                  value={secretInput}
                  onChange={(event) => setSecretInput(event.target.value)}
                  placeholder="Leave blank to generate one"
                />
                <FieldDescription>
                  32–256 characters if you bring your own.
                </FieldDescription>
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setCreateOpen(false);
                  resetCreateForm();
                }}
                disabled={busy}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy || url.trim() === ""}>
                {busy ? "Creating…" : "Create endpoint"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={secretState !== null}
        onOpenChange={(open) => {
          if (!open) setSecretState(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Signing secret</DialogTitle>
            <DialogDescription>
              Copy this secret now and store it on your receiving service. It
              won&apos;t be shown again — rotating later is the only way to see
              a new one.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            readOnly
            value={secretState ?? ""}
            rows={3}
            className="font-mono text-xs break-all"
            aria-label="Webhook signing secret"
            onFocus={(event) => event.currentTarget.select()}
          />
          <DialogFooter>
            <Button variant="outline" onClick={handleCopySecret}>
              <Copy /> Copy secret
            </Button>
            <Button onClick={() => setSecretState(null)}>
              <Check /> Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={rotateTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRotateTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rotate signing secret?</AlertDialogTitle>
            <AlertDialogDescription>
              {rotateTarget
                ? `The current secret for ${hostOf(rotateTarget.url)} stops working immediately. Update your receiving service with the new secret right after rotating, or deliveries will fail signature checks.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyId !== null}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busyId !== null || rotateTarget === null}
              onClick={() => {
                if (rotateTarget) void handleRotate(rotateTarget);
              }}
            >
              Rotate secret
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete webhook endpoint?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? `${hostOf(deleteTarget.url)} will stop receiving events immediately, and its delivery history will be removed. This cannot be undone.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyId !== null}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive/10 text-destructive hover:bg-destructive/20"
              disabled={busyId !== null || deleteTarget === null}
              onClick={() => void handleDelete()}
            >
              Delete endpoint
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
