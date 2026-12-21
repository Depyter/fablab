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
        <div className="max-w-full overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <TabsList>
            <TabsTrigger value="services">Services</TabsTrigger>
            <TabsTrigger value="workshops">Workshops</TabsTrigger>
            <TabsTrigger value="inventory">Inventory</TabsTrigger>
            <TabsTrigger value="pricing">Price books</TabsTrigger>
          </TabsList>
        </div>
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
