import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { plural } from "@/components/admin/shared/format";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import { Button } from "@/components/ui/button";
import { formatPeso, milliToUnits } from "./format";
import {
  AdjustStockDialog,
  CreateMaterialDialog,
  CreateResourceDialog,
} from "./inventory-dialogs";
import {
  DeleteInventoryButton,
  MaterialSheet,
  MaterialStatusBadge,
  ResourceSheet,
  ResourceStatusBadge,
} from "./inventory-sheets";
import {
  type AdjustStockMaterial,
  type MaterialRow,
  materialCostPerUnitCents,
  materialStockMilli,
} from "./inventory-types";
import { LoadingRows } from "./shared";

function ResourceInventoryPanel() {
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const query = useQuery(convexQuery(api.catalog.resources.listResources, {}));
  const resources = query.data ?? [];
  const selectedResource =
    resources.find((row) => row._id === selectedId) ?? null;

  return (
    <div className="grid content-start gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 text-sm text-muted-foreground">
          {query.data
            ? plural(resources.length, "resource")
            : "Machines, rooms, and tools."}
        </p>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus aria-hidden="true" /> New resource
        </Button>
      </div>
      {query.isPending ? (
        <LoadingRows rows={4} />
      ) : query.error ? (
        <ErrorState
          title="Couldn’t load this list"
          message={cleanErrorMessage(query.error)}
          onRetry={() => void query.refetch()}
        />
      ) : resources.length === 0 ? (
        <EmptyState
          framed
          title="No resources yet"
          description="Add a machine or room that members can book."
        />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border bg-card">
          <div className="border-b border-border px-4 pt-4 pb-3.5 sm:px-5">
            <h2 className="text-base font-semibold tracking-tight">
              Resources
            </h2>
          </div>
          <ul className="divide-y divide-border">
            {resources.map((resource) => (
              <li
                key={resource._id}
                className="flex items-start gap-2 px-4 py-3 hover:bg-muted/50 sm:px-5"
              >
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => setSelectedId(resource._id)}
                  className="group flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="grid min-w-0 flex-1 gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium group-hover:underline">
                        {resource.name}
                      </span>
                      <ResourceStatusBadge status={resource.status} />
                    </span>
                    <span className="block text-xs wrap-break-word text-muted-foreground">
                      {resource.category} · {resource.type} · qty{" "}
                      {resource.quantityTotal}
                    </span>
                    <span className="line-clamp-1 text-sm text-muted-foreground">
                      {resource.description}
                    </span>
                  </span>
                </button>
                <DeleteInventoryButton
                  target={{
                    kind: "resource",
                    id: resource._id,
                    name: resource.name,
                  }}
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      <CreateResourceDialog open={createOpen} onOpenChange={setCreateOpen} />
      <ResourceSheet
        key={selectedResource?._id ?? "resource-none"}
        resource={selectedResource}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
        onDeleted={() => setSelectedId(null)}
      />
    </div>
  );
}

function MaterialInventoryPanel() {
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState<AdjustStockMaterial | null>(null);
  const query = useQuery(convexQuery(api.catalog.materials.listMaterials, {}));
  const materials = query.data ?? [];
  const selectedMaterial =
    materials.find((row) => row._id === selectedId) ?? null;

  function startAdjust(material: MaterialRow) {
    const currentStockMilli = materialStockMilli(material);
    if (currentStockMilli === undefined) return;
    setAdjusting({
      _id: material._id,
      name: material.name,
      unit: material.unit,
      currentStockMilli,
    });
  }

  return (
    <div className="grid content-start gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 text-sm text-muted-foreground">
          {query.data
            ? plural(materials.length, "material")
            : "Consumables with stock levels."}
        </p>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus aria-hidden="true" /> New material
        </Button>
      </div>
      {query.isPending ? (
        <LoadingRows rows={4} />
      ) : query.error ? (
        <ErrorState
          title="Couldn’t load this list"
          message={cleanErrorMessage(query.error)}
          onRetry={() => void query.refetch()}
        />
      ) : materials.length === 0 ? (
        <EmptyState
          framed
          title="No materials yet"
          description="Track sheet goods, filaments, and other consumables here."
        />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border bg-card">
          <div className="border-b border-border px-4 pt-4 pb-3.5 sm:px-5">
            <h2 className="text-base font-semibold tracking-tight">
              Materials
            </h2>
          </div>
          <ul className="divide-y divide-border">
            {materials.map((material) => {
              const currentStock = materialStockMilli(material);
              const costPerUnit = materialCostPerUnitCents(material);
              return (
                <li
                  key={material._id}
                  className="flex flex-wrap items-start gap-2 px-4 py-3 hover:bg-muted/50 sm:px-5"
                >
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => setSelectedId(material._id)}
                    className="group flex w-full min-w-0 cursor-pointer items-start gap-3 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:w-auto sm:flex-1"
                  >
                    <span className="grid min-w-0 flex-1 gap-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-medium group-hover:underline">
                          {material.name}
                        </span>
                        <MaterialStatusBadge status={material.status} />
                      </span>
                      <span className="block text-xs wrap-break-word text-muted-foreground">
                        {material.category} ·{" "}
                        {currentStock !== undefined
                          ? `${milliToUnits(currentStock)} ${material.unit}`
                          : `per ${material.unit}`}{" "}
                        · {formatPeso(material.unitPriceCents)}/{material.unit}
                        {costPerUnit !== undefined
                          ? ` · cost ${formatPeso(costPerUnit)}`
                          : ""}
                      </span>
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={currentStock === undefined}
                      onClick={() => startAdjust(material)}
                    >
                      Adjust stock
                    </Button>
                    <DeleteInventoryButton
                      target={{
                        kind: "material",
                        id: material._id,
                        name: material.name,
                      }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <CreateMaterialDialog open={createOpen} onOpenChange={setCreateOpen} />
      <AdjustStockDialog
        material={adjusting}
        onOpenChange={(open) => {
          if (!open) setAdjusting(null);
        }}
      />
      <MaterialSheet
        key={selectedMaterial?._id ?? "material-none"}
        material={selectedMaterial}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
        onDeleted={() => setSelectedId(null)}
        onAdjust={(material) => {
          setSelectedId(null);
          startAdjust(material);
        }}
      />
    </div>
  );
}

export function InventorySection() {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <ResourceInventoryPanel />
      <MaterialInventoryPanel />
    </div>
  );
}
