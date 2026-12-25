import { handleOf, newProject, refersTo } from "#core/projects.js";
import { AgentError, createProject, listOrgs, listProjects, listTeams } from "../agent/session.js";
import { pick, requireSession, type Context, type Flags } from "./commands.js";

const MAX_NAME = 80;
const USAGE = "Usage: 7key project create <name> [--org <ref>] [--team <ref>]";

export async function projectCreate(flags: Flags, context: Context): Promise<number> {
  const [given, ...extra] = flags.positional ?? [];
  const name = given?.trim();
  if (!name || extra.length > 0) {
    throw new AgentError(`Pass one project name, quoted if it has spaces\n${USAGE}`);
  }
  if (name.length > MAX_NAME) {
    throw new AgentError(`A project name has at most ${MAX_NAME} characters`);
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
  const taken = (await listProjects(session, org)).find((entry) =>
    refersTo(name, { id: entry.projectId, name: entry.content.name }),
  );
  if (taken) {
    throw new AgentError(`${org.name} already has the project ${taken.content.name}`);
  }
  const team = await pick(
    "Team",
    await listTeams(session, org.id),
    (entry) => `${entry.name}  [${handleOf(entry.name)}]`,
    flags.team,
    (entry) => entry,
    context,
    "--team",
  );
  const content = newProject(name);
  await createProject(session, org.id, team, content);
  const environments = content.environments.map((entry) => entry.name).join(", ");
  context.log(`7key: created ${org.name} / ${team.name} / ${name} (${environments})`);
  return 0;
}
