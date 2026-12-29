// Use one public origin for authentication, API examples and link previews.
// Old production deployments can still have the original hosting alias set.
export const publicSite = "https://www.evalworkbench.com";

export function configuredSite() {
  const site = process.env.SITE_URL?.trim();
  if (!site) return process.env.VERCEL_ENV === "production" ? publicSite : null;
  const url = new URL(site);
  if (
    [
      "eval-workbench-seven.vercel.app",
      "evalworkbench.com",
      "www.evalworkbench.com",
    ].includes(url.hostname)
  )
    return publicSite;
  return url.origin;
}
