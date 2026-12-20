import { ServiceStatus } from "@convex/constants";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useAction, useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "@/../convex/_generated/api";
import type { Id } from "@/../convex/_generated/dataModel";
import { ServiceForm } from "@/components/services/forms/service-form";
import { useProfile } from "@/components/sidebar/profile-context";
import type { AddServiceFormValues } from "@/types/add-service";

export const Route = createFileRoute(
  "/_private/dashboard/_data-view/_staff/workshops/add",
)({
  component: RouteComponent,
});

const WORKSHOP_INITIAL_VALUES: AddServiceFormValues = {
  name: "",
  description: "",
  serviceCategory: "WORKSHOP",
  pricing: { type: "FIXED" as const, amount: 0, variants: [] },
  status: "Available",
  images: [],
  samples: [],
  requirements: [""],
  fileTypes: [],
  resources: [],
  materials: [],
  availableDays: [],
};

function RouteComponent() {
  const navigate = useNavigate();
  const { profile } = useProfile();
  const [submitError, setSubmitError] = useState<string | null>(null);

  const createPriceBook = useMutation(api.catalog.priceBooks.createPriceBook);
  const addPriceItem = useMutation(api.catalog.priceBooks.addPriceItem);
  const createEventType = useMutation(api.events.eventTypes.createEventType);
  const setEventTypeResources = useMutation(
    api.events.eventTypes.setEventTypeResources,
  );
  const setEventTypeMaterials = useMutation(
    api.events.eventTypes.setEventTypeMaterials,
  );
  const validateTextContent = useAction(
    api.content.moderation.validateTextContent,
  );

  const handleSubmit = async (value: AddServiceFormValues) => {
    setSubmitError(null);
    try {
      // ── Pre-flight moderation check ──────────────────────────────────
      const moderation = await validateTextContent({
        texts: [
          value.name,
          value.description,
          ...value.requirements.filter((r) => r.trim() !== ""),
        ].filter((t) => t.trim().length > 0),
      });

      if (moderation.flagged) {
        const msg =
          "Unable to save. The name, description, or requirements may violate content policies.";
        setSubmitError(msg);
        toast.error(msg);
        return false;
      }

      const currency = (profile?.organization?.currency ?? "PHP").toUpperCase();
      const timeZone = profile?.organization?.timeZone ?? "Asia/Manila";

      const { priceBookId } = await createPriceBook({
        name: `${value.name.trim()} Price Book`,
        currency,
      });

      const pricing = value.pricing;
      await addPriceItem({
        priceBookId,
        itemId: "primary",
        kind: pricing.type === "FIXED" ? "flat" : "time",
        ...(pricing.type === "FIXED"
          ? { amountCents: Math.round(pricing.amount * 100) }
          : {
              setupFeeCents: Math.round(pricing.setupFee * 100),
              timeRateCents: Math.round(pricing.timeRate * 100),
              unitName: pricing.unitName,
            }),
      });

      for (const variant of pricing.variants) {
        const variantName = variant.name.trim();
        if (!variantName) {
          throw new Error("Pricing variant names must not be empty.");
        }
        if (pricing.type === "FIXED") {
          const amount = (variant as { amount: number }).amount;
          await addPriceItem({
            priceBookId,
            itemId: "primary",
            variantName,
            kind: "flat",
            amountCents: Math.round(amount * 100),
          });
        } else {
          const timeVariant = variant as {
            setupFee: number;
            timeRate: number;
          };
          await addPriceItem({
            priceBookId,
            itemId: "primary",
            variantName,
            kind: "time",
            setupFeeCents: Math.round(timeVariant.setupFee * 100),
            timeRateCents: Math.round(timeVariant.timeRate * 100),
            unitName: pricing.unitName,
          });
        }
      }

      const { eventTypeId } = await createEventType({
        name: value.name,
        description: value.description,
        timeZone,
        durationMinutes: 60,
        capacity: 10,
        priceBookId,
        availability:
          value.status === ServiceStatus.AVAILABLE
            ? "available"
            : "unavailable",
        requirements: value.requirements.filter((r) => r.trim() !== ""),
        fileTypes: value.fileTypes,
        availableDays: value.availableDays,
        imageFileIds: value.images as Array<Id<"fileRecords">>,
        sampleFileIds: value.samples as Array<Id<"fileRecords">>,
      });

      if (value.resources.length > 0) {
        await setEventTypeResources({
          eventTypeId,
          resourceIds: value.resources as Array<Id<"catalogResources">>,
        });
      }
      if (value.materials.length > 0) {
        await setEventTypeMaterials({
          eventTypeId,
          materialIds: value.materials as Array<Id<"catalogMaterials">>,
        });
      }

      toast.success("Workshop added!");
      navigate({ to: `/dashboard/workshops` });
      return true;
    } catch (error) {
      const message =
        error instanceof ConvexError
          ? String(error.data)
          : error instanceof Error
            ? error.message
            : "Failed to add workshop.";
      setSubmitError(message);
      toast.error(message);
      return false;
    }
  };

  const handleDiscard = async () => {
    setSubmitError(null);
    navigate({ to: `/dashboard/workshops` });
  };

  return (
    <ServiceForm
      title="Add New Workshop"
      initialValues={WORKSHOP_INITIAL_VALUES}
      onSubmit={handleSubmit}
      onDiscard={handleDiscard}
      submitError={submitError}
      mode="WORKSHOP"
      backHref="/dashboard/workshops"
    />
  );
}
