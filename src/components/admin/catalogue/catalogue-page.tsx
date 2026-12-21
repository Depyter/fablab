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
        <TabsList className="group-data-horizontal/tabs:h-auto mb-4 grid w-full grid-cols-2 gap-1 p-1.5 sm:inline-flex sm:w-fit sm:gap-0 sm:p-1">
          <TabsTrigger value="services" className="min-h-11 sm:h-full">
            Services
          </TabsTrigger>
          <TabsTrigger value="workshops" className="min-h-11 sm:h-full">
            Workshops
          </TabsTrigger>
          <TabsTrigger value="inventory" className="min-h-11 sm:h-full">
            Inventory
          </TabsTrigger>
          <TabsTrigger value="pricing" className="min-h-11 sm:h-full">
            Price books
          </TabsTrigger>
        </TabsList>
        <TabsContent value="services">
          <ServicesSection />
        </TabsContent>
        <TabsContent value="workshops">
          <OccurrencesSection />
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
