import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Context } from "../cli/account/commands.js";
import { saveLogin, type Keyring } from "../cli/account/credentials.js";
import { projectCreate } from "../cli/account/project-create.js";
import { toBase64 } from "../src/core/bytes.js";
import type { SealedData } from "../src/core/crypto.js";
import { createIdentity, randomKey, wrapForRecipient } from "../src/core/identity.js";
import { teamKeyContext } from "../src/core/org-model.js";
import { newProject, openProject, sealProject } from "../src/core/projects.js";

const SERVER = "https://vault.test";
const GENERATION = 4;

async function fakeOrg() {
  const identity = await createIdentity();
  const teamKey = randomKey();
  const existingId = crypto.randomUUID();
  const existing = await sealProject(teamKey, existingId, GENERATION, newProject("Payments"));
  const wrappedKey = await wrapForRecipient(
    identity.publicKey,
    teamKey,
    teamKeyContext("t1", GENERATION),
  );
  const team = (id: string, name: string, key: typeof wrappedKey | null) => ({
    id,
    name,
    members: [],
    viewers: [],
    generation: GENERATION,
    rekeyNeeded: false,
    wrappedKey: key,
  });
  const posts: { route: string; body: { id: string; sealed: SealedData; generation: number } }[] =
    [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).slice(SERVER.length);
    if (route === "/api/orgs") {
      return Response.json({ orgs: [{ id: "o1", name: "Acme" }] });
    }
    if (route === "/api/orgs/o1") {
      return Response.json({
        teams: [team("t1", "Core", wrappedKey), team("t2", "Other", null)],
        projects: {
          t1: { generation: GENERATION, projects: [{ id: existingId, sealed: existing }] },
        },
      });
    }
    if (route === "/api/orgs/o1/teams/t1/projects" && init?.method === "POST") {
      posts.push({ route, body: JSON.parse(String(init.body)) as (typeof posts)[number]["body"] });
      return Response.json({ ok: true }, { status: 201 });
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
  const logs: string[] = [];
  const context = {
    env: {},
    cwd: mkdtempSync(path.join(tmpdir(), "7key-project-")),
    keyring,
    request,
    log: (line: string) => logs.push(line),
    out: () => {},
  } as unknown as Context;
  const create = (positional: string[], team?: string) =>
    projectCreate({ command: [], positional, team }, context);
  const opened = (index: number) =>
    openProject(teamKey, posts[index]!.body.id, GENERATION, posts[index]!.body.sealed);
  return { create, opened, posts, logs };
}

describe("7key project create", () => {
  it("seals the project with the team key and the default environments", async () => {
    const org = await fakeOrg();
    expect(await org.create([" Wasend Gateway "])).toBe(0);
    expect(org.posts).toHaveLength(1);
    expect(org.posts[0]!.body.generation).toBe(GENERATION);
    const content = await org.opened(0);
    expect(content.name).toBe("Wasend Gateway");
    expect(content.environments.map((entry) => entry.name)).toEqual([
      "Development",
      "Staging",
      "Production",
    ]);
    expect(org.logs.at(-1)).toBe(
      "7key: created Acme / Core / Wasend Gateway (Development, Staging, Production)",
    );
  });

  it("writes nothing for a missing, long or taken name, or a team without a key", async () => {
    const org = await fakeOrg();
    await expect(org.create([])).rejects.toThrow(/Pass one project name/);
    await expect(org.create(["Wasend", "Gateway"])).rejects.toThrow(/quoted/);
    await expect(org.create(["x".repeat(81)])).rejects.toThrow(/at most 80/);
    await expect(org.create(["payments"])).rejects.toThrow(/already has the project Payments/);
    await expect(org.create(["Gateway"], "other")).rejects.toThrow(/No team "other"/);
    expect(org.posts).toEqual([]);
  });
});
