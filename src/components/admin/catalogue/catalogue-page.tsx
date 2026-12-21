import { PageHeader } from "@/components/admin/shared/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { InventorySection } from "./inventory-section";
import { OccurrencesSection } from "./occurrences-section";
import { PriceBooksSection } from "./price-books-section";
import { ServicesSection } from "./services-section";

export function AdminCataloguePage() {
  return (
    <div className="mx-auto w-full max-w-6xl py-2 sm:py-4">
      <PageHeader
        title="Catalogue"
        description="Services, scheduled sessions, inventory, and pricing."
      />

      <Tabs defaultValue="services">
        <TabsList className="group-data-horizontal/tabs:h-auto max-w-full flex-wrap justify-start">
          <TabsTrigger value="services">Services & Workshops</TabsTrigger>
          <TabsTrigger value="inventory">Inventory</TabsTrigger>
          <TabsTrigger value="pricing">Price books</TabsTrigger>
        </TabsList>
        <TabsContent value="services">
          <div className="grid items-start gap-8 lg:grid-cols-2">
            <ServicesSection />
            <OccurrencesSection />
          </div>
        </TabsContent>
        <TabsContent value="inventory">
          <InventorySection />
        </TabsContent>
        <TabsContent value="pricing">
          <PriceBooksSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}
