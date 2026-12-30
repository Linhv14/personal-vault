import { handleOf } from "#core/projects.js";
import { listProjects } from "../agent/session.js";
import { counted, requireSession, selectOrgs, type Context, type Flags } from "./commands.js";

export async function projectList(flags: Flags, context: Context): Promise<number> {
  const session = requireSession(context);
  for (const org of await selectOrgs(session, flags.org)) {
    for (const { teamName, content, secretCount } of await listProjects(session, org)) {
      const environments = content.environments.map((entry) => entry.name).join(", ");
      context.out(
        `${org.name} / ${teamName} / ${content.name}  [${handleOf(content.name)}]  ${environments}  ${counted(secretCount, "secret")}\n`,
      );
    }
  }
  return 0;
}
