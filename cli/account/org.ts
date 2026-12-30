import { handleOf } from "#core/projects.js";
import { AgentError, deleteOrg, ServerRefusal } from "../agent/session.js";
import { confirm } from "../agent/terminal.js";
import { requireLogin, requireSession, selectOrgs, type Context, type Flags } from "./commands.js";
import { sessionOf } from "./credentials.js";

const USAGE = "Usage: 7key org delete <ref> [--yes]";

const REFUSALS: Record<string, string> = {
  "auth.invalid_credentials": "wrong master password",
  "orgs.forbidden": "only its owner can delete an organization",
  "orgs.not_empty": "delete its teams and remove its other members first",
};

export async function orgList(flags: Flags, context: Context): Promise<number> {
  for (const org of await selectOrgs(requireSession(context), flags.org)) {
    context.out(`${org.name}  [${handleOf(org.name)}]  ${org.role}  ${org.id}\n`);
  }
  return 0;
}

export async function orgDelete(flags: Flags, context: Context): Promise<number> {
  const [wanted, ...extra] = flags.positional ?? [];
  if (!wanted || extra.length > 0) {
    throw new AgentError(`Pass one organization id, handle or name\n${USAGE}`);
  }
  const login = requireLogin(context);
  const session = sessionOf(login, context.request);
  const found = await selectOrgs(session, wanted);
  if (found.length > 1) {
    const ids = found.map((entry) => entry.id).join(", ");
    throw new AgentError(`"${wanted}" names several organizations; pass the id (${ids})`);
  }
  const org = found[0]!;
  const question = `Delete the organization ${org.name} with its settings, invitations and activity log, for good? [y/N] `;
  if (!flags.yes && !(await (context.confirm ?? confirm)(question))) {
    context.log("Nothing deleted. Pass --yes to skip this question.");
    return 1;
  }
  const password = await context.askPassword(`Master password for ${login.email}: `);
  try {
    await deleteOrg(session, org.id, { email: login.email, password });
  } catch (error) {
    const reason = error instanceof ServerRefusal && error.code && REFUSALS[error.code];
    if (reason) {
      throw new AgentError(`Nothing deleted: ${reason}`);
    }
    throw error;
  }
  context.log(`7key: deleted the organization ${org.name}`);
  return 0;
}
