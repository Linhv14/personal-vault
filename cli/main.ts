import { spawn } from "node:child_process";
import { formatDotenv } from "#core/projects.js";
import {
  defaultContext,
  dotenvLocal,
  importEnv,
  inject,
  link,
  listSecrets,
  login,
  logout,
  parseFlags,
  readSecret,
  runLocal,
  setSecret,
  unsetSecrets,
  whoami,
  type Context,
  type Flags,
} from "./account/commands.js";
import { ciLink, ciLinks, ciUnlink } from "./account/ci-link.js";
import { envCreate } from "./account/env-create.js";
import { orgDelete, orgList } from "./account/org.js";
import { projectCreate } from "./account/project-create.js";
import { projectDelete } from "./account/project-delete.js";
import { projectList } from "./account/project-list.js";
import { teamCreate, teamList } from "./account/team.js";
import { AgentError } from "./agent/session.js";
import { agentMain } from "./agent/main.js";
import { mcpMain } from "./mcp/main.js";
import { CLI_VERSION } from "./version.js";
import { CiError, DEFAULT_SERVER, exportToGithubEnv, fetchSecrets } from "./ci-client.js";

const USAGE = `Usage: 7key <command> [options]

On your computer
  login               Sign in once; the session stays in the system keychain
  login --sso         Sign in through your organization's identity provider
  link                Pick the organization, project and environment for this folder
  run -- <command…>   Run a command with the linked secrets in its environment
  dotenv              Print the linked secrets as a .env file
  secrets             List the linked secrets by name, without values
  read <reference>    Print one value: NAME, or 7key://<project>/<env>/<NAME>
  inject [-i <file>] [-o <file>] [--force]
                      Fill {{ 7key:NAME }} and {{ 7key://<project>/<env>/<NAME> }}
                      in a template (stdin by default); -o writes a 0600 file
  import <file.env | -> [--dry-run] [--yes]
                      Add and update the linked secrets from a .env file;
                      prints names only, keeps names the file does not have;
                      - reads the .env from stdin
  set <NAME> [--allow-empty]
                      Store one value read from stdin (hidden prompt in a
                      terminal), so it stays out of the command line
  unset <NAME…> [--yes]
                      Delete the named secrets from the linked environment
  agent -- <command…> Let an AI agent use secrets it cannot see (7key agent --help)
  mcp                 Serve the same to an AI agent over MCP (7key mcp --help)
  org list            List your organizations with your role and their id
  org delete <ref> [--yes]
                      Delete an organization you own for good, once it has no
                      teams and no other members; asks for the master password
  team create <name> [--org <ref>]
                      Create a team, with you as its only member
  team list [--org <ref>]
                      List the teams of your organizations
  project list [--org <ref>]
                      List your projects with their team and environments
  project create <name> [--org <ref>] [--team <ref>]
                      Create a project with Development, Staging and
                      Production environments
  project delete <ref> [--org <ref>] [--yes [--force]]
                      Delete a project for good; --yes alone only deletes
                      one without secrets
  env create <name> [--project <ref>]
                      Add an environment to the project
  ci link --repo <owner/repo> (--branch <name> | --github-env <name>)
         [--no-gh] [--yes]
                      Link a GitHub repository to the environment: the key is
                      made here and stored with gh as the SEVENKEY_KEY secret,
                      the link as the SEVENKEY_LINK variable (on the GitHub
                      environment with --github-env, else on the repository)
  ci links            List the repositories linked to the project
  ci unlink --repo <owner/repo> [--branch <name> | --github-env <name>] [--yes]
                      Stop a repository from reading the environment
  whoami | logout | --version
  login --insecure-file-store
                      Without a system keyring, keep the session in a plain
                      0600 file (or set SEVENKEY_INSECURE_FILE_STORE=1)

  --project <ref> --env <ref> [--org <ref>]   use another project; a ref is the
                      id, the handle (trust1-portal) or the name
  --env <ref> alone   switch the environment of the linked project

In GitHub Actions (SEVENKEY_LINK and SEVENKEY_KEY set)
  run -- <command…>   Run a command with the repository's secrets
  env                 Export the secrets to later steps
  dotenv              Print the secrets as a .env file

Options
  --link <ref>        Repository link, as shown in the 7key console (or SEVENKEY_LINK)
  --server <url>      7key server (or SEVENKEY_SERVER, default ${DEFAULT_SERVER})
`;

type Command = (flags: Flags, context: Context) => Promise<number>;

