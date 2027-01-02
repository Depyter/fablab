import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { FormActions } from "@/components/admin/shared/form-controls";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FieldGroup } from "@/components/ui/field";
import { milliToUnits, parseUnitsToMilli } from "./format";
import {
  MaterialForm,
  ResourceForm,
  type ResourceFormValues,
} from "./inventory-forms";
import {
  type AdjustStockMaterial,
  STOCK_REASON_LABELS,
  STOCK_REASON_OPTIONS,
  type StockReason,
} from "./inventory-types";
import { SelectField, TextField } from "./shared";

const STOCK_REASON_CHOICES = STOCK_REASON_OPTIONS.map((value) => ({
  value,
  label: STOCK_REASON_LABELS[value],
}));

export function CreateResourceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const createResource = useConvexMutation(
    api.catalog.mutations.createResource,
  );
  const { pending, run } = useAdminAction();

  function handleSubmit(values: ResourceFormValues) {
    void run(() => createResource(values), {
      successMessage: "Resource created",
      successDescription: values.name,
      invalidate: true,
      onSuccess: () => onOpenChange(false),
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New resource</DialogTitle>
          <DialogDescription>
            A bookable machine, room, or tool with a quantity pool.
          </DialogDescription>
        </DialogHeader>
        <ResourceForm
          pending={pending}
          submitLabel="Create resource"
          pendingLabel="Creating…"
          onCancel={() => onOpenChange(false)}
          onSubmit={handleSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}

export function CreateMaterialDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const createMaterial = useConvexMutation(
    api.catalog.mutations.createMaterial,
  );
  const { pending, run } = useAdminAction();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New material</DialogTitle>
          <DialogDescription>
            Stock is tracked in thousandths of the unit you enter.
          </DialogDescription>
        </DialogHeader>
        <MaterialForm
          pending={pending}
          submitLabel="Create material"
          pendingLabel="Creating…"
          onCancel={() => onOpenChange(false)}
          onSubmit={(values) => {
            void run(
              () =>
                createMaterial({
                  name: values.name,
                  category: values.category,
                  unit: values.unit,
                  initialStockMilli: values.initialStockMilli ?? 0,
                  reorderThresholdMilli: values.reorderThresholdMilli,
                  unitPriceCents: values.unitPriceCents,
                  costPerUnitCents: values.costPerUnitCents,
                }),
              {
                successMessage: "Material created",
                successDescription: values.name,
                invalidate: true,
                onSuccess: () => onOpenChange(false),
              },
            );
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function AdjustStockDialogBody({
  material,
  onOpenChange,
}: {
  material: AdjustStockMaterial;
  onOpenChange: (open: boolean) => void;
}) {
  const adjustStock = useConvexMutation(api.catalog.mutations.adjustStock);
  const { pending, run } = useAdminAction();
  const [delta, setDelta] = useState("");
  const [reason, setReason] = useState<StockReason>("adjustment");

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const deltaMilli = parseUnitsToMilli(delta);
    if (deltaMilli === null || deltaMilli === 0) {
      toast.error("Enter a non-zero stock change");
      return;
    }
    void run(
      () =>
        adjustStock({
          materialId: material._id,
          deltaMilli,
          reason,
        }),
      {
        successMessage: "Stock adjusted",
        successDescription: material.name,
        invalidate: true,
        onSuccess: () => onOpenChange(false),
      },
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Adjust stock</DialogTitle>
        <DialogDescription>
          {`${material.name} — currently ${milliToUnits(material.currentStockMilli)} ${material.unit} in stock.`}
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={handleSubmit} className="grid gap-4">
        <FieldGroup>
          <TextField
            id="stock-delta"
            label={`Change (${material.unit})`}
            inputMode="decimal"
            value={delta}
            onChange={setDelta}
            placeholder="e.g. 2.5 or -1"
            description="Positive adds stock, negative uses it. Smallest step is 0.001."
          />
          <SelectField
            id="stock-reason"
            label="Reason"
            value={reason}
            onValueChange={setReason}
            options={STOCK_REASON_CHOICES}
            fallback="adjustment"
          />
        </FieldGroup>
        <FormActions
          pending={pending}
          submitLabel="Apply change"
          pendingLabel="Applying…"
          onCancel={() => onOpenChange(false)}
          className="flex-col-reverse sm:flex-row"
        />
      </form>
    </>
  );
}

export function AdjustStockDialog({
  material,
  onOpenChange,
}: {
  material: AdjustStockMaterial | null;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog
      open={material !== null}
      onOpenChange={(open) => {
        if (!open) onOpenChange(false);
      }}
    >
      <DialogContent>
        {material ? (
          <AdjustStockDialogBody
            key={material._id}
            material={material}
            onOpenChange={onOpenChange}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
