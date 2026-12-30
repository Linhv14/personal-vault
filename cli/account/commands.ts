import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { formatDotenv, handleOf, isSecretName, refersTo } from "#core/projects.js";
import { DEFAULT_SERVER } from "#core/brand.js";
import { remember, remembered } from "../agent/config.js";
import {
  AgentError,
  deleteSecrets,
  listOrgs,
  listProjects,
  loadEnvironment,
  noteAccess,
  selectEnvironment,
  ServerRefusal,
  signIn,
  signOut,
  writeSecrets,
  type OrgChoice,
  type Selected,
  type Session,
  type StoredSecret,
} from "../agent/session.js";
import { choose } from "../agent/picker.js";
import { ask, askHidden, confirm } from "../agent/terminal.js";
import {
  loadLogin,
  loginOf,
  saveLogin,
  sessionOf,
  INSECURE_FILE_STORE_FLAG,
  systemKeyring,
  type Keyring,
  type StoredLogin,
} from "./credentials.js";
import { findLink, LINK_FILE, writeLink } from "./link.js";
import { forgetDeadHold, heldLoginMessage, loginHold } from "./login-hold.js";
import { describePlan, parseEnvFile, planImport } from "./env-file.js";
import { injectTemplate, parseReference, type Scope } from "./reference.js";
import { spawnProcess, type RunProcess } from "./process.js";
import { ssoSignIn } from "./sso.js";

export interface Flags {
  email?: string;
  server?: string;
  org?: string;
  team?: string;
  project?: string;
  environment?: string;
  input?: string;
  output?: string;
  force?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  allowEmpty?: boolean;
  insecureFileStore?: boolean;
  sso?: boolean;
  repo?: string;
  branch?: string;
  githubEnvironment?: string;
  noGh?: boolean;
  positional?: string[];
  command: string[];
}

export interface Context {
  env: NodeJS.ProcessEnv;
  cwd: string;
  keyring: Keyring;
  request: typeof fetch;
  log: (line: string) => void;
  out: (text: string) => void;
  ask: (question: string) => Promise<string>;
  askPassword: (question: string) => Promise<string>;
  choose: (title: string, options: string[], flag: string) => Promise<number>;
  confirm?: (question: string) => Promise<boolean>;
  isTTY?: boolean;
  stdinIsTTY?: boolean;
  readInput?: () => Promise<string>;
  openUrl?: (url: string) => void;
  runProcess?: RunProcess;
}

function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function defaultContext(
  env: NodeJS.ProcessEnv,
  options: { insecureFileStore?: boolean } = {},
): Context {
  return {
    env,
    cwd: process.cwd(),
    keyring: systemKeyring(env, options),
    request: fetch,
    log: (line) => console.error(line),
    out: (text) => process.stdout.write(text),
    ask,
    askPassword: askHidden,
    choose,
    confirm,
    isTTY: process.stdout.isTTY === true,
    stdinIsTTY: process.stdin.isTTY === true,
    readInput: readStdin,
    openUrl: openInBrowser,
    runProcess: spawnProcess,
  };
}

export function parseFlags(argv: string[], options: { positional?: boolean } = {}): Flags {
  const flags: Flags = { command: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const value = () => {
      const next = argv[++index];
      if (next === undefined) {
        throw new AgentError(`${arg} needs a value`);
      }
      return next;
    };
    if (arg === "--") {
      flags.command = argv.slice(index + 1);
      break;
    }
    if (arg === "--email") {
      flags.email = value();
    } else if (arg === "--server") {
      flags.server = value();
    } else if (arg === "--org") {
      flags.org = value();
    } else if (arg === "--team") {
      flags.team = value();
    } else if (arg === "--project") {
      flags.project = value();
    } else if (arg === "--env") {
      flags.environment = value();
    } else if (arg === "-i" || arg === "--in") {
      flags.input = value();
    } else if (arg === "-o" || arg === "--out") {
      flags.output = value();
    } else if (arg === "--repo") {
      flags.repo = value();
    } else if (arg === "--branch") {
      flags.branch = value();
    } else if (arg === "--github-env") {
      flags.githubEnvironment = value();
    } else if (arg === "--no-gh") {
      flags.noGh = true;
    } else if (arg === "--sso") {
      flags.sso = true;
    } else if (arg === "--force") {
      flags.force = true;
    } else if (arg === "--dry-run") {
      flags.dryRun = true;
    } else if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
    } else if (arg === "--allow-empty") {
      flags.allowEmpty = true;
    } else if (arg === INSECURE_FILE_STORE_FLAG) {
      flags.insecureFileStore = true;
    } else if (options.positional && (arg === "-" || !arg.startsWith("-"))) {
      flags.positional = [...(flags.positional ?? []), arg];
    } else {
      throw new AgentError(`Unexpected argument: ${arg}`);
    }
  }
  return flags;
}

