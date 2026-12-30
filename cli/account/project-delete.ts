import { AgentError, deleteProject, selectProject, ServerRefusal } from "../agent/session.js";
import { confirm } from "../agent/terminal.js";
import { counted, requireSession, type Context, type Flags } from "./commands.js";

const USAGE = "Usage: 7key project delete <ref> [--org <ref>] [--yes [--force]]";

const REFUSALS: Record<string, string> = {
  "orgs.forbidden": "only organization admins in its team can delete a project",
  "orgs.read_only": "you can only view this project",
};

export async function projectDelete(flags: Flags, context: Context): Promise<number> {
  const [wanted, ...extra] = flags.positional ?? [];
  if (!wanted || extra.length > 0) {
    throw new AgentError(`Pass one project id, handle or name\n${USAGE}`);
  }
  const session = requireSession(context);
  const choice = await selectProject(session, wanted, flags.org);
  const where = `${choice.orgName} / ${choice.teamName} / ${choice.content.name}`;
  const holds = counted(choice.secretCount, "secret");
  if (flags.yes && choice.secretCount > 0 && !flags.force) {
    throw new AgentError(
      `${where} holds ${holds}, which cannot be recovered. Nothing deleted. Pass --force with --yes to delete it anyway.`,
    );
  }
  const question = `Delete ${where} with ${holds} and its repository links, for good? [y/N] `;
  if (!flags.yes && !(await (context.confirm ?? confirm)(question))) {
    context.log("Nothing deleted. Pass --yes to delete without asking.");
    return 1;
  }
  try {
    await deleteProject(session, choice);
  } catch (error) {
    const reason = error instanceof ServerRefusal && error.code && REFUSALS[error.code];
    if (reason) {
      throw new AgentError(`Nothing deleted: ${reason}`);
    }
    throw error;
  }
  context.log(`7key: deleted ${where} (${holds})`);
  return 0;
}
