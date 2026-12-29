import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { cleanErrorMessage as errorMessage } from "@/components/admin/shared/errors";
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

type ResourceStatus = "available" | "unavailable" | "maintenance";
type StockReason = "adjustment" | "usage" | "restore";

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
  const [submitting, setSubmitting] = React.useState(false);
  const [name, setName] = React.useState("");
  const [category, setCategory] = React.useState("");
  const [type, setType] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [quantityTotal, setQuantityTotal] = React.useState("1");
  const [status, setStatus] = React.useState<ResourceStatus>("available");

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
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
      setName("");
      setCategory("");
      setType("");
      setDescription("");
      setQuantityTotal("1");
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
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
                  onValueChange={(value) => setStatus(value as ResourceStatus)}
                >
                  <SelectTrigger id="resource-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="available">Available</SelectItem>
                    <SelectItem value="unavailable">Unavailable</SelectItem>
                    <SelectItem value="maintenance">Maintenance</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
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
  const [submitting, setSubmitting] = React.useState(false);
  const [name, setName] = React.useState("");
  const [category, setCategory] = React.useState("");
  const [unit, setUnit] = React.useState("");
  const [initialStock, setInitialStock] = React.useState("");
  const [reorderThreshold, setReorderThreshold] = React.useState("");
  const [unitPrice, setUnitPrice] = React.useState("");
  const [cost, setCost] = React.useState("");

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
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
        reorderThresholdMilli: reorderMilli ?? undefined,
        unitPriceCents: unitPriceCents ?? undefined,
        costPerUnitCents: costPerUnitCents ?? undefined,
      });
      toast.success("Material created", { description: name.trim() });
      void queryClient.invalidateQueries();
      setName("");
      setCategory("");
      setUnit("");
      setInitialStock("");
      setReorderThreshold("");
      setUnitPrice("");
      setCost("");
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
              onClick={() => onOpenChange(false)}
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

type AdjustStockMaterial = {
  _id: string;
  name: string;
  unit: string;
  currentStockMilli: number;
};

function AdjustStockDialogBody({
  material,
  onOpenChange,
}: {
  material: AdjustStockMaterial;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const adjustStock = useConvexMutation(api.catalog.materials.adjustStock);
  const [submitting, setSubmitting] = React.useState(false);
  const [delta, setDelta] = React.useState("");
  const [reason, setReason] = React.useState<StockReason>("adjustment");

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const deltaMilli = parseUnitsToMilli(delta);
    if (deltaMilli === null || deltaMilli === 0) {
      toast.error("Enter a non-zero stock change");
      return;
    }
    setSubmitting(true);
    try {
      await adjustStock({
        materialId: material._id as Id<"catalogMaterials">,
        deltaMilli,
        reason,
      });
      toast.success("Stock adjusted", { description: material.name });
      void queryClient.invalidateQueries();
      setDelta("");
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(error));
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
              onValueChange={(value) => setReason(value as StockReason)}
            >
              <SelectTrigger id="stock-reason">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="adjustment">Adjustment</SelectItem>
                <SelectItem value="usage">Usage</SelectItem>
                <SelectItem value="restore">Restore</SelectItem>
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
  const [prevOpen, setPrevOpen] = React.useState(material !== null);
  const [lastMaterial, setLastMaterial] =
    React.useState<AdjustStockMaterial | null>(material);
  const [sessionKey, setSessionKey] = React.useState(0);

  const isOpen = material !== null;
  if (isOpen !== prevOpen) {
    setPrevOpen(isOpen);
    if (isOpen) {
      setSessionKey((k) => k + 1);
    }
  }
  if (material !== null && material !== lastMaterial) {
    if (lastMaterial !== null && lastMaterial._id !== material._id) {
      setSessionKey((k) => k + 1);
    }
    setLastMaterial(material);
  }

  const activeMaterial = material ?? lastMaterial;

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onOpenChange(false);
      }}
    >
      <DialogContent>
        {activeMaterial ? (
          <AdjustStockDialogBody
            key={`${sessionKey}:${activeMaterial._id}`}
            material={activeMaterial}
            onOpenChange={onOpenChange}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
