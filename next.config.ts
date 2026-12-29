// Keep bookmarks and deep links on the same origin as the sign-in cookies.
import { publicSite } from "./src/lib/site";
const aliases = new Set([
  "eval-workbench-seven.vercel.app",
  "evalworkbench.com",
]);
if (process.env.VERCEL_ENV === "production") {
  for (const name of [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL])
    if (name?.endsWith(".vercel.app")) aliases.add(name);
}

// Sent with every response. No other site may show WorkBench inside a
// frame, which stops clickjacking, and pages can't use the camera,
// microphone or location. e2e/pages.spec.ts checks each value.
const securityHeaders = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  // The same rule for browsers that predate frame-ancestors.
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

export default {
  devIndicators: false,
  poweredByHeader: false,
  experimental: { serverActions: { bodySizeLimit: 4_400_000 } },
  serverExternalPackages: ["postgres"],
  outputFileTracingIncludes: {
    "/*": ["./certs/prod-ca-2021.crt"],
  },
  headers: async () => [{ source: "/:path*", headers: securityHeaders }],
  redirects: async () =>
    Array.from(aliases, (host) => ({
      source: "/:path*",
      has: [{ type: "host", value: host.replaceAll(".", "\\.") }],
      destination: publicSite + "/:path*",
      permanent: true,
    })),
};
