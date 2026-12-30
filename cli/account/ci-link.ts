import {
  encodeRepoKey,
  isBranch,
  isGithubEnvironment,
  linkKeyContext,
  linkReference,
  parseRepository,
} from "#core/ci.js";
import { createIdentity, wrapForRecipient } from "#core/identity.js";
import { environmentKey } from "#core/projects.js";
import { AgentError, call, ServerRefusal, type Selected, type Session } from "../agent/session.js";
import { confirm } from "../agent/terminal.js";
import { requireSession, resolveSelection, type Context, type Flags } from "./commands.js";
import { spawnProcess } from "./process.js";

interface LinkTarget {
  repository: string;
  branch: string | null;
  githubEnvironment: string | null;
}

interface RepoLink extends LinkTarget {
  id: string;
  environmentId: string;
  createdAt: number;
  lastUsedAt: number | null;
}

const LINK_REFUSALS: Record<string, (params: Record<string, unknown>) => string> = {
  "orgs.forbidden": () => "only organization admins can link repositories",
  "orgs.not_found": () => "the project is gone, or you are not in its team",
  "orgs.link_limit": (params) => `a project links at most ${String(params.limit)} repositories`,
  "orgs.invalid_link": () => "the server did not accept this repository or rule",
  "orgs.stale_team_key": () => "the team key changed while 7key was working; run the command again",
  "orgs.rekey_required": () => "the team key must be rotated in the console first",
};

const USAGE =
  "Usage: 7key ci link --repo <owner/repo> (--branch <name> | --github-env <name>) [--project <ref> --env <ref>] [--no-gh] [--yes]";

const linksPath = (selected: Selected) =>
  `/api/orgs/${selected.orgId}/teams/${selected.teamId}/projects/${selected.projectId}/links`;

const date = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

const allowed = (link: LinkTarget) =>
  link.branch !== null ? `branch ${link.branch}` : `GitHub environment ${link.githubEnvironment}`;

function targetOf(flags: Flags): LinkTarget {
  const repository = parseRepository(flags.repo);
  if (repository === null) {
    throw new AgentError(`Pass --repo owner/repo or a GitHub URL\n${USAGE}`);
  }
  if ((flags.branch === undefined) === (flags.githubEnvironment === undefined)) {
    throw new AgentError(`Pass exactly one of --branch or --github-env\n${USAGE}`);
  }
  const { branch, githubEnvironment } = flags;
  if (branch !== undefined && !isBranch(branch)) {
    throw new AgentError(`Not a valid branch name: --branch ${String(branch)}`);
  }
  if (githubEnvironment !== undefined && !isGithubEnvironment(githubEnvironment)) {
    throw new AgentError(
      `Not a valid GitHub environment name: --github-env ${String(githubEnvironment)}`,
    );
  }
  return {
    repository,
    branch: branch ?? null,
    githubEnvironment: githubEnvironment ?? null,
  };
}

function ghScope(target: LinkTarget): string[] {
  return [
    "--repo",
    target.repository,
    ...(target.githubEnvironment === null ? [] : ["--env", target.githubEnvironment]),
  ];
}

function quoted(args: string[]): string {
  return args.map((arg) => (/^[\w./:@-]+$/.test(arg) ? arg : `'${arg}'`)).join(" ");
}

async function createLink(
  session: Session,
  selected: Selected,
  target: LinkTarget,
): Promise<{ id: string; reference: string; repoKey: string }> {
  const id = crypto.randomUUID();
  const repo = await createIdentity();
  const wrappedKey = await wrapForRecipient(
    repo.publicKey,
    await environmentKey(selected.project, selected.projectId, selected.environment.id),
    linkKeyContext(id, selected.generation),
  );
  try {
    await call(session.request, session.server, linksPath(selected), {
      method: "POST",
      token: session.token,
      body: JSON.stringify({
        id,
        environmentId: selected.environment.id,
        ...target,
        publicKey: repo.publicKey,
        wrappedKey,
        generation: selected.generation,
      }),
    });
  } catch (error) {
    const reason =
      error instanceof ServerRefusal && error.code && LINK_REFUSALS[error.code]?.(error.params);
    if (reason) {
      throw new AgentError(`No link created for ${target.repository}: ${reason}`);
    }
    throw error;
  }
  return { id, reference: linkReference(selected.orgId, id), repoKey: encodeRepoKey(repo) };
}

async function fetchLinks(session: Session, selected: Selected): Promise<RepoLink[]> {
  const { links } = await call<{ links: RepoLink[] }>(
    session.request,
    session.server,
    linksPath(selected),
    { token: session.token },
  );
  return links;
}

async function removeLink(session: Session, selected: Selected, id: string): Promise<void> {
  await call(session.request, session.server, `${linksPath(selected)}/${id}`, {
    method: "DELETE",
    token: session.token,
  });
}

