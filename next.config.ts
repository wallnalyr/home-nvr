import os from "os";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: false,
  experimental: {
    cpus: Math.min(4, os.cpus().length),
  },
  // The app serves no images that need resizing. This also turns off the
  // /_next/image endpoint, which would fetch app URLs on a visitor's behalf.
  images: { unoptimized: true },
  serverExternalPackages: ["web-push", "mqtt"],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