const LOCAL: Record<string, Command> = {
  login,
  logout,
  whoami,
  link,
  run: runLocal,
  dotenv: dotenvLocal,
  secrets: listSecrets,
  read: readSecret,
  inject,
  import: importEnv,
  set: setSecret,
  unset: unsetSecrets,
};

const POSITIONAL = new Set(["read", "import", "set", "unset"]);

const GROUPS: Record<string, { positional: boolean; commands: Record<string, Command> }> = {
  ci: { positional: false, commands: { link: ciLink, links: ciLinks, unlink: ciUnlink } },
  org: { positional: true, commands: { list: orgList, delete: orgDelete } },
  team: { positional: true, commands: { create: teamCreate, list: teamList } },
  project: {
    positional: true,
    commands: { create: projectCreate, list: projectList, delete: projectDelete },
  },
  env: { positional: true, commands: { create: envCreate } },
};

interface Parsed {
  command: string | undefined;
  link: string | undefined;
  server: string;
  rest: string[];
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Parsed {
  const parsed: Parsed = {
    command: undefined,
    link: env.SEVENKEY_LINK,
    server: env.SEVENKEY_SERVER ?? DEFAULT_SERVER,
    rest: [],
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") {
      parsed.rest = argv.slice(index + 1);
      break;
    }
    if (arg === "--link") {
      parsed.link = argv[++index];
    } else if (arg === "--server") {
      parsed.server = argv[++index] ?? parsed.server;
    } else if (!parsed.command) {
      parsed.command = arg;
    } else {
      throw new CiError(`Unexpected argument: ${arg}`);
    }
  }
  return parsed;
}

function ciMode(argv: string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes("--link") || Boolean(env.SEVENKEY_LINK) || Boolean(env.SEVENKEY_KEY);
}

export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  write: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    write(`7key ${CLI_VERSION}`);
    return 0;
  }
  if (argv[0] === "agent") {
    return agentMain(argv.slice(1), env);
  }
  if (argv[0] === "mcp") {
    return mcpMain(argv.slice(1), env);
  }
  const group = argv[0] ? GROUPS[argv[0]] : undefined;
  if (group && (argv[0] !== "env" || argv[1] === "create")) {
    const command = argv[1] ? group.commands[argv[1]] : undefined;
    if (!command) {
      const names = Object.keys(group.commands).join(" | ");
      throw new AgentError(`Usage: 7key ${argv[0]} <${names}>. See: 7key --help`);
    }
    const flags = parseFlags(argv.slice(2), { positional: group.positional });
    return command(flags, defaultContext(env, { insecureFileStore: flags.insecureFileStore }));
  }
  const local = argv[0] ? LOCAL[argv[0]] : undefined;
  const ciCommand = argv[0] === "run" || argv[0] === "dotenv";
  if (local && !(ciCommand && ciMode(argv, env))) {
    const flags = parseFlags(argv.slice(1), { positional: POSITIONAL.has(argv[0]!) });
    return local(flags, defaultContext(env, { insecureFileStore: flags.insecureFileStore }));
  }
  const { command, link, server, rest } = parseArgs(argv, env);
  if (!command || command === "help" || command === "--help") {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  if (!link) {
    throw new CiError("Pass --link or set SEVENKEY_LINK");
  }
  const repoKey = env.SEVENKEY_KEY;
  if (!repoKey) {
    throw new CiError("Set SEVENKEY_KEY to the repository key from the 7key console");
  }
  const secrets = await fetchSecrets({ server, link, repoKey, env });

  switch (command) {
    case "dotenv":
      process.stdout.write(formatDotenv(secrets));
      return 0;
    case "env":
      await exportToGithubEnv(secrets, env, write);
      write(`7key: exported ${secrets.length} values`);
      return 0;
    case "run": {
      const [program, ...args] = rest;
      if (!program) {
        throw new CiError("Nothing to run: add -- <command>");
      }
      const childEnv = { ...env };
      delete childEnv.SEVENKEY_KEY;
      for (const { name, value } of secrets) {
        childEnv[name] = value;
      }
      return new Promise((resolve) => {
        const child = spawn(program, args, { stdio: "inherit", env: childEnv });
        child.on("close", (code) => resolve(code ?? 1));
        child.on("error", (error) => {
          console.error(`7key: ${error.message}`);
          resolve(127);
        });
      });
    }
    default:
      throw new CiError(`Unknown command: ${command}\n\n${USAGE}`);
  }
}
