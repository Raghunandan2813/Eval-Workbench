export default {
  devIndicators: false,
  experimental: { serverActions: { bodySizeLimit: 4_400_000 } },
  serverExternalPackages: ["postgres"],
  outputFileTracingIncludes: {
    "/*": ["./certs/prod-ca-2021.crt"],
  },
};
