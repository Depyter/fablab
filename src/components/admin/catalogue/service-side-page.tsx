// Service side page: full-height sheet for creating a service, viewing
// its details, and editing it in place (mirrors the booking peek on
// Today). Pricing is read-only here — price books are versioned and
// managed from the Price books tab; edits save via updateEventType.
import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import type { FunctionReturnType } from "convex/server";
import { Pencil } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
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
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import {
  basePriceItem,
  formatMinutes,
  itemPriceLabel,
  parsePesosToCents,
  parsePositiveInt,
} from "./format";

export type PriceBookRow = FunctionReturnType<
  typeof api.catalog.priceBooks.listPriceBooks
>[number];

export type PriceItemRow = PriceBookRow["items"][number];

export type EventTypeRow = FunctionReturnType<
  typeof api.events.eventTypes.listEventTypes
>[number];

const VISIBILITY_OPTIONS = ["public", "unlisted", "private"] as const;
type Visibility = (typeof VISIBILITY_OPTIONS)[number];

const PRICE_KIND_OPTIONS = ["flat", "time"] as const;
type PriceKind = (typeof PRICE_KIND_OPTIONS)[number];

const TIME_UNIT_OPTIONS = ["minute", "hour", "day"] as const;
type TimeUnit = (typeof TIME_UNIT_OPTIONS)[number];

type NewPriceItem =
  | { itemId: string; kind: "flat"; amountCents: number }
  | {
      itemId: string;
      kind: "time";
      setupFeeCents: number;
      timeRateCents: number;
      unitName: TimeUnit;
    };

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function priceSummary(book: PriceBookRow | undefined): string {
  if (!book) return "No price book";
  const base = basePriceItem(book);
  if (!base) return "No price items";
  const label = itemPriceLabel(base, book.currency);
  return base.kind === "flat" ? `${label} flat` : label;
}

function visibilityLabel(service: EventTypeRow): string {
  const base =
    service.visibility.charAt(0).toUpperCase() + service.visibility.slice(1);
  return service.availability === "unavailable"
    ? `${base} · Unavailable`
    : base;
}

