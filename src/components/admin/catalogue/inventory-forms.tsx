import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { FormActions } from "@/components/admin/shared/form-controls";
import { FieldGroup } from "@/components/ui/field";
import {
  milliToUnits,
  parsePesosToCents,
  parsePositiveInt,
  parseUnitsToMilli,
} from "./format";
import {
  type MaterialRow,
  materialCostPerUnitCents,
  materialReorderThresholdMilli,
  RESOURCE_STATUS_LABELS,
  RESOURCE_STATUS_OPTIONS,
  type ResourceRow,
  type ResourceStatus,
} from "./inventory-types";
import { SelectField, TextAreaField, TextField } from "./shared";

const RESOURCE_STATUS_CHOICES = RESOURCE_STATUS_OPTIONS.map((value) => ({
  value,
  label: RESOURCE_STATUS_LABELS[value],
}));

export interface ResourceFormValues {
  name: string;
  category: string;
  type: string;
  description: string;
  quantityTotal: number;
  status: ResourceStatus;
}

function centsToPesosInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function ResourceForm({
  initial,
  pending = false,
  submitLabel,
  pendingLabel,
  onCancel,
  onSubmit,
}: {
  initial?: ResourceRow;
  pending?: boolean;
  submitLabel: string;
  pendingLabel?: string;
  onCancel: () => void;
  onSubmit: (values: ResourceFormValues) => void | Promise<void>;
}) {
  const prefix = initial ? "edit-resource" : "resource";
  const [name, setName] = useState(initial?.name ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const [type, setType] = useState(initial?.type ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [quantityTotal, setQuantityTotal] = useState(
    String(initial?.quantityTotal ?? 1),
  );
  const [status, setStatus] = useState<ResourceStatus>(
    initial?.status ?? "available",
  );

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !category.trim() || !type.trim()) {
      toast.error("Name, category, and type are required");
      return;
    }
    const quantity = parsePositiveInt(quantityTotal);
    if (quantity === null) {
      toast.error("Quantity must be a positive whole number");
      return;
    }
    void onSubmit({
      name: name.trim(),
      category: category.trim(),
      type: type.trim(),
      description: description.trim(),
      quantityTotal: quantity,
      status,
    });
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-4">
      <FieldGroup>
        <TextField
          id={`${prefix}-name`}
          label="Name"
          value={name}
          onChange={setName}
          placeholder={initial ? undefined : "CO₂ laser cutter"}
        />
        <div className="grid grid-cols-2 gap-3">
          <TextField
            id={`${prefix}-category`}
            label="Category"
            value={category}
            onChange={setCategory}
            placeholder={initial ? undefined : "Fabrication"}
          />
          <TextField
            id={`${prefix}-type`}
            label="Type"
            value={type}
            onChange={setType}
            placeholder={initial ? undefined : "Machine"}
          />
        </div>
        <TextAreaField
          id={`${prefix}-description`}
          label="Description"
          value={description}
          onChange={setDescription}
        />
        <div className="grid grid-cols-2 gap-3">
          <TextField
            id={`${prefix}-quantity`}
            label="Quantity"
            inputMode="numeric"
            value={quantityTotal}
            onChange={setQuantityTotal}
          />
          <SelectField
            id={`${prefix}-status`}
            label="Status"
            value={status}
            onValueChange={setStatus}
            options={RESOURCE_STATUS_CHOICES}
            fallback="available"
          />
        </div>
      </FieldGroup>
      <FormActions
        pending={pending}
        submitLabel={submitLabel}
        pendingLabel={pendingLabel}
        onCancel={onCancel}
      />
    </form>
  );
}

export interface MaterialFormValues {
  name: string;
  category: string;
  unit: string;
  initialStockMilli: number | undefined;
  reorderThresholdMilli: number | undefined;
  unitPriceCents: number | undefined;
  costPerUnitCents: number | undefined;
}

