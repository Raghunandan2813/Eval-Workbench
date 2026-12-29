import type { Metadata } from "next";
import { publicSite } from "./site";

const images = [
  {
    url: publicSite + "/opengraph-image.jpg",
    width: 1200,
    height: 630,
    alt: "The Eval Workbench cat marking an answer sheet.",
  },
];

// Only these public pages belong in the sitemap. Never derive their URLs
// from a visitor's request, workspace ID or a preview host.
const pages = {
  "/": {
    title: "Eval Workbench | Evaluate chatbots and compare AI models",
    description:
      "Check chatbot replies against expected answers, find mistakes in your test data and compare AI models side by side. Try a CSV without an account.",
  },
  "/guide": {
    title: "How to test chatbots and compare model runs | Eval Workbench",
    description:
      "Follow worked examples to import a dataset, choose graders, compare prompts and models, and run chatbot checks on GitHub pull requests.",
  },
  "/privacy": {
    title: "Privacy policy | Eval Workbench",
    description:
      "Learn how Eval Workbench handles your account, datasets, model outputs, API keys and cookies, and how to request deletion of your data.",
  },
};

export const publicUrls = Object.keys(pages).map((path) => publicSite + path);

export function publicMetadata(path: keyof typeof pages): Metadata {
  const { title, description } = pages[path];
  const url = publicSite + path;
  return {
    title,
    description,
    alternates: { canonical: url },
    robots: { index: process.env.VERCEL_ENV !== "preview", follow: true },
    openGraph: {
      type: "website",
      images,
      siteName: "Eval Workbench",
      url,
      title,
      description,
    },
    twitter: { card: "summary_large_image", title, description, images },
  };
}

export const websiteJson = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "Eval Workbench",
  url: publicSite + "/",
  description: pages["/"].description,
}).replace(/</g, "\\u003c");