const date = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

export function currentSession(context: Context): Session | null {
  const login = loadLogin(context.keyring);
  return login ? sessionOf(login, context.request) : null;
}

export function requireSession(context: Context): Session {
  return sessionOf(requireLogin(context), context.request);
}

export function requireLogin(context: Context): StoredLogin {
  if (context.env.SEVENKEY_AGENT === "1") {
    throw new AgentError("7key does not hand out secrets inside 7key agent");
  }
  const login = loadLogin(context.keyring);
  if (login) {
    return login;
  }
  const hold = loginHold(context.env);
  if (hold) {
    forgetDeadHold(context.env);
    throw new AgentError(heldLoginMessage(hold));
  }
  throw new AgentError("Not logged in. Run: 7key login");
}

export async function login(flags: Flags, context: Context): Promise<number> {
  if (context.env.SEVENKEY_AGENT === "1") {
    throw new AgentError("7key login is not available inside 7key agent");
  }
  if (context.keyring.unavailable) {
    throw new AgentError(context.keyring.unavailable);
  }
  const saved = remembered(context.env);
  const server = flags.server ?? context.env.SEVENKEY_SERVER ?? saved.server ?? DEFAULT_SERVER;
  if (flags.sso) {
    const lookup =
      (
        flags.email ??
        context.env.SEVENKEY_EMAIL ??
        (await context.ask(
          saved.email
            ? `Work email or organization identifier [${saved.email}]: `
            : "Work email or organization identifier: ",
        ))
      ).trim() || saved.email;
    if (!lookup) {
      throw new AgentError("A work email or an organization identifier is needed");
    }
    const { email, session } = await ssoSignIn(server, lookup, {
      request: context.request,
      openUrl: context.openUrl ?? openInBrowser,
      log: context.log,
      askPassword: context.askPassword,
    });
    return keepLogin(context, email, session);
  }
  const email =
    (
      flags.email ??
      context.env.SEVENKEY_EMAIL ??
      (await context.ask(saved.email ? `Email [${saved.email}]: ` : "Email: ")) ??
      ""
    ).trim() || saved.email;
  if (!email) {
    throw new AgentError("An email is needed");
  }
  const password = await context.askPassword(`Master password for ${email}: `);
  const session = await signIn(server, email, password, context.request, context.ask);
  return keepLogin(context, email, session);
}

async function keepLogin(context: Context, email: string, session: Session): Promise<number> {
  const previous = currentSession(context);
  if (previous) {
    await signOut(previous);
  }
  const stored = loginOf(session, email);
  saveLogin(context.keyring, stored);
  forgetDeadHold(context.env);
  if (context.keyring.warning) {
    context.log(context.keyring.warning);
  }
  remember(context.env, { email, server: session.server });
  context.log(`Logged in as ${email} on ${session.server}.`);
  context.log(`The session is kept in ${context.keyring.name} until ${date(stored.expiresAt)}.`);
  if (!findLink(context.cwd)) {
    context.log("Next: 7key link, in your project's folder");
  }
  return 0;
}

export async function logout(_flags: Flags, context: Context): Promise<number> {
  const session = currentSession(context);
  if (session) {
    await signOut(session);
  }
  context.keyring.remove();
  context.log(session ? "Logged out." : "Not logged in.");
  return 0;
}

export async function whoami(_flags: Flags, context: Context): Promise<number> {
  const stored = loadLogin(context.keyring);
  if (!stored) {
    const hold = loginHold(context.env);
    forgetDeadHold(context.env);
    context.log(hold ? heldLoginMessage(hold) : "Not logged in. Run: 7key login");
    return 1;
  }
  context.out(`${stored.email} on ${stored.server} (until ${date(stored.expiresAt)})\n`);
  const linked = findLink(context.cwd);
  context.out(
    linked
      ? `Linked: ${linked.link.org} / ${linked.link.project} / ${linked.link.environment} (${linked.file})\n`
      : "This folder is not linked. Run: 7key link\n",
  );
  return 0;
}

