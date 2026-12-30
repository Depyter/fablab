import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { plural } from "@/components/admin/shared/format";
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
import { ListCard, ListState, ListToolbar } from "./shared";

function ResourceInventoryPanel() {
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const query = useQuery(convexQuery(api.catalog.resources.listResources, {}));
  const resources = query.data ?? [];
  const selectedResource =
    resources.find((row) => row._id === selectedId) ?? null;

  return (
    <div className="grid content-start gap-4">
      <ListToolbar
        summary={
          query.data
            ? plural(resources.length, "resource")
            : "Machines, rooms, and tools."
        }
        action={
          <Button onClick={() => setCreateOpen(true)}>
            <Plus aria-hidden="true" /> New resource
          </Button>
        }
      />
      <ListState
        isPending={query.isPending}
        error={query.error}
        onRetry={() => void query.refetch()}
        isEmpty={resources.length === 0}
        empty={{
          title: "No resources yet",
          description: "Add a machine or room that members can book.",
        }}
      >
        <ListCard title="Resources">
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
        </ListCard>
      </ListState>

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
      <ListToolbar
        summary={
          query.data
            ? plural(materials.length, "material")
            : "Consumables with stock levels."
        }
        action={
          <Button onClick={() => setCreateOpen(true)}>
            <Plus aria-hidden="true" /> New material
          </Button>
        }
      />
      <ListState
        isPending={query.isPending}
        error={query.error}
        onRetry={() => void query.refetch()}
        isEmpty={materials.length === 0}
        empty={{
          title: "No materials yet",
          description:
            "Track sheet goods, filaments, and other consumables here.",
        }}
      >
        <ListCard title="Materials">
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
        </ListCard>
      </ListState>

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
