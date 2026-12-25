import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Building something here | FabLab UP Cebu",
  description:
    "FabLab UP Cebu is rebuilding. Services, bookings and workshops will be back shortly — check back soon.",
};

export default function HomePage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-6 text-center">
      <h1 className="text-5xl leading-[0.9] font-black tracking-tighter text-black sm:text-7xl lg:text-8xl">
        Building something here
      </h1>
    </main>
  );
}
