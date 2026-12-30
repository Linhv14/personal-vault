import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ciLink, ciLinks, ciUnlink } from "../cli/account/ci-link.js";
import type { Context, Flags } from "../cli/account/commands.js";
import { saveLogin, type Keyring } from "../cli/account/credentials.js";
import type { ProcessResult } from "../cli/account/process.js";
import { AgentError } from "../cli/agent/session.js";
import { toBase64 } from "../src/core/bytes.js";
import { decodeRepoKey, linkKeyContext } from "../src/core/ci.js";
import {
  createIdentity,
  randomKey,
  unwrapForRecipient,
  wrapForRecipient,
  type WrappedForRecipient,
} from "../src/core/identity.js";
import { teamKeyContext } from "../src/core/org-model.js";
import { environmentKey, newProject, sealProject } from "../src/core/projects.js";

const SERVER = "https://vault.test";

interface Posted {
  id: string;
  environmentId: string;
  repository: string;
  branch: string | null;
  githubEnvironment: string | null;
  publicKey: string;
  wrappedKey: WrappedForRecipient;
  generation: number;
}

interface GhCall {
  args: string[];
  input?: string;
}

async function fakeServer(options: { refuse?: string; gh?: (args: string[]) => number } = {}) {
  const identity = await createIdentity();
  const teamKey = randomKey();
  const projectId = crypto.randomUUID();
  const project = newProject("Payments");
  const production = project.environments.find((entry) => entry.name === "Production")!;
  const team = {
    id: "t1",
    name: "Core",
    members: [],
    viewers: [],
    generation: 1,
    rekeyNeeded: false,
    wrappedKey: await wrapForRecipient(identity.publicKey, teamKey, teamKeyContext("t1", 1)),
  };
  const sealedProject = await sealProject(teamKey, projectId, 1, project);
  const linksRoute = `/api/orgs/o1/teams/t1/projects/${projectId}/links`;
  const posted: Posted[] = [];
  const deleted: string[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).slice(SERVER.length);
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (route === "/api/orgs") {
      return reply({ orgs: [{ id: "o1", name: "Acme" }] });
    }
    if (route === "/api/orgs/o1") {
      return reply({
        teams: [team],
        projects: { t1: { generation: 1, projects: [{ id: projectId, sealed: sealedProject }] } },
      });
    }
    if (route.endsWith("/secrets")) {
      return reply({ secrets: [] });
    }
    if (route === linksRoute && init?.method === "POST") {
      if (options.refuse) {
        return reply({ error: "refused", code: options.refuse }, 403);
      }
      posted.push(JSON.parse(String(init.body)) as Posted);
      return reply({ id: posted.at(-1)!.id }, 201);
    }
    if (route === linksRoute) {
      return reply({
        links: posted.map((link) => ({
          ...link,
          createdBy: "a1",
          createdAt: Date.UTC(2026, 11, 1) / 1000,
          lastUsedAt: null,
        })),
      });
    }
    if (route.startsWith(`${linksRoute}/`) && init?.method === "DELETE") {
      deleted.push(route.slice(linksRoute.length + 1));
      return reply({ ok: true });
    }
    return reply({ error: "not found" }, 404);
  }) as typeof fetch;

  let saved: string | null = null;
  const keyring: Keyring = {
    name: "memory",
    read: () => saved,
    write: (value) => {
      saved = value;
    },
    remove: () => {
      saved = null;
    },
  };
  saveLogin(keyring, {
    server: SERVER,
    email: "me@example.com",
    token: "session",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    publicKey: identity.publicKey,
    privateKey: toBase64(identity.privateKey),
  });

  const gh: GhCall[] = [];
  const logged: string[] = [];
  const printed: string[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), "7key-ci-link-"));
  const context = (extra: Partial<Context> = {}): Context => ({
    env: {},
    cwd,
    keyring,
    request,
    log: (line) => logged.push(line),
    out: (text) => printed.push(text),
    ask: async () => "",
    askPassword: async () => {
      throw new Error("no prompt expected");
    },
    choose: async () => 0,
    confirm: async () => true,
    runProcess: async (command, args, input): Promise<ProcessResult> => {
      expect(command).toBe("gh");
      gh.push({ args, input });
      const code = options.gh ? options.gh(args) : 0;
      return { code, stdout: "", stderr: code ? "HTTP 404: Not Found" : "" };
    },
    ...extra,
  });
  const environmentKeyOf = () => environmentKey(project, projectId, production.id);
  return { context, posted, deleted, gh, logged, printed, production, environmentKeyOf };
}

const flags = (extra: Partial<Flags>): Flags => ({
  command: [],
  project: "payments",
  environment: "production",
  repo: "https://github.com/acme/api.git",
  yes: true,
  ...extra,
});

async function refusal(run: Promise<number>): Promise<AgentError> {
  const error = await run.then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(AgentError);
  return error as AgentError;
}

