import { MAX_ENVIRONMENTS, newEnvironment, refersTo } from "#core/projects.js";
import { AgentError, saveProject, selectProject } from "../agent/session.js";
import { findLink } from "./link.js";
import { requireSession, type Context, type Flags } from "./commands.js";

const MAX_NAME = 40;
const USAGE = "Usage: 7key env create <name> [--project <ref>] [--org <ref>]";

export async function envCreate(flags: Flags, context: Context): Promise<number> {
  const [given, ...extra] = flags.positional ?? [];
  const name = given?.trim();
  if (!name || extra.length > 0) {
    throw new AgentError(`Pass one environment name, quoted if it has spaces\n${USAGE}`);
  }
  if (name.length > MAX_NAME) {
    throw new AgentError(`An environment name has at most ${MAX_NAME} characters`);
  }
  const session = requireSession(context);
  const linked = findLink(context.cwd)?.link;
  const wanted = flags.project ?? linked?.projectId;
  if (!wanted) {
    throw new AgentError("This folder is not linked. Run 7key link, or pass --project");
  }
  if (!flags.project && linked && linked.server !== session.server) {
    throw new AgentError(
      `This folder is linked to ${linked.server}, but you are logged in to ${session.server}`,
    );
  }
  const choice = await selectProject(session, wanted, flags.org);
  const { environments } = choice.content;
  const taken = environments.find((entry) => refersTo(name, entry));
  if (taken) {
    throw new AgentError(`${choice.content.name} already has the environment ${taken.name}`);
  }
  if (environments.length >= MAX_ENVIRONMENTS) {
    throw new AgentError(`A project has at most ${MAX_ENVIRONMENTS} environments`);
  }
  await saveProject(session, choice, {
    ...choice.content,
    environments: [...environments, newEnvironment(name)],
  });
  context.log(`7key: created ${choice.content.name} / ${name}`);
  return 0;
}
