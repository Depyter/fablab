import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Building something here | FabLab UP Cebu",
  description:
    "FabLab UP Cebu is rebuilding. Services, bookings and workshops will be back shortly — check back soon.",
};

const COMING_BACK = [
  { label: "3D Printing", className: "bg-fab-teal text-white" },
  { label: "Laser Cutting", className: "bg-fab-magenta text-white" },
  { label: "CNC Milling", className: "bg-fab-amber text-black" },
  { label: "3D Scanning", className: "bg-fab-purple text-white" },
  { label: "Workshops", className: "bg-fab-teal text-white" },
  { label: "Pottery", className: "bg-fab-magenta text-white" },
  { label: "Vacuum Forming", className: "bg-fab-amber text-black" },
] as const;

export default function HomePage() {
  return (
    <main className="relative min-h-screen overflow-hidden bg-background">
      {/* Grid Background */}
      <div className="pointer-events-none absolute inset-0 z-0 bg-[linear-gradient(to_right,var(--border)_3px,transparent_3px),linear-gradient(to_bottom,var(--border)_3px,transparent_3px)] bg-[size:120px_120px] opacity-35" />

      {/* Hero Section */}
      <section className="relative z-10 flex min-h-[75vh] flex-col items-center justify-center px-4 py-16 text-center sm:px-6 md:min-h-[85vh] lg:px-8">
        <div className="inline-flex items-center gap-3 border-4 border-black bg-fab-amber px-5 py-2.5 shadow-[5px_5px_0_0_#000]">
          <span className="size-2.5 bg-black" aria-hidden="true" />
          <p className="text-sm font-black tracking-tighter text-black uppercase sm:text-base">
            FabLab UP Cebu
          </p>
        </div>

        <h1 className="mt-10 max-w-7xl text-[16vw] leading-[0.85] font-black tracking-tighter text-black uppercase sm:text-9xl lg:text-[11rem]">
          <span className="block">Building</span>
          <span className="block">Something</span>
          <span className="block">Here.</span>
        </h1>

        <p className="mt-10 max-w-2xl text-base leading-snug font-bold tracking-tight text-black/70 sm:text-2xl">
          We&#39;re rebuilding the FabLab UP Cebu experience from the ground up.
          Services, bookings and workshops will be back shortly — thanks for
          your patience.
        </p>

        <ul
          aria-label="Services coming back soon"
          className="mt-10 flex max-w-3xl flex-wrap items-center justify-center gap-3"
        >
          {COMING_BACK.map((item) => (
            <li
              key={item.label}
              className={`border-2 border-black px-3 py-1.5 text-[10px] font-black tracking-wider uppercase shadow-[2px_2px_0_0_#000] sm:text-xs ${item.className}`}
            >
              {item.label}
            </li>
          ))}
        </ul>
      </section>

      {/* Brand strip */}
      <div className="relative z-10 border-y-8 border-black bg-black px-4 py-8 text-center select-none sm:py-10">
        <p className="text-3xl font-black tracking-tighter text-white uppercase sm:text-5xl lg:text-6xl">
          Make almost anything. <span className="text-fab-amber">Soon.</span>
        </p>
      </div>
    </main>
  );
}