export async function ciLink(flags: Flags, context: Context): Promise<number> {
  const target = targetOf(flags);
  const session = requireSession(context);
  const run = context.runProcess ?? spawnProcess;
  const useGh = !flags.noGh && (await run("gh", ["auth", "status"])).code === 0;
  if (!useGh && !context.isTTY) {
    throw new AgentError(
      `${flags.noGh ? "--no-gh" : "gh is missing or not logged in"}, and the repository key is only shown in a terminal. Nothing linked. Rerun in a terminal, or with gh installed and logged in (gh auth login).`,
    );
  }
  const selected = await resolveSelection(flags, context, session);
  const where = `${selected.projectName} / ${selected.environment.name}`;
  context.log(`Repository: ${target.repository}`);
  context.log(`Reads:      ${where}`);
  context.log(`Allowed:    ${allowed(target)}`);
  if (useGh) {
    context.log(
      `GitHub:     SEVENKEY_KEY secret and SEVENKEY_LINK variable on ${target.githubEnvironment === null ? "the repository" : `environment ${target.githubEnvironment}`}`,
    );
  }
  const question = `Link ${target.repository} to ${where}? [y/N] `;
  if (!flags.yes && !(await (context.confirm ?? confirm)(question))) {
    context.log("Nothing linked. Pass --yes to link without asking.");
    return 1;
  }
  const created = await createLink(session, selected, target);
  const secretArgs = ["secret", "set", "SEVENKEY_KEY", ...ghScope(target)];
  const variableArgs = [
    "variable",
    "set",
    "SEVENKEY_LINK",
    ...ghScope(target),
    "--body",
    created.reference,
  ];
  if (!useGh) {
    context.log(`7key: linked ${target.repository} to ${where}`);
    context.log(`SEVENKEY_LINK: ${created.reference}`);
    context.log("SEVENKEY_KEY, shown once (7key does not keep it):");
    context.out(`${created.repoKey}\n`);
    context.log("Store both in GitHub:");
    context.log(`  gh ${quoted(secretArgs)}    (paste the key when asked)`);
    context.log(`  gh ${quoted(variableArgs)}`);
    return 0;
  }
  const secret = await run("gh", secretArgs, created.repoKey);
  if (secret.code !== 0) {
    const removed = await removeLink(session, selected, created.id).then(
      () => "The link was removed again.",
      () => "Unlink it in the console: its key was never stored.",
    );
    throw new AgentError(`gh could not store SEVENKEY_KEY: ${secret.stderr.trim()}\n${removed}`);
  }
  const variable = await run("gh", variableArgs);
  if (variable.code !== 0) {
    context.log(`7key: linked ${target.repository} and stored SEVENKEY_KEY,`);
    context.log(`but gh could not set SEVENKEY_LINK: ${variable.stderr.trim()}`);
    context.log(`Set it yourself: gh ${quoted(variableArgs)}`);
    return 1;
  }
  context.log(`7key: linked ${target.repository} to ${where} (${allowed(target)})`);
  context.log(
    `Stored SEVENKEY_KEY and SEVENKEY_LINK=${created.reference} in GitHub. In the workflow: link: \${{ vars.SEVENKEY_LINK }}, key: \${{ secrets.SEVENKEY_KEY }}`,
  );
  return 0;
}

const UNLINK_USAGE =
  "Usage: 7key ci unlink --repo <owner/repo> [--branch <name> | --github-env <name>] [--project <ref> --env <ref>] [--yes]";

export async function ciUnlink(flags: Flags, context: Context): Promise<number> {
  const repository = parseRepository(flags.repo);
  if (repository === null) {
    throw new AgentError(`Pass --repo owner/repo or a GitHub URL\n${UNLINK_USAGE}`);
  }
  const session = requireSession(context);
  const selected = await resolveSelection(flags, context, session);
  const where = `${selected.projectName} / ${selected.environment.name}`;
  const found = (await fetchLinks(session, selected)).filter(
    (link) =>
      link.repository.toLowerCase() === repository.toLowerCase() &&
      link.environmentId === selected.environment.id &&
      (flags.branch === undefined || link.branch === flags.branch) &&
      (flags.githubEnvironment === undefined || link.githubEnvironment === flags.githubEnvironment),
  );
  const [link, ...others] = found;
  if (!link) {
    throw new AgentError(`${repository} is not linked to ${where}. See: 7key ci links`);
  }
  if (others.length > 0) {
    throw new AgentError(
      `${repository} has ${found.length} links to ${where} (${found.map(allowed).join(", ")}); pass --branch or --github-env`,
    );
  }
  const question = `Unlink ${repository} (${allowed(link)}) from ${where}? Its workflows lose access at once. [y/N] `;
  if (!flags.yes && !(await (context.confirm ?? confirm)(question))) {
    context.log("Nothing unlinked. Pass --yes to unlink without asking.");
    return 1;
  }
  await removeLink(session, selected, link.id);
  context.log(`7key: unlinked ${repository} (${allowed(link)}) from ${where}`);
  context.log("SEVENKEY_KEY and SEVENKEY_LINK are still stored in GitHub, but open nothing now.");
  return 0;
}

export async function ciLinks(flags: Flags, context: Context): Promise<number> {
  const session = requireSession(context);
  const selected = await resolveSelection(flags, context, session);
  const links = await fetchLinks(session, selected);
  if (links.length === 0) {
    context.log(`No repository is linked to ${selected.projectName}.`);
    return 0;
  }
  const envName = (id: string) =>
    selected.project.environments.find((entry) => entry.id === id)?.name ?? "?";
  for (const link of links) {
    const used = link.lastUsedAt ? `last read ${date(link.lastUsedAt)}` : "never read";
    context.out(
      `${link.repository}  ${envName(link.environmentId)}  ${allowed(link)}  created ${date(link.createdAt)}  ${used}\n`,
    );
  }
  return 0;
}