export function MaterialForm({
  initial,
  pending = false,
  submitLabel,
  pendingLabel,
  onCancel,
  onSubmit,
}: {
  initial?: MaterialRow;
  pending?: boolean;
  submitLabel: string;
  pendingLabel?: string;
  onCancel: () => void;
  onSubmit: (values: MaterialFormValues) => void | Promise<void>;
}) {
  const prefix = initial ? "edit-material" : "material";
  const reorderMilli = initial
    ? materialReorderThresholdMilli(initial)
    : undefined;
  const costPerUnit = initial ? materialCostPerUnitCents(initial) : undefined;
  const [name, setName] = useState(initial?.name ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const [unit, setUnit] = useState(initial?.unit ?? "");
  const [initialStock, setInitialStock] = useState("");
  const [reorderThreshold, setReorderThreshold] = useState(
    reorderMilli !== undefined ? milliToUnits(reorderMilli) : "",
  );
  const [unitPrice, setUnitPrice] = useState(
    initial?.unitPriceCents != null
      ? centsToPesosInput(initial.unitPriceCents)
      : "",
  );
  const [cost, setCost] = useState(
    costPerUnit !== undefined ? centsToPesosInput(costPerUnit) : "",
  );

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !category.trim() || !unit.trim()) {
      toast.error("Name, category, and unit are required");
      return;
    }
    let initialStockMilli: number | undefined;
    if (!initial) {
      const parsed =
        initialStock.trim() === "" ? 0 : parseUnitsToMilli(initialStock);
      if (parsed === null || parsed < 0) {
        toast.error("Initial stock must be a non-negative amount");
        return;
      }
      initialStockMilli = parsed;
    }
    let reorderThresholdMilli: number | undefined;
    if (reorderThreshold.trim() !== "") {
      const parsed = parseUnitsToMilli(reorderThreshold);
      if (parsed === null || parsed < 0) {
        toast.error("Reorder threshold must be a non-negative amount");
        return;
      }
      reorderThresholdMilli = parsed;
    }
    let unitPriceCents: number | undefined;
    if (unitPrice.trim() !== "") {
      const parsed = parsePesosToCents(unitPrice);
      if (parsed === null) {
        toast.error("Enter a valid unit price in pesos");
        return;
      }
      unitPriceCents = parsed;
    }
    let costPerUnitCents: number | undefined;
    if (cost.trim() !== "") {
      const parsed = parsePesosToCents(cost);
      if (parsed === null) {
        toast.error("Enter a valid cost in pesos");
        return;
      }
      costPerUnitCents = parsed;
    }
    void onSubmit({
      name: name.trim(),
      category: category.trim(),
      unit: unit.trim(),
      initialStockMilli,
      reorderThresholdMilli,
      unitPriceCents,
      costPerUnitCents,
    });
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-4">
      <FieldGroup>
        <TextField
          id={`${prefix}-name`}
          label="Name"
          value={name}
          onChange={setName}
          placeholder={initial ? undefined : "MDF board"}
        />
        <div className="grid grid-cols-2 gap-3">
          <TextField
            id={`${prefix}-category`}
            label="Category"
            value={category}
            onChange={setCategory}
            placeholder={initial ? undefined : "Sheet goods"}
          />
          <TextField
            id={`${prefix}-unit`}
            label="Unit"
            value={unit}
            onChange={setUnit}
            placeholder={initial ? undefined : "sheet"}
          />
        </div>
        {initial ? (
          <TextField
            id={`${prefix}-reorder`}
            label="Reorder threshold"
            inputMode="decimal"
            placeholder="Optional"
            value={reorderThreshold}
            onChange={setReorderThreshold}
            description="Leave blank to keep the current value. Stock itself is changed with Adjust stock."
          />
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <TextField
              id={`${prefix}-stock`}
              label="Initial stock"
              inputMode="decimal"
              placeholder="0"
              value={initialStock}
              onChange={setInitialStock}
            />
            <TextField
              id={`${prefix}-reorder`}
              label="Reorder threshold"
              inputMode="decimal"
              placeholder="Optional"
              value={reorderThreshold}
              onChange={setReorderThreshold}
            />
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <TextField
            id={`${prefix}-price`}
            label="Unit price (₱)"
            inputMode="decimal"
            placeholder="Optional"
            value={unitPrice}
            onChange={setUnitPrice}
          />
          <TextField
            id={`${prefix}-cost`}
            label="Cost per unit (₱)"
            inputMode="decimal"
            placeholder="Optional"
            value={cost}
            onChange={setCost}
          />
        </div>
      </FieldGroup>
      <FormActions
        pending={pending}
        submitLabel={submitLabel}
        pendingLabel={pendingLabel}
        onCancel={onCancel}
      />
    </form>
  );
}
