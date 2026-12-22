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
};
