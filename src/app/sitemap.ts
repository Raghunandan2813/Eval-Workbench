import type { MetadataRoute } from "next";
import { publicUrls } from "@/lib/seo";

export default function sitemap(): MetadataRoute.Sitemap {
  return publicUrls.map((url) => ({ url }));
}
