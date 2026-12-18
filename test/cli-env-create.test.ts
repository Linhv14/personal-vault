import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Context } from "../cli/account/commands.js";
import { saveLogin, type Keyring } from "../cli/account/credentials.js";
import { envCreate } from "../cli/account/env-create.js";
import { toBase64 } from "../src/core/bytes.js";
import type { SealedData } from "../src/core/crypto.js";
import { createIdentity, randomKey, wrapForRecipient } from "../src/core/identity.js";
import { teamKeyContext } from "../src/core/org-model.js";
import {
  MAX_ENVIRONMENTS,
  newEnvironment,
  newProject,
  openProject,
  sealProject,
} from "../src/core/projects.js";

const SERVER = "https://vault.test";
const GENERATION = 3;

async function fakeProject(extraEnvironments = 0) {
  const identity = await createIdentity();
  const teamKey = randomKey();
  const id = crypto.randomUUID();
  const before = newProject("Payments");
  for (let index = 0; index < extraEnvironments; index++) {
    before.environments.push(newEnvironment(`Extra ${index}`));
  }
  const sealed = await sealProject(teamKey, id, GENERATION, before);
  const wrappedKey = await wrapForRecipient(
    identity.publicKey,
    teamKey,
    teamKeyContext("t1", GENERATION),
  );
  const puts: { sealed: SealedData; generation: number }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).slice(SERVER.length);
    if (route === "/api/orgs") {
      return Response.json({ orgs: [{ id: "o1", name: "Acme" }] });
    }
    if (route === "/api/orgs/o1") {
      return Response.json({
        teams: [{ id: "t1", name: "Core", wrappedKey }],
        projects: { t1: { generation: GENERATION, projects: [{ id, sealed }] } },
      });
    }
    if (route === `/api/orgs/o1/teams/t1/projects/${id}` && init?.method === "PUT") {
      puts.push(JSON.parse(String(init.body)) as (typeof puts)[number]);
      return Response.json({ ok: true });
    }
    return Response.json({ error: "not found" }, { status: 404 });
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
  const context = {
    env: {},
    cwd: mkdtempSync(path.join(tmpdir(), "7key-env-")),
    keyring,
    request,
    log: () => {},
    out: () => {},
  } as unknown as Context;
  const create = (...positional: string[]) =>
    envCreate({ command: [], project: "payments", positional }, context);
  const opened = () => openProject(teamKey, id, GENERATION, puts[0]!.sealed);
  return { before, create, opened, puts, context };
}

describe("7key env create", () => {
  it("adds the environment and keeps the project key, name and other environments", async () => {
    const project = await fakeProject();
    expect(await project.create(" Webhook Production ")).toBe(0);
    expect(project.puts).toHaveLength(1);
    expect(project.puts[0]!.generation).toBe(GENERATION);
    const after = await project.opened();
    expect(after.environments.slice(0, -1)).toEqual(project.before.environments);
    expect(after.environments.at(-1)!.name).toBe("Webhook Production");
    expect({ ...after, environments: [] }).toEqual({ ...project.before, environments: [] });
  });

  it("writes nothing for a missing, repeated or ambiguous name", async () => {
    const project = await fakeProject();
    await expect(project.create()).rejects.toThrow(/Pass one environment name/);
    await expect(project.create("Webhook", "Production")).rejects.toThrow(/quoted/);
    await expect(project.create("x".repeat(41))).rejects.toThrow(/at most 40/);
    await expect(project.create("production")).rejects.toThrow(/already has .* Production/);
    await expect(envCreate({ command: [], positional: ["QA"] }, project.context)).rejects.toThrow(
      /not linked/,
    );
    expect(project.puts).toEqual([]);
  });

  it("stops at the environment limit", async () => {
    const project = await fakeProject(MAX_ENVIRONMENTS - 3);
    await expect(project.create("QA")).rejects.toThrow(/at most 10 environments/);
    expect(project.puts).toEqual([]);
  });
});
