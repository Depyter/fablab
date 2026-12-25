import type { Metadata } from "next";
import { cn } from "@/lib/utils";

export const metadata: Metadata = {
  title: "Building something here | FabLab UP Cebu",
  description:
    "FabLab UP Cebu is rebuilding. Services, bookings and workshops will be back shortly — check back soon.",
};

const HAZARD_STRIPES =
  "bg-[repeating-linear-gradient(45deg,#000_0_18px,#f5c518_18px_36px)]";

/** CSS traffic cone: clipped triangle, white band, flat base. */
function TrafficCone({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "relative shrink-0 [filter:drop-shadow(3px_3px_0_#000)]",
        className,
      )}
    >
      <div className="relative h-20 w-14 overflow-hidden bg-[#ff6712] [clip-path:polygon(50%_0,92%_100%,8%_100%)] sm:h-24 sm:w-16">
        <div className="absolute top-[52%] right-[16%] left-[16%] h-[20%] bg-white" />
      </div>
      <div className="mx-auto -mt-0.5 h-2.5 w-[4.5rem] border-2 border-black bg-[#ff6712] sm:w-20" />
    </div>
  );
}

/** Striped sawhorse barricade. */
function Barricade() {
  return (
    <div aria-hidden="true" className="shrink-0 -rotate-2">
      <div
        className={cn(
          "h-7 w-44 border-4 border-black shadow-[5px_5px_0_0_#000] sm:h-8 sm:w-64",
          HAZARD_STRIPES,
        )}
      />
      <div className="flex justify-between px-3">
        <div className="h-12 w-3.5 border-2 border-black bg-black sm:h-14" />
        <div className="h-12 w-3.5 border-2 border-black bg-black sm:h-14" />
      </div>
    </div>
  );
}

export default function HomePage() {
  return (
    <main className="flex min-h-screen flex-col overflow-hidden bg-background">
      <div
        aria-hidden="true"
        className={cn(
          "h-7 shrink-0 border-b-4 border-black sm:h-8",
          HAZARD_STRIPES,
        )}
      />

      <section className="flex flex-1 flex-col items-center justify-center gap-10 px-6 py-16 text-center">
        <div className="flex items-end gap-2 sm:gap-6">
          <TrafficCone className="-rotate-6" />
          <Barricade />
          <TrafficCone className="rotate-6" />
        </div>

        <h1 className="max-w-4xl text-5xl leading-[0.9] font-black tracking-tighter text-black sm:text-7xl lg:text-8xl">
          Building something here
        </h1>

        <p className="inline-flex items-center gap-3 border-4 border-black bg-white px-6 py-3 text-base font-black tracking-tighter text-black uppercase shadow-[5px_5px_0_0_#000] sm:text-xl">
          <span
            aria-hidden="true"
            className="size-3 animate-pulse rounded-full border-2 border-black bg-fab-amber"
          />
          Come back later
        </p>
      </section>

      <div
        aria-hidden="true"
        className={cn(
          "h-7 shrink-0 border-t-4 border-black sm:h-8",
          HAZARD_STRIPES,
        )}
      />
    </main>
  );
}