describe("7key ci link against a fake server", () => {
  it("wraps the environment key for a new repository key and stores both with gh", async () => {
    const server = await fakeServer();
    const code = await ciLink(flags({ githubEnvironment: "production" }), server.context());
    expect(code).toBe(0);

    expect(server.posted).toHaveLength(1);
    const link = server.posted[0]!;
    expect(link).toMatchObject({
      environmentId: server.production.id,
      repository: "acme/api",
      branch: null,
      githubEnvironment: "production",
      generation: 1,
    });

    const [status, secret, variable] = server.gh;
    expect(status!.args).toEqual(["auth", "status"]);
    expect(secret!.args).toEqual([
      "secret",
      "set",
      "SEVENKEY_KEY",
      "--repo",
      "acme/api",
      "--env",
      "production",
    ]);
    const repoKey = secret!.input!;
    expect(repoKey).toMatch(/^1pw1\./);
    expect(server.gh.flatMap((call) => call.args).join(" ")).not.toContain(repoKey);
    expect(JSON.stringify(server.posted)).not.toContain(repoKey.split(".")[2]);
    expect(variable!.args).toEqual([
      "variable",
      "set",
      "SEVENKEY_LINK",
      "--repo",
      "acme/api",
      "--env",
      "production",
      "--body",
      `o1.${link.id}`,
    ]);

    const unwrapped = await unwrapForRecipient(
      decodeRepoKey(repoKey),
      link.wrappedKey,
      linkKeyContext(link.id, 1),
    );
    expect(new Uint8Array(unwrapped)).toEqual(await server.environmentKeyOf());
    expect(server.printed.join("")).not.toContain(repoKey);
    expect(server.logged.join("\n")).not.toContain(repoKey);
  });

  it("stores a branch link at repository level", async () => {
    const server = await fakeServer();
    expect(await ciLink(flags({ branch: "main" }), server.context())).toBe(0);
    expect(server.posted[0]).toMatchObject({ branch: "main", githubEnvironment: null });
    expect(server.gh.slice(1).map((call) => call.args.includes("--env"))).toEqual([false, false]);
  });

  it("surfaces the server's refusal and leaves GitHub alone", async () => {
    const server = await fakeServer({ refuse: "orgs.forbidden" });
    const error = await refusal(ciLink(flags({ branch: "main" }), server.context()));
    expect(error.message).toBe(
      "No link created for acme/api: only organization admins can link repositories",
    );
    expect(server.gh.map((call) => call.args[0])).toEqual(["auth"]);
  });

  it("asks first and links nothing on no", async () => {
    const server = await fakeServer();
    const code = await ciLink(
      flags({ branch: "main", yes: false }),
      server.context({ confirm: async () => false }),
    );
    expect(code).toBe(1);
    expect(server.posted).toEqual([]);
  });

  it("refuses without gh outside a terminal before creating anything", async () => {
    const server = await fakeServer({ gh: () => 1 });
    const error = await refusal(
      ciLink(flags({ branch: "main" }), server.context({ isTTY: false })),
    );
    expect(error.message).toMatch(/only shown in a terminal\. Nothing linked/);
    expect(server.posted).toEqual([]);
  });

  it("prints the key and the gh commands in a terminal with --no-gh", async () => {
    const server = await fakeServer();
    const code = await ciLink(
      flags({ githubEnvironment: "prod eu", noGh: true }),
      server.context({ isTTY: true }),
    );
    expect(code).toBe(0);
    expect(server.gh).toEqual([]);
    expect(server.printed.join("")).toMatch(/^1pw1\.\S+\n$/);
    const id = server.posted[0]!.id;
    expect(server.logged).toContain(`SEVENKEY_LINK: o1.${id}`);
    expect(server.logged).toContain(
      "  gh secret set SEVENKEY_KEY --repo acme/api --env 'prod eu'    (paste the key when asked)",
    );
    expect(server.logged).toContain(
      `  gh variable set SEVENKEY_LINK --repo acme/api --env 'prod eu' --body o1.${id}`,
    );
  });

  it("removes the link again when gh cannot store the key", async () => {
    const server = await fakeServer({ gh: (args) => (args[0] === "secret" ? 1 : 0) });
    const error = await refusal(ciLink(flags({ branch: "main" }), server.context()));
    expect(error.message).toContain("gh could not store SEVENKEY_KEY: HTTP 404: Not Found");
    expect(server.deleted).toEqual([server.posted[0]!.id]);
  });

  it("rejects a bad repository or rule before signing in", async () => {
    const server = await fakeServer();
    await refusal(ciLink(flags({ repo: "not a repo", branch: "main" }), server.context()));
    await refusal(
      ciLink(flags({ branch: "main", githubEnvironment: "production" }), server.context()),
    );
    await refusal(ciLink(flags({}), server.context()));
    expect(server.gh).toEqual([]);
  });

  it("unlinks the one matching link", async () => {
    const server = await fakeServer();
    await ciLink(flags({ branch: "main" }), server.context());
    await ciLink(flags({ githubEnvironment: "production" }), server.context());
    const ambiguous = await refusal(ciUnlink(flags({}), server.context()));
    expect(ambiguous.message).toContain("2 links");
    await refusal(ciUnlink(flags({ repo: "acme/other" }), server.context()));
    await refusal(ciUnlink(flags({ environment: "staging" }), server.context()));
    const declined = server.context({ confirm: async () => false });
    expect(await ciUnlink(flags({ branch: "main", yes: false }), declined)).toBe(1);
    expect(server.deleted).toEqual([]);
    expect(await ciUnlink(flags({ branch: "main" }), server.context())).toBe(0);
    expect(server.deleted).toEqual([server.posted[0]!.id]);
  });

  it("lists the project's links", async () => {
    const server = await fakeServer();
    await ciLink(flags({ branch: "main" }), server.context());
    server.printed.length = 0;
    expect(await ciLinks(flags({}), server.context())).toBe(0);
    expect(server.printed).toEqual([
      "acme/api  Production  branch main  created 2026-12-01  never read\n",
    ]);
  });
});
