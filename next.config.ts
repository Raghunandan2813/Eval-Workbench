export default {
  devIndicators: false,
  serverExternalPackages: ["postgres"],
  outputFileTracingIncludes: {
    "/*": ["./certs/prod-ca-2021.crt"],
  },
};
