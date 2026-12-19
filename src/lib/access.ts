import { z } from "zod";
const policy = z.object({
  role: z.enum(["member", "viewer", "disabled"]).default("member"),
  runs: z.number().int().nonnegative().optional(),
  uploads: z.number().int().nonnegative().optional(),
});
export type Access = z.infer<typeof policy>;
// The caller passes verified Supabase app_metadata only. Invalid overrides fail closed.
export function workspaceAccess(appMetadata: Record<string, unknown>): Access {
  const config = appMetadata.workbench;
  if (config === undefined) return { role: "member" };
  const result = policy.strict().safeParse(config);
  return result.success ? result.data : { role: "disabled" };
}
