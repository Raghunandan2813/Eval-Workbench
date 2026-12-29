import type { MetadataRoute } from "next";
import { publicSite } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    // Crawlers must be able to read noindex on account and workspace pages.
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/api/",
        "/healthz",
        "/auth/callback",
        "/auth/google/callback",
      ],
    },
    sitemap: publicSite + "/sitemap.xml",
  };
}
