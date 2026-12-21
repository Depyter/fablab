import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { InventorySection } from "./inventory-section";
import { OccurrencesSection } from "./occurrences-section";
import { PriceBooksSection } from "./price-books-section";
import { ServicesSection } from "./services-section";

export function AdminCataloguePage() {
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      <header className="mb-6 grid gap-1">
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
          Admin · Catalogue
        </p>
        <h1 className="text-2xl font-medium tracking-tight">Catalogue</h1>
        <p className="text-sm text-muted-foreground">
          Services, scheduled sessions, inventory, and pricing.
        </p>
      </header>

      <Tabs defaultValue="services">
        <TabsList className="mb-4">
          <TabsTrigger value="services">Services</TabsTrigger>
          <TabsTrigger value="workshops">Workshops</TabsTrigger>
          <TabsTrigger value="inventory">Inventory</TabsTrigger>
          <TabsTrigger value="pricing">Price books</TabsTrigger>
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
