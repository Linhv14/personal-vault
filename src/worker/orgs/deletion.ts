import type { Principal } from "#core/org-model.js";
import { fail, ok, type Result } from "../result.js";
import { confirmed, type OrgContext } from "./context.js";
import { createOrgSchema } from "./schema.js";

export async function checkDeletable(
  org: OrgContext,
  principal: Principal,
): Promise<Result<{ ok: true }>> {
  if (principal.role !== "owner" || !confirmed(org, principal)) {
    return fail(403, "orgs.forbidden");
  }
  if (org.teams.count() > 0) {
    return fail(409, "orgs.not_empty");
  }
  return ok({ ok: true as const });
}

export async function erase(org: OrgContext): Promise<void> {
  await org.storage.deleteAll();
  createOrgSchema(org.storage.sql);
}