function ServiceDetails({
  service,
  book,
  onEdit,
}: {
  service: EventTypeRow;
  book: PriceBookRow | undefined;
  onEdit: () => void;
}) {
  return (
    <div className="grid gap-5">
      <div>
        <Button onClick={onEdit}>
          <Pencil aria-hidden="true" />
          Edit service
        </Button>
      </div>
      <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
        <DetailItem label="Slug" value={service.slug} />
        <DetailItem label="Visibility" value={visibilityLabel(service)} />
        <DetailItem label="Capacity" value={service.capacity} />
        <DetailItem
          label="Duration"
          value={formatMinutes(service.durationMinutes)}
        />
        {service.recurrenceFreq ? (
          <DetailItem label="Recurrence" value={service.recurrenceFreq} />
        ) : null}
        {service.timeZone ? (
          <DetailItem label="Time zone" value={service.timeZone} />
        ) : null}
        <DetailItem
          label="Price book"
          value={book ? `${book.name} (${book.status})` : "None linked"}
        />
        <DetailItem label="Pricing" value={priceSummary(book)} />
        <DetailItem
          label="Description"
          className="sm:col-span-2"
          value={
            <span className="font-normal text-muted-foreground">
              {service.description || "—"}
            </span>
          }
        />
      </dl>
      {book && book.items.length > 0 ? (
        <div className="grid gap-2 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">Price items</h3>
          <ul className="grid gap-1.5">
            {book.items.map((item) => (
              <li
                key={`${item.itemId}-${item.variantName ?? "base"}`}
                className="flex flex-wrap items-center gap-2 text-sm"
              >
                <span className="font-medium">{item.itemId}</span>
                {item.variantName ? (
                  <Badge variant="secondary">{item.variantName}</Badge>
                ) : null}
                <span className="text-muted-foreground">
                  {itemPriceLabel(item, book.currency)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Last-resort time zone for new/edited services. Preferences, in order:
 * the service's own zone, then the organization zone threaded in via
 * `orgTimeZone`. "Asia/Manila" is used only when neither is available
 * (a caller with no organization context) — it must not silently override
 * an organization's configured zone.
 */
const FALLBACK_SERVICE_TIME_ZONE = "Asia/Manila";

function ServiceForm({
  service,
  book,
  orgTimeZone,
  onDone,
  onCancel,
}: {
  service: EventTypeRow | null;
  book: PriceBookRow | undefined;
  /** Organization IANA zone from the caller, when available. */
  orgTimeZone?: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const defaultTimeZone = orgTimeZone?.trim()
    ? orgTimeZone.trim()
    : FALLBACK_SERVICE_TIME_ZONE;
  const queryClient = useQueryClient();
  const createPriceBookWithItem = useConvexMutation(
    api.catalog.priceBooks.createPriceBookWithItem,
  );
  const createEventType = useConvexMutation(
    api.events.eventTypes.createEventType,
  );
  const updateEventType = useConvexMutation(
    api.events.eventTypes.updateEventType,
  );
  const isEdit = service !== null;

  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState(service?.name ?? "");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState(service?.description ?? "");
  // `null` means the user hasn't edited the field, so it follows the
  // resolved default (allowing a late-loading org timezone to apply).
  const [timeZoneOverride, setTimeZoneOverride] = useState<string | null>(
    service?.timeZone ?? null,
  );
  const timeZone = timeZoneOverride ?? defaultTimeZone;
  const [durationMinutes, setDurationMinutes] = useState(
    service ? String(service.durationMinutes) : "60",
  );
  const [capacity, setCapacity] = useState(
    service ? String(service.capacity) : "12",
  );
  const [visibility, setVisibility] = useState<Visibility>(
    service?.visibility ?? "public",
  );
  const [kind, setKind] = useState<PriceKind>("flat");
  const [amountPesos, setAmountPesos] = useState("");
  const [setupFeePesos, setSetupFeePesos] = useState("");
  const [timeRatePesos, setTimeRatePesos] = useState("");
  const [unitName, setUnitName] = useState<TimeUnit>("hour");

  async function saveEdit(input: {
    trimmedName: string;
    descriptionText: string;
    duration: number;
    capacity: number;
  }) {
    if (!service) return;
    setSubmitting(true);
    try {
      await updateEventType({
        eventTypeId: service._id,
        name: input.trimmedName,
        description: input.descriptionText,
        timeZone: timeZone.trim() || defaultTimeZone,
        durationMinutes: input.duration,
        capacity: input.capacity,
        visibility,
      });
      toast.success("Service updated", { description: input.trimmedName });
      void queryClient.invalidateQueries();
      onDone();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  async function saveCreate(input: {
    trimmedName: string;
    descriptionText: string;
    duration: number;
    capacity: number;
    resolvedSlug: string;
    sendSlug: boolean;
    priceItem: NewPriceItem;
  }) {
    setSubmitting(true);
    try {
      const { priceBookId } = await createPriceBookWithItem({
        name: `${input.trimmedName} price book`,
        currency: "PHP",
        items: [input.priceItem],
      });
      await createEventType({
        name: input.trimmedName,
        slug: input.sendSlug ? input.resolvedSlug : undefined,
        description: input.descriptionText,
        timeZone: timeZone.trim() || defaultTimeZone,
        durationMinutes: input.duration,
        capacity: input.capacity,
        visibility,
        priceBookId,
      });
      toast.success("Service created", {
        description: input.trimmedName,
      });
      void queryClient.invalidateQueries();
      setName("");
      setSlug("");
      setDescription("");
      setAmountPesos("");
      setSetupFeePesos("");
      setTimeRatePesos("");
      onDone();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.error("Name is required");
      return;
    }
    const descriptionText = description.trim();
    if (!descriptionText) {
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

    if (isEdit) {
      await saveEdit({
        trimmedName,
        descriptionText,
        duration,
        capacity: cap,
      });
      return;
    }

    const resolvedSlug = slug.trim() ? slugify(slug) : slugify(trimmedName);
    const itemId = resolvedSlug || `service-${Date.now().toString(36)}`;
    let priceItem: NewPriceItem;
    if (kind === "flat") {
      const amountCents = parsePesosToCents(amountPesos);
      if (amountCents === null) {
        toast.error("Enter a valid flat amount in pesos");
        return;
      }
      priceItem = { itemId, kind: "flat", amountCents };
    } else {
      const setupFeeCents = parsePesosToCents(setupFeePesos);
      const timeRateCents = parsePesosToCents(timeRatePesos);
      if (setupFeeCents === null || timeRateCents === null) {
        toast.error("Enter valid setup fee and time rate in pesos");
        return;
      }
      priceItem = {
        itemId,
        kind: "time",
        setupFeeCents,
        timeRateCents,
        unitName,
      };
    }

    await saveCreate({
      trimmedName,
      descriptionText,
      duration,
      capacity: cap,
      resolvedSlug,
      sendSlug: slug.trim().length > 0,
      priceItem,
    });
  }

  let submitLabel = "Create service";
  if (isEdit) {
    submitLabel = submitting ? "Saving…" : "Save changes";
  } else if (submitting) {
    submitLabel = "Creating…";
  }

  return (
    <form
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      className="grid gap-4"
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="service-name">Name</FieldLabel>
          <Input
            id="service-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Intro to laser cutting"
          />
        </Field>
        {isEdit ? null : (
          <Field>
            <FieldLabel htmlFor="service-slug">Slug (optional)</FieldLabel>
            <Input
              id="service-slug"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              placeholder="Auto-generated from name"
            />
          </Field>
        )}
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
              value={timeZone}
              onChange={(event) => setTimeZoneOverride(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="service-visibility">Visibility</FieldLabel>
            <Select
              value={visibility}
              onValueChange={(value) =>
                setVisibility(
                  parseSelectValue(value, VISIBILITY_OPTIONS, "public"),
                )
              }
            >
              <SelectTrigger id="service-visibility">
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
        {isEdit ? (
          <p className="text-sm text-muted-foreground">
            Pricing is read-only here ({priceSummary(book)}). Manage price books
            from the Price books tab.
          </p>
        ) : (
          <>
            <Field>
              <FieldLabel htmlFor="service-kind">Price kind</FieldLabel>
              <Select
                value={kind}
                onValueChange={(value) =>
                  setKind(parseSelectValue(value, PRICE_KIND_OPTIONS, "flat"))
                }
              >
                <SelectTrigger id="service-kind">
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
                    onValueChange={(value) =>
                      setUnitName(
                        parseSelectValue(value, TIME_UNIT_OPTIONS, "hour"),
                      )
                    }
                  >
                    <SelectTrigger id="service-unit">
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
          </>
        )}
      </FieldGroup>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={submitting}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={submitting}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

function serviceSheetTitle(
  service: EventTypeRow | null | undefined,
  editing: boolean,
): string {
  if (!service) return "New service";
  if (editing) return "Edit service";
  return service.name;
}

function serviceSheetDescription(
  service: EventTypeRow | null | undefined,
  editing: boolean,
): string {
  if (!service) {
    return "Creates a price book with one price item, then the service linked to it. Images are not supported in this version yet.";
  }
  if (editing) {
    return "Update the service details. Pricing is managed from the Price books tab.";
  }
  return "Service details and pricing.";
}

export function ServiceSidePage({
  open,
  onOpenChange,
  service,
  book,
  orgTimeZone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  service?: EventTypeRow | null;
  book?: PriceBookRow;
  /**
   * Organization IANA zone used as the default for a service without its
   * own zone. Optional: when unavailable the form keeps its documented
   * "Asia/Manila" last-resort fallback.
   */
  orgTimeZone?: string;
}) {
  const [editing, setEditing] = useState(false);
  const isCreate = !service;
  const isEditing = isCreate || editing;

  function closeForm() {
    if (isCreate) onOpenChange(false);
    else setEditing(false);
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
    >
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle>{serviceSheetTitle(service, isEditing)}</SheetTitle>
          <SheetDescription>
            {serviceSheetDescription(service, isEditing)}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            {service && !isEditing ? (
              <ServiceDetails
                service={service}
                book={book}
                onEdit={() => setEditing(true)}
              />
            ) : (
              <ServiceForm
                service={service ?? null}
                book={book}
                orgTimeZone={orgTimeZone}
                onDone={closeForm}
                onCancel={closeForm}
              />
            )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