export const counted = (count: number, noun: string) =>
  `${count} ${count === 1 ? noun : `${noun}s`}`;

export async function selectOrgs(
  session: Session,
  wanted: string | undefined,
): Promise<OrgChoice[]> {
  const orgs = await listOrgs(session);
  if (!wanted) {
    return orgs;
  }
  const found = orgs.filter((entry) => refersTo(wanted, entry));
  if (found.length === 0) {
    const names = orgs.map((entry) => handleOf(entry.name)).join(", ");
    throw new AgentError(`No organization "${wanted}" (${names})`);
  }
  return found;
}

export async function pick<T>(
  title: string,
  items: T[],
  label: (item: T) => string,
  wanted: string | undefined,
  name: (item: T) => { id: string; name: string },
  context: Context,
  flag: string,
): Promise<T> {
  if (items.length === 0) {
    throw new AgentError(`No ${title.toLowerCase()} to choose from`);
  }
  if (wanted) {
    const found = items.filter((item) => refersTo(wanted, name(item)));
    if (found.length === 1) {
      return found[0]!;
    }
    if (found.length === 0) {
      throw new AgentError(
        `No ${title.toLowerCase()} "${wanted}" (${items.map((item) => handleOf(name(item).name)).join(", ")})`,
      );
    }
    items = found;
  }
  if (items.length === 1) {
    context.log(`${title}: ${label(items[0]!)}`);
    return items[0]!;
  }
  return items[await context.choose(title, items.map(label), flag)]!;
}

export async function link(flags: Flags, context: Context): Promise<number> {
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
  const project = await pick(
    "Project",
    await listProjects(session, org),
    (entry) => `${entry.content.name} (${entry.teamName})  [${handleOf(entry.content.name)}]`,
    flags.project,
    (entry) => ({ id: entry.projectId, name: entry.content.name }),
    context,
    "--project",
  );
  const environment = await pick(
    "Environment",
    project.content.environments,
    (entry) => entry.name,
    flags.environment,
    (entry) => entry,
    context,
    "--env",
  );
  const file = writeLink(context.cwd, {
    server: session.server,
    org: org.name,
    project: project.content.name,
    environment: environment.name,
    orgId: org.id,
    teamId: project.teamId,
    projectId: project.projectId,
    environmentId: environment.id,
  });
  context.log(`Linked to ${org.name} / ${project.content.name} / ${environment.name} (${file}).`);
  context.log(
    `Elsewhere: --project ${handleOf(project.content.name)} --env ${handleOf(environment.name)} (project id ${project.projectId})`,
  );
  context.log(`${LINK_FILE} holds no secrets and can be committed.`);
  context.log("Next: 7key run -- <command>, or 7key agent -- <command>");
  return 0;
}

export async function resolveSelection(
  flags: Flags,
  context: Context,
  session: Session,
): Promise<Selected> {
  if (flags.project) {
    const linked = findLink(context.cwd)?.link;
    const environment = flags.environment ?? linked?.environment;
    if (!environment) {
      throw new AgentError("Pass --env with --project");
    }
    return selectEnvironment(session, flags.project, environment, flags.org);
  }
  const linked = findLink(context.cwd);
  if (!linked) {
    throw new AgentError("This folder is not linked. Run 7key link, or pass --project and --env");
  }
  if (linked.link.server !== session.server) {
    throw new AgentError(
      `${linked.file} points at ${linked.link.server}, but you are logged in to ${session.server}`,
    );
  }
  return loadEnvironment(session, linked.link, flags.environment);
}

export async function runLocal(flags: Flags, context: Context): Promise<number> {
  const [program, ...args] = flags.command;
  if (!program) {
    throw new AgentError("Nothing to run: add -- <command>");
  }
  const session = requireSession(context);
  const selected = await resolveSelection(flags, context, session);
  context.log(
    `7key: ${selected.secrets.length} values from ${selected.projectName} / ${selected.environment.name}`,
  );
  void noteAccess(session, selected, "exported");
  const childEnv: NodeJS.ProcessEnv = { ...context.env };
  for (const name of Object.keys(childEnv)) {
    if (name.startsWith("SEVENKEY_")) {
      delete childEnv[name];
    }
  }
  for (const { name, value } of selected.secrets) {
    childEnv[name] = value;
  }
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: "inherit", env: childEnv });
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
    child.on("error", (error) => {
      context.log(`7key: ${error.message}`);
      resolve(127);
    });
  });
}

