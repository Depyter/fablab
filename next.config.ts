import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Placeholder takeover: every client page redirects to the
  // "Building something here" homepage at `/` until the full
  // rebuild replaces this app. Remove these redirects (and
  // restore `src/app/(public)/page.tsx`) to bring the old site back.
  async redirects() {
    return [
      { source: "/login", destination: "/", permanent: false },
      { source: "/signup", destination: "/", permanent: false },
      { source: "/services", destination: "/", permanent: false },
      { source: "/services/:path*", destination: "/", permanent: false },
      { source: "/dashboard", destination: "/", permanent: false },
      { source: "/dashboard/:path*", destination: "/", permanent: false },
      // Auth API too, so the deployed site is fully inert (no sign-in/up
      // endpoints reachable while the placeholder is up).
      { source: "/api/:path*", destination: "/", permanent: false },
    ];
  },
  reactCompiler: true,
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "*.convex.cloud",
      },
      {
        protocol: "https",
        hostname: "*.harleyvan.com",
      },
    ],
  },
};

export default nextConfig;

import("@opennextjs/cloudflare").then((m) => m.initOpenNextCloudflareForDev());
