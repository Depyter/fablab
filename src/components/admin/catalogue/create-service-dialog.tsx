import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, parsePesosToCents, parsePositiveInt } from "./format";

type PriceKind = "flat" | "time";
type Visibility = "public" | "unlisted" | "private";
type TimeUnit = "minute" | "hour" | "day";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const inputClass = "w-full";

export function CreateServiceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const createPriceBookWithItem = useConvexMutation(
    api.catalog.priceBooks.createPriceBookWithItem,
  );
  const createEventType = useConvexMutation(
    api.events.eventTypes.createEventType,
  );

  const [submitting, setSubmitting] = React.useState(false);
  const [name, setName] = React.useState("");
  const [slug, setSlug] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [timeZone, setTimeZone] = React.useState("Asia/Manila");
  const [durationMinutes, setDurationMinutes] = React.useState("60");
  const [capacity, setCapacity] = React.useState("12");
  const [visibility, setVisibility] = React.useState<Visibility>("public");
  const [kind, setKind] = React.useState<PriceKind>("flat");
  const [amountPesos, setAmountPesos] = React.useState("");
  const [setupFeePesos, setSetupFeePesos] = React.useState("");
  const [timeRatePesos, setTimeRatePesos] = React.useState("");
  const [unitName, setUnitName] = React.useState<TimeUnit>("hour");

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.error("Name is required");
      return;
    }
    if (!description.trim()) {
      toast.error("Description is required");
      return;
    }
    const duration = parsePositiveInt(durationMinutes);
    if (duration === null) {
      toast.error("Duration must be a positive whole number of minutes");
      return;
    }
    const cap = parsePositiveInt(capacity);
    if (cap === null) {
      toast.error("Capacity must be a positive whole number");
      return;
    }
    const amountCents = kind === "flat" ? parsePesosToCents(amountPesos) : null;
    const setupFeeCents =
      kind === "time" ? parsePesosToCents(setupFeePesos) : null;
    const timeRateCents =
      kind === "time" ? parsePesosToCents(timeRatePesos) : null;
    if (kind === "flat" && amountCents === null) {
      toast.error("Enter a valid flat amount in pesos");
      return;
    }
    if (kind === "time" && (setupFeeCents === null || timeRateCents === null)) {
      toast.error("Enter valid setup fee and time rate in pesos");
      return;
    }

    const resolvedSlug = slug.trim() ? slugify(slug) : slugify(trimmedName);
    setSubmitting(true);
    try {
      const itemId = resolvedSlug || `service-${Date.now().toString(36)}`;
      const { priceBookId } = await createPriceBookWithItem({
        name: `${trimmedName} price book`,
        currency: "PHP",
        items: [
          kind === "flat"
            ? {
                itemId,
                kind: "flat" as const,
                amountCents: amountCents ?? 0,
              }
            : {
                itemId,
                kind: "time" as const,
                setupFeeCents: setupFeeCents ?? 0,
                timeRateCents: timeRateCents ?? 0,
                unitName,
              },
        ],
      });
      await createEventType({
        name: trimmedName,
        slug: slug.trim() ? resolvedSlug : undefined,
        description: description.trim(),
        timeZone: timeZone.trim() || "Asia/Manila",
        durationMinutes: duration,
        capacity: cap,
        visibility,
        priceBookId,
      });
      toast.success("Service created", {
        description: trimmedName,
      });
      void queryClient.invalidateQueries();
      setName("");
      setSlug("");
      setDescription("");
      setAmountPesos("");
      setSetupFeePesos("");
      setTimeRatePesos("");
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New service</DialogTitle>
          <DialogDescription>
            Creates a price book with one price item, then the service linked to
            it. Images are not supported in this version yet.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="grid gap-4">
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="service-name">Name</FieldLabel>
              <Input
                id="service-name"
                className={inputClass}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Intro to laser cutting"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="service-slug">Slug (optional)</FieldLabel>
              <Input
                id="service-slug"
                className={inputClass}
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                placeholder="Auto-generated from name"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="service-description">Description</FieldLabel>
              <Textarea
                id="service-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What participants get and make…"
              />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="service-duration">
                  Duration (minutes)
                </FieldLabel>
                <Input
                  id="service-duration"
                  inputMode="numeric"
                  value={durationMinutes}
                  onChange={(event) => setDurationMinutes(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="service-capacity">Capacity</FieldLabel>
                <Input
                  id="service-capacity"
                  inputMode="numeric"
                  value={capacity}
                  onChange={(event) => setCapacity(event.target.value)}
                />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="service-timezone">Time zone</FieldLabel>
                <Input
                  id="service-timezone"
                  className={inputClass}
                  value={timeZone}
                  onChange={(event) => setTimeZone(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="service-visibility">Visibility</FieldLabel>
                <Select
                  value={visibility}
                  onValueChange={(value) => setVisibility(value as Visibility)}
                >
                  <SelectTrigger id="service-visibility" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="public">Public</SelectItem>
                    <SelectItem value="unlisted">Unlisted</SelectItem>
                    <SelectItem value="private">Private</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="service-kind">Price kind</FieldLabel>
              <Select
                value={kind}
                onValueChange={(value) => setKind(value as PriceKind)}
              >
                <SelectTrigger id="service-kind" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="flat">Flat (workshop)</SelectItem>
                  <SelectItem value="time">Time-based (fabrication)</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {kind === "flat" ? (
              <Field>
                <FieldLabel htmlFor="service-amount">Amount (₱)</FieldLabel>
                <Input
                  id="service-amount"
                  inputMode="decimal"
                  value={amountPesos}
                  onChange={(event) => setAmountPesos(event.target.value)}
                  placeholder="500.00"
                />
              </Field>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel htmlFor="service-setup">
                      Setup fee (₱)
                    </FieldLabel>
                    <Input
                      id="service-setup"
                      inputMode="decimal"
                      value={setupFeePesos}
                      onChange={(event) => setSetupFeePesos(event.target.value)}
                      placeholder="100.00"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="service-rate">Rate (₱)</FieldLabel>
                    <Input
                      id="service-rate"
                      inputMode="decimal"
                      value={timeRatePesos}
                      onChange={(event) => setTimeRatePesos(event.target.value)}
                      placeholder="250.00"
                    />
                  </Field>
                </div>
                <Field>
                  <FieldLabel htmlFor="service-unit">Rate per</FieldLabel>
                  <Select
                    value={unitName}
                    onValueChange={(value) => setUnitName(value as TimeUnit)}
                  >
                    <SelectTrigger id="service-unit" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="minute">Minute</SelectItem>
                      <SelectItem value="hour">Hour</SelectItem>
                      <SelectItem value="day">Day</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              </>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? "Creating…" : "Create service"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