export async function dotenvLocal(flags: Flags, context: Context): Promise<number> {
  const session = requireSession(context);
  const selected = await resolveSelection(flags, context, session);
  await noteAccess(session, selected, "exported");
  context.out(formatDotenv(selected.secrets));
  return 0;
}

export async function listSecrets(flags: Flags, context: Context): Promise<number> {
  const session = requireSession(context);
  const selected = await resolveSelection(flags, context, session);
  context.out(
    `${selected.projectName} / ${selected.environment.name}  (--project ${handleOf(selected.projectName)} or ${selected.projectId})\n`,
  );
  for (const secret of selected.secrets) {
    const kind = secret.kind === "variable" ? "variable" : "secret";
    const hosts = secret.hosts?.length ? `  agent: ${secret.hosts.join(", ")}` : "";
    context.out(`  ${secret.name}  (${kind})${hosts}\n`);
  }
  return 0;
}

async function selectScope(
  flags: Flags,
  context: Context,
  session: Session,
  scope: Scope,
): Promise<Selected> {
  return resolveSelection(
    scope.project ? { ...flags, project: scope.project, environment: scope.environment } : flags,
    context,
    session,
  );
}

export async function readSecret(flags: Flags, context: Context): Promise<number> {
  const [text, ...extra] = flags.positional ?? [];
  if (!text || extra.length) {
    throw new AgentError("Usage: 7key read <NAME | 7key://project/env/NAME>");
  }
  const reference = parseReference(text);
  const session = requireSession(context);
  const selected = await selectScope(flags, context, session, reference);
  const secret = selected.secrets.find((entry) => entry.name === reference.name);
  if (!secret) {
    throw new AgentError(
      `No secret "${reference.name}" in ${selected.projectName} / ${selected.environment.name}`,
    );
  }
  await noteAccess(session, selected, "revealed");
  context.out(context.isTTY ? `${secret.value}\n` : secret.value);
  return 0;
}

