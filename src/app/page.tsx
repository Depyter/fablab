import type { Metadata } from "next";
import { cn } from "@/lib/utils";

export const metadata: Metadata = {
  title: "Building something here | FabLab UP Cebu",
  description:
    "FabLab UP Cebu is rebuilding. Services, bookings and workshops will be back shortly — check back soon.",
};

const HAZARD_STRIPES =
  "bg-[repeating-linear-gradient(45deg,#000_0_10px,#eab308_10px_20px)]";

export default function HomePage() {
  return (
    <main className="flex min-h-screen flex-col overflow-hidden bg-background">
      <div
        aria-hidden="true"
        className={cn(
          "h-2.5 shrink-0 border-b-2 border-black/70 sm:h-3",
          HAZARD_STRIPES,
        )}
      />

      <section className="flex flex-1 flex-col items-center justify-center gap-5 px-6 py-16 text-center [font-variant-caps:small-caps]">
        <h1 className="max-w-4xl text-5xl leading-[0.9] font-black tracking-tighter text-black sm:text-7xl lg:text-8xl">
          Building something here
        </h1>
        <p className="text-lg font-bold tracking-tight text-black/60 sm:text-xl">
          Come back later
        </p>
      </section>

      <div
        aria-hidden="true"
        className={cn(
          "h-2.5 shrink-0 border-t-2 border-black/70 sm:h-3",
          HAZARD_STRIPES,
        )}
      />
    </main>
  );
}
