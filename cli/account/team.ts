import { handleOf, refersTo } from "#core/projects.js";
import {
  AgentError,
  createTeam,
  listOrgs,
  listTeamNames,
  ServerRefusal,
} from "../agent/session.js";
import { pick, requireSession, selectOrgs, type Context, type Flags } from "./commands.js";

const MAX_NAME = 80;
const USAGE = "Usage: 7key team create <name> [--org <ref>]";

const REFUSALS: Record<string, (params: Record<string, unknown>) => string> = {
  "orgs.forbidden": () => "only organization admins can create teams",
  "orgs.team_limit": (params) => `the plan allows at most ${String(params.limit)} teams`,
};

export async function teamCreate(flags: Flags, context: Context): Promise<number> {
  const [given, ...extra] = flags.positional ?? [];
  const name = given?.trim();
  if (!name || extra.length > 0) {
    throw new AgentError(`Pass one team name, quoted if it has spaces\n${USAGE}`);
  }
  if (name.length > MAX_NAME) {
    throw new AgentError(`A team name has at most ${MAX_NAME} characters`);
  }
  const session = requireSession(context);
  const org = await pick(
    "Organization",
    await listOrgs(session),
    (entry) => `${entry.name}  [${handleOf(entry.name)}]`,
    flags.org,
    (entry) => entry,
    context,
    "--org",
  );
  const taken = (await listTeamNames(session, org.id)).find((entry) => refersTo(name, entry));
  if (taken) {
    throw new AgentError(`${org.name} already has the team ${taken.name}`);
  }
  try {
    await createTeam(session, org.id, name);
  } catch (error) {
    const reason =
      error instanceof ServerRefusal && error.code && REFUSALS[error.code]?.(error.params);
    if (reason) {
      throw new AgentError(`No team created in ${org.name}: ${reason}`);
    }
    throw error;
  }
  context.log(`7key: created ${org.name} / ${name}, with you as its only member`);
  return 0;
}

export async function teamList(flags: Flags, context: Context): Promise<number> {
  const session = requireSession(context);
  for (const org of await selectOrgs(session, flags.org)) {
    for (const team of await listTeamNames(session, org.id)) {
      const access = team.joined ? "" : "  (you are not in this team)";
      context.out(`${org.name} / ${team.name}  [${handleOf(team.name)}]${access}\n`);
    }
  }
  return 0;
}