export async function inject(flags: Flags, context: Context): Promise<number> {
  const target = flags.output ? path.resolve(context.cwd, flags.output) : undefined;
  if (target && !flags.force && existsSync(target)) {
    throw new AgentError(`${flags.output} already exists; pass --force to overwrite it`);
  }
  const session = requireSession(context);
  const template = flags.input
    ? readFileSync(path.resolve(context.cwd, flags.input), "utf8")
    : await (context.readInput ?? readStdin)();
  const result = await injectTemplate(template, (scope) =>
    selectScope(flags, context, session, scope),
  );
  if (result.missing.length) {
    const plural = result.missing.length === 1 ? "reference" : "references";
    throw new AgentError(
      `${result.missing.length} ${plural} not found, nothing written:\n${result.missing.map((entry) => `  ${entry}`).join("\n")}`,
    );
  }
  await Promise.all(result.loaded.map((selected) => noteAccess(session, selected, "injected")));
  if (target) {
    try {
      writeFileSync(target, result.text, { mode: 0o600, flag: flags.force ? "w" : "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new AgentError(`${flags.output} already exists; pass --force to overwrite it`);
      }
      throw error;
    }
    chmodSync(target, 0o600);
  } else {
    context.out(result.text);
  }
  context.log(
    `7key: injected ${result.count} ${result.count === 1 ? "reference" : "references"}${target ? ` into ${flags.output}` : ""}`,
  );
  return 0;
}

const WRITE_REFUSALS: Record<string, string> = {
  "orgs.protected_environment":
    "this environment is protected; turn protection off in the console to write from the CLI",
  "orgs.read_only": "you can only view this project",
  "orgs.secret_limit": "the project would go over its secret limit",
  "orgs.stale_team_key": "the team key changed while 7key was working; run the command again",
  "orgs.rekey_required": "the team key must be rotated in the console first",
};

async function save(session: Session, selected: Selected, writes: StoredSecret[]): Promise<void> {
  try {
    await writeSecrets(session, selected, writes);
  } catch (error) {
    const reason = error instanceof ServerRefusal && error.code && WRITE_REFUSALS[error.code];
    if (reason) {
      throw new AgentError(
        `Nothing more written to ${selected.projectName} / ${selected.environment.name}: ${reason}`,
      );
    }
    throw error;
  }
}

const where = (selected: Selected) => `${selected.projectName} / ${selected.environment.name}`;

export async function importEnv(flags: Flags, context: Context): Promise<number> {
  const [file, ...extra] = flags.positional ?? [];
  if (!file || extra.length) {
    throw new AgentError("Usage: 7key import <file.env | -> [--dry-run] [--yes]");
  }
  const text =
    file === "-"
      ? await (context.readInput ?? readStdin)()
      : readFileSync(path.resolve(context.cwd, file), "utf8");
  const entries = parseEnvFile(text);
  if (entries.length === 0) {
    throw new AgentError(`${file} holds no NAME=VALUE line`);
  }
  const session = requireSession(context);
  const selected = await resolveSelection(flags, context, session);
  const plan = planImport(selected.secrets, entries);
  context.log(`7key: ${file} into ${where(selected)}`);
  for (const line of describePlan(plan)) {
    context.log(line);
  }
  if (plan.writes.length === 0) {
    context.log("Nothing to write.");
    return 0;
  }
  if (flags.dryRun) {
    context.log("Dry run: nothing written.");
    return 0;
  }
  const question = `Write ${plan.writes.length} to ${where(selected)}? [y/N] `;
  if (!flags.yes && !(await (context.confirm ?? confirm)(question))) {
    context.log("Nothing written. Pass --yes to write without asking.");
    return 1;
  }
  await save(session, selected, plan.writes);
  context.log(`7key: wrote ${plan.writes.length} to ${where(selected)}`);
  return 0;
}

async function readValue(name: string, context: Context): Promise<string> {
  if (context.stdinIsTTY) {
    return context.askPassword(`Value for ${name}: `);
  }
  const text = await (context.readInput ?? readStdin)();
  return text.replace(/\r?\n$/, "");
}

export async function setSecret(flags: Flags, context: Context): Promise<number> {
  const [name, ...extra] = flags.positional ?? [];
  if (!name || extra.length) {
    throw new AgentError('Usage: printf %s "$VALUE" | 7key set <NAME>');
  }
  if (!isSecretName(name)) {
    throw new AgentError(
      `${name} is not a valid name (letters, digits, _ . -; starting with a letter or _)`,
    );
  }
  const session = requireSession(context);
  const value = await readValue(name, context);
  if (!value && !flags.allowEmpty) {
    throw new AgentError(`No value for ${name} on stdin; pass --allow-empty to store ""`);
  }
  const selected = await resolveSelection(flags, context, session);
  const plan = planImport(selected.secrets, [{ name, value }]);
  if (plan.unchanged.length) {
    context.log(`7key: ${name} in ${where(selected)} already has this value`);
    return 0;
  }
  await save(session, selected, plan.writes);
  context.log(`7key: ${plan.added.length ? "added" : "updated"} ${name} in ${where(selected)}`);
  return 0;
}

export async function unsetSecrets(flags: Flags, context: Context): Promise<number> {
  const names = flags.positional ?? [];
  if (names.length === 0) {
    throw new AgentError("Usage: 7key unset <NAME…> [--yes]");
  }
  const session = requireSession(context);
  const selected = await resolveSelection(flags, context, session);
  const doomed = selected.secrets.filter((secret) => names.includes(secret.name));
  const missing = names.filter((name) => !doomed.some((secret) => secret.name === name));
  if (missing.length) {
    throw new AgentError(`Not in ${where(selected)}: ${missing.join(", ")}. Nothing deleted.`);
  }
  const question = `Delete ${names.length} from ${where(selected)}: ${names.join(", ")}? [y/N] `;
  if (!flags.yes && !(await (context.confirm ?? confirm)(question))) {
    context.log("Nothing deleted. Pass --yes to delete without asking.");
    return 1;
  }
  await deleteSecrets(
    session,
    selected,
    doomed.map((secret) => secret.id),
  );
  context.log(`7key: deleted ${names.length} from ${where(selected)}`);
  return 0;
}
