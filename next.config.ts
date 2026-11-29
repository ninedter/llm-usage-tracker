import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  allowedDevOrigins: ["127.0.0.1"],
  serverExternalPackages: ["better-sqlite3"],
  outputFileTracingExcludes: {
    // Runtime data is provided by the hub operator. A native development
    // checkout can also contain private data alongside editor build artifacts.
    "/*": [
      "node_modules/typescript/**", ".env*", "credentials.enc.json",
      ".data/**", ".docker-data/**", "build/**", "dist-electron/**", "integrations/**",
    ],
  },
};

export default nextConfig;
