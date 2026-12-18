import { describe, expect, it } from "vitest";
import {
  importEnv,
  parseFlags,
  setSecret,
  unsetSecrets,
  type Context,
} from "../cli/account/commands.js";
import { saveLogin, type Keyring } from "../cli/account/credentials.js";
import { describePlan, parseEnvFile, planImport } from "../cli/account/env-file.js";
import { AgentError } from "../cli/agent/session.js";
import { toBase64 } from "../src/core/bytes.js";
import type { SealedData } from "../src/core/crypto.js";
import { createIdentity, randomKey, wrapForRecipient } from "../src/core/identity.js";
import { teamKeyContext } from "../src/core/org-model.js";
import {
  newProject,
  openSecret,
  sealProject,
  sealSecret,
  type SecretContent,
} from "../src/core/projects.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SERVER = "https://vault.test";

function errorOf(run: () => unknown): AgentError {
  try {
    run();
  } catch (error) {
    if (error instanceof AgentError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected an AgentError");
}

describe("7key import: .env parsing", () => {
  it("reads quotes, escapes, export, comments and empty values", () => {
    const text = [
      "# a comment",
      "",
      "PLAIN=value",
      "export EXPORTED=yes",
      'DOUBLE="a \\"quoted\\" line\\nnext\\\\end"',
      "SINGLE='no \\n escapes # here'",
      "EMPTY=",
      'EMPTY_QUOTED=""',
      "SPACED =  trimmed   # trailing comment",
      "HASHED=http://x/#anchor",
      'MULTI="first',
      'second"',
      "AFTER=1",
    ].join("\r\n");
    expect(parseEnvFile(text).map(({ name, value, line }) => [name, value, line])).toEqual([
      ["PLAIN", "value", 3],
      ["EXPORTED", "yes", 4],
      ["DOUBLE", 'a "quoted" line\nnext\\end', 5],
      ["SINGLE", "no \\n escapes # here", 6],
      ["EMPTY", "", 7],
      ["EMPTY_QUOTED", "", 8],
      ["SPACED", "trimmed", 9],
      ["HASHED", "http://x/#anchor", 10],
      ["MULTI", "first\nsecond", 11],
      ["AFTER", "1", 13],
    ]);
  });

  it("rejects bad lines by line number without echoing values", () => {
    const cases: [string, RegExp][] = [
      ["A=1\nB=2\nA=sk_live_dup", /^Line 3: A is already set on line 1$/],
      ["OK=1\n9BAD=sk_live_name", /^Line 2: not a valid name/],
      ["sk_live_no_equals", /^Line 1: expected NAME=VALUE$/],
      ['A=1\nB="sk_live_open', /^Line 2: B has a quote that is never closed$/],
      ['A="sk_live_x" trailing', /^Line 1: A has text after its closing quote$/],
    ];
    for (const [text, message] of cases) {
      const error = errorOf(() => parseEnvFile(text));
      expect(error.message).toMatch(message);
      expect(error.message).not.toContain("sk_live");
    }
  });
});

describe("7key import: plan", () => {
  const existing = [
    { id: "id-same", name: "SAME", value: "s" },
    { id: "id-old", name: "OLD", value: "before", note: "kept", hosts: ["api.example.com"] },
    { id: "id-other", name: "UNTOUCHED", value: "u" },
  ];

  it("splits names into added, changed and unchanged, and writes only what differs", () => {
    const plan = planImport(
      existing,
      [
        { name: "SAME", value: "s" },
        { name: "OLD", value: "after" },
        { name: "NEW", value: "n" },
      ],
      () => "id-new",
    );
    expect(plan).toMatchObject({ added: ["NEW"], changed: ["OLD"], unchanged: ["SAME"] });
    expect(plan.writes).toEqual([
      { id: "id-old", name: "OLD", value: "after", note: "kept", hosts: ["api.example.com"] },
      { id: "id-new", name: "NEW", value: "n" },
    ]);
    expect(describePlan(plan)).toEqual([
      "added 1, changed 1, unchanged 1",
      "  added: NEW",
      "  changed: OLD",
      "  unchanged: SAME",
    ]);
  });

  it("parses the write flags", () => {
    expect(
      parseFlags(["x.env", "--dry-run", "-y", "--allow-empty"], { positional: true }),
    ).toMatchObject({ positional: ["x.env"], dryRun: true, yes: true, allowEmpty: true });
  });
});

interface Stored {
  id: string;
  environmentId: string;
  sealed: SealedData;
}

async function fakeVault(initial: SecretContent[], refuse?: string) {
  const identity = await createIdentity();
  const teamKey = randomKey();
  const projectId = crypto.randomUUID();
  const project = newProject("Payments");
  const staging = project.environments.find((entry) => entry.name === "Staging")!;
  const address = (secretId: string) => ({
    projectId,
    generation: 1,
    environmentId: staging.id,
    secretId,
  });
  const stored: Stored[] = [];
  for (const content of initial) {
    const id = crypto.randomUUID();
    stored.push({
      id,
      environmentId: staging.id,
      sealed: await sealSecret(project, address(id), content),
    });
  }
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
  const posted: string[] = [];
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
    if (route.endsWith(`/environments/${staging.id}/secrets`)) {
      return reply({ secrets: stored.map(({ id, sealed }) => ({ id, sealed })) });
    }
    if (
      route === `/api/orgs/o1/teams/t1/projects/${projectId}/secrets` &&
      init?.method === "POST"
    ) {
      const body = String(init.body);
      posted.push(body);
      if (refuse) {
        return reply({ error: "refused", code: refuse }, 403);
      }
      const { secrets } = JSON.parse(body) as { secrets: Stored[] };
      for (const secret of secrets) {
        const index = stored.findIndex((entry) => entry.id === secret.id);
        stored.splice(index === -1 ? stored.length : index, index === -1 ? 0 : 1, secret);
      }
      return reply({ ids: secrets.map((secret) => secret.id) });
    }
    if (
      route === `/api/orgs/o1/teams/t1/projects/${projectId}/secrets/delete` &&
      init?.method === "POST"
    ) {
      const body = String(init.body);
      posted.push(body);
      const { ids } = JSON.parse(body) as { ids: string[] };
      for (const id of ids) {
        stored.splice(
          stored.findIndex((entry) => entry.id === id),
          1,
        );
      }
      return reply({ deleted: ids.length });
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

  const printed: string[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), "7key-import-"));
  const context = (extra: Partial<Context> = {}): Context => ({
    env: {},
    cwd,
    keyring,
    request,
    log: (line) => printed.push(line),
    out: (text) => printed.push(text),
    ask: async () => "",
    askPassword: async () => {
      throw new Error("no prompt expected");
    },
    choose: async () => 0,
    confirm: async () => true,
    ...extra,
  });
  const values = async () =>
    Object.fromEntries(
      await Promise.all(
        stored.map(async ({ id, sealed }) => {
          const content = await openSecret(project, address(id), sealed);
          return [content.name, content] as const;
        }),
      ),
    );
  const file = (text: string) => {
    writeFileSync(path.join(cwd, "in.env"), text);
    return "in.env";
  };
  return { context, posted, printed, values, file };
}

const target = { command: [], project: "payments", environment: "staging" };

describe("7key import and set against a fake server", () => {
  it("shows the plan by name on --dry-run and writes nothing", async () => {
    const vault = await fakeVault([{ name: "KEEP", value: "keep-value" }]);
    const code = await importEnv(
      { ...target, dryRun: true, positional: [vault.file("NEW=sk_live_new\nKEEP=keep-value\n")] },
      vault.context(),
    );
    expect(code).toBe(0);
    expect(vault.posted).toEqual([]);
    expect(vault.printed).toContain("added 1, changed 0, unchanged 1");
    expect(vault.printed).toContain("  added: NEW");
    expect(vault.printed.join("\n")).not.toMatch(/sk_live_new|keep-value/);
  });

  it("upserts sealed values, keeps names the file lacks and never prints a value", async () => {
    const vault = await fakeVault([
      { name: "OLD", value: "old-value", note: "a note", hosts: ["api.example.com"] },
      { name: "OTHER", value: "other-value" },
    ]);
    const code = await importEnv(
      {
        ...target,
        yes: true,
        positional: [vault.file('OLD=sk_live_changed\nNEW="sk live new"\n')],
      },
      vault.context({
        confirm: async () => {
          throw new Error("--yes must not ask");
        },
      }),
    );
    expect(code).toBe(0);
    expect(vault.posted).toHaveLength(1);
    expect(vault.posted[0]).not.toMatch(/sk_live_changed|sk live new|OLD|NEW/);
    const after = await vault.values();
    expect(after.OLD).toEqual({
      name: "OLD",
      value: "sk_live_changed",
      note: "a note",
      hosts: ["api.example.com"],
    });
    expect(after.NEW).toEqual({ name: "NEW", value: "sk live new" });
    expect(after.OTHER?.value).toBe("other-value");
    expect(vault.printed.join("\n")).not.toMatch(/sk_live_changed|sk live new|old-value/);
  });

  it("writes nothing when the confirmation is declined", async () => {
    const vault = await fakeVault([]);
    const code = await importEnv(
      { ...target, positional: [vault.file("A=1\n")] },
      vault.context({ confirm: async () => false }),
    );
    expect(code).toBe(1);
    expect(vault.posted).toEqual([]);
  });

  it("names the reason when the server refuses the write", async () => {
    const vault = await fakeVault([], "orgs.protected_environment");
    await expect(
      importEnv({ ...target, yes: true, positional: [vault.file("A=1\n")] }, vault.context()),
    ).rejects.toThrow(/protected/);
  });

  it("set reads the value from stdin without its trailing newline", async () => {
    const vault = await fakeVault([{ name: "TOKEN", value: "before" }]);
    const code = await setSecret(
      { ...target, positional: ["TOKEN"] },
      vault.context({ readInput: async () => "sk_live_piped\n" }),
    );
    expect(code).toBe(0);
    expect((await vault.values()).TOKEN?.value).toBe("sk_live_piped");
    expect(vault.printed.join("\n")).not.toContain("sk_live_piped");
    expect(vault.printed.join("\n")).toContain("updated TOKEN");
  });

  it("set refuses an empty stdin unless --allow-empty", async () => {
    const vault = await fakeVault([]);
    await expect(
      setSecret(
        { ...target, positional: ["BLANK"] },
        vault.context({ readInput: async () => "\n" }),
      ),
    ).rejects.toThrow("--allow-empty");
    expect(vault.posted).toEqual([]);
    await setSecret(
      { ...target, allowEmpty: true, positional: ["BLANK"] },
      vault.context({ readInput: async () => "" }),
    );
    expect((await vault.values()).BLANK?.value).toBe("");
  });

  it("unset deletes only the named secrets after confirming", async () => {
    const vault = await fakeVault([
      { name: "KEEP", value: "k" },
      { name: "OLD_A", value: "a" },
      { name: "OLD_B", value: "b" },
    ]);
    const code = await unsetSecrets({ ...target, positional: ["OLD_A", "OLD_B"] }, vault.context());
    expect(code).toBe(0);
    expect(Object.keys(await vault.values())).toEqual(["KEEP"]);
  });

  it("unset deletes nothing when a name is missing or the confirmation is declined", async () => {
    const vault = await fakeVault([{ name: "OLD_A", value: "a" }]);
    await expect(
      unsetSecrets({ ...target, positional: ["OLD_A", "GHOST"] }, vault.context()),
    ).rejects.toThrow("GHOST");
    const declined = await unsetSecrets(
      { ...target, positional: ["OLD_A"] },
      vault.context({ confirm: async () => false }),
    );
    expect(declined).toBe(1);
    expect(vault.posted).toEqual([]);
  });

  it("accepts - as the stdin file argument", () => {
    expect(parseFlags(["-"], { positional: true }).positional).toEqual(["-"]);
  });

  it("import - reads the .env from stdin", async () => {
    const vault = await fakeVault([]);
    const code = await importEnv(
      { ...target, yes: true, positional: ["-"] },
      vault.context({ readInput: async () => "PIPED=from_stdin\n" }),
    );
    expect(code).toBe(0);
    expect((await vault.values()).PIPED?.value).toBe("from_stdin");
  });
});
