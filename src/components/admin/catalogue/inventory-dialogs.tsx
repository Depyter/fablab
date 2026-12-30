import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import {
  milliToUnits,
  parsePesosToCents,
  parsePositiveInt,
  parseUnitsToMilli,
} from "./format";
import {
  type AdjustStockMaterial,
  RESOURCE_STATUS_LABELS,
  RESOURCE_STATUS_OPTIONS,
  type ResourceStatus,
  STOCK_REASON_LABELS,
  STOCK_REASON_OPTIONS,
  type StockReason,
} from "./inventory-types";

export function CreateResourceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const createResource = useConvexMutation(
    api.catalog.resources.createResource,
  );
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [type, setType] = useState("");
  const [description, setDescription] = useState("");
  const [quantityTotal, setQuantityTotal] = useState("1");
  const [status, setStatus] = useState<ResourceStatus>("available");

  function resetForm() {
    setName("");
    setCategory("");
    setType("");
    setDescription("");
    setQuantityTotal("1");
    setStatus("available");
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetForm();
    onOpenChange(next);
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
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
    setSubmitting(true);
    try {
      await createResource({
        name: name.trim(),
        category: category.trim(),
        type: type.trim(),
        description: description.trim(),
        quantityTotal: quantity,
        status,
      });
      toast.success("Resource created", { description: name.trim() });
      void queryClient.invalidateQueries();
      handleOpenChange(false);
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New resource</DialogTitle>
          <DialogDescription>
            A bookable machine, room, or tool with a quantity pool.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
          className="grid gap-4"
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="resource-name">Name</FieldLabel>
              <Input
                id="resource-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="CO₂ laser cutter"
              />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="resource-category">Category</FieldLabel>
                <Input
                  id="resource-category"
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                  placeholder="Fabrication"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="resource-type">Type</FieldLabel>
                <Input
                  id="resource-type"
                  value={type}
                  onChange={(event) => setType(event.target.value)}
                  placeholder="Machine"
                />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="resource-description">
                Description
              </FieldLabel>
              <Textarea
                id="resource-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="resource-quantity">Quantity</FieldLabel>
                <Input
                  id="resource-quantity"
                  inputMode="numeric"
                  value={quantityTotal}
                  onChange={(event) => setQuantityTotal(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="resource-status">Status</FieldLabel>
                <Select
                  value={status}
                  onValueChange={(value) =>
                    setStatus(
                      parseSelectValue(
                        value,
                        RESOURCE_STATUS_OPTIONS,
                        "available",
                      ),
                    )
                  }
                >
                  <SelectTrigger id="resource-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {RESOURCE_STATUS_OPTIONS.map((option) => (
                      <SelectItem key={option} value={option}>
                        {RESOURCE_STATUS_LABELS[option]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? "Creating…" : "Create resource"}
            </Button>
          </DialogFooter>
        </form>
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
  const queryClient = useQueryClient();
  const createMaterial = useConvexMutation(
    api.catalog.materials.createMaterial,
  );
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [unit, setUnit] = useState("");
  const [initialStock, setInitialStock] = useState("");
  const [reorderThreshold, setReorderThreshold] = useState("");
  const [unitPrice, setUnitPrice] = useState("");
  const [cost, setCost] = useState("");

  function resetForm() {
    setName("");
    setCategory("");
    setUnit("");
    setInitialStock("");
    setReorderThreshold("");
    setUnitPrice("");
    setCost("");
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetForm();
    onOpenChange(next);
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !category.trim() || !unit.trim()) {
      toast.error("Name, category, and unit are required");
      return;
    }
    const initialStockMilli =
      initialStock.trim() === "" ? 0 : parseUnitsToMilli(initialStock);
    if (initialStockMilli === null || initialStockMilli < 0) {
      toast.error("Initial stock must be a non-negative amount");
      return;
    }
    const reorderText = reorderThreshold.trim();
    let reorderMilli: number | undefined;
    if (reorderText !== "") {
      const parsed = parseUnitsToMilli(reorderText);
      if (parsed === null || parsed < 0) {
        toast.error("Reorder threshold must be a non-negative amount");
        return;
      }
      reorderMilli = parsed;
    }
    const unitPriceCents =
      unitPrice.trim() === "" ? undefined : parsePesosToCents(unitPrice);
    if (unitPrice.trim() !== "" && unitPriceCents === null) {
      toast.error("Enter a valid unit price in pesos");
      return;
    }
    const costPerUnitCents =
      cost.trim() === "" ? undefined : parsePesosToCents(cost);
    if (cost.trim() !== "" && costPerUnitCents === null) {
      toast.error("Enter a valid cost in pesos");
      return;
    }

    setSubmitting(true);
    try {
      await createMaterial({
        name: name.trim(),
        category: category.trim(),
        unit: unit.trim(),
        initialStockMilli,
        reorderThresholdMilli: reorderMilli,
        unitPriceCents: unitPriceCents ?? undefined,
        costPerUnitCents: costPerUnitCents ?? undefined,
      });
      toast.success("Material created", { description: name.trim() });
      void queryClient.invalidateQueries();
      handleOpenChange(false);
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New material</DialogTitle>
          <DialogDescription>
            Stock is tracked in thousandths of the unit you enter.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
          className="grid gap-4"
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="material-name">Name</FieldLabel>
              <Input
                id="material-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="MDF board"
              />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="material-category">Category</FieldLabel>
                <Input
                  id="material-category"
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                  placeholder="Sheet goods"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="material-unit">Unit</FieldLabel>
                <Input
                  id="material-unit"
                  value={unit}
                  onChange={(event) => setUnit(event.target.value)}
                  placeholder="sheet"
                />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="material-stock">Initial stock</FieldLabel>
                <Input
                  id="material-stock"
                  inputMode="decimal"
                  value={initialStock}
                  onChange={(event) => setInitialStock(event.target.value)}
                  placeholder="0"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="material-reorder">
                  Reorder threshold
                </FieldLabel>
                <Input
                  id="material-reorder"
                  inputMode="decimal"
                  value={reorderThreshold}
                  onChange={(event) => setReorderThreshold(event.target.value)}
                  placeholder="Optional"
                />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="material-price">Unit price (₱)</FieldLabel>
                <Input
                  id="material-price"
                  inputMode="decimal"
                  value={unitPrice}
                  onChange={(event) => setUnitPrice(event.target.value)}
                  placeholder="Optional"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="material-cost">
                  Cost per unit (₱)
                </FieldLabel>
                <Input
                  id="material-cost"
                  inputMode="decimal"
                  value={cost}
                  onChange={(event) => setCost(event.target.value)}
                  placeholder="Optional"
                />
              </Field>
            </div>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? "Creating…" : "Create material"}
            </Button>
          </DialogFooter>
        </form>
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
  const queryClient = useQueryClient();
  const adjustStock = useConvexMutation(api.catalog.materials.adjustStock);
  const [submitting, setSubmitting] = useState(false);
  const [delta, setDelta] = useState("");
  const [reason, setReason] = useState<StockReason>("adjustment");

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const deltaMilli = parseUnitsToMilli(delta);
    if (deltaMilli === null || deltaMilli === 0) {
      toast.error("Enter a non-zero stock change");
      return;
    }
    setSubmitting(true);
    try {
      await adjustStock({
        materialId: material._id,
        deltaMilli,
        reason,
      });
      toast.success("Stock adjusted", { description: material.name });
      void queryClient.invalidateQueries();
      setDelta("");
      onOpenChange(false);
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Adjust stock</DialogTitle>
        <DialogDescription>
          {`${material.name} — currently ${milliToUnits(material.currentStockMilli)} ${material.unit} in stock.`}
        </DialogDescription>
      </DialogHeader>
      <form
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        className="grid gap-4"
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="stock-delta">
              Change ({material.unit})
            </FieldLabel>
            <Input
              id="stock-delta"
              inputMode="decimal"
              value={delta}
              onChange={(event) => setDelta(event.target.value)}
              placeholder="e.g. 2.5 or -1"
            />
            <FieldDescription>
              Positive adds stock, negative uses it. Smallest step is 0.001.
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="stock-reason">Reason</FieldLabel>
            <Select
              value={reason}
              onValueChange={(value) =>
                setReason(
                  parseSelectValue(value, STOCK_REASON_OPTIONS, "adjustment"),
                )
              }
            >
              <SelectTrigger id="stock-reason">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STOCK_REASON_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {STOCK_REASON_LABELS[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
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
            {submitting ? "Applying…" : "Apply change"}
          </Button>
        </DialogFooter>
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
