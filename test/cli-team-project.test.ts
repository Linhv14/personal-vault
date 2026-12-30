import { describe, expect, it } from "vitest";
import type { Context, Flags } from "../cli/account/commands.js";
import { saveLogin, type Keyring } from "../cli/account/credentials.js";
import { main } from "../cli/main.js";
import { projectDelete } from "../cli/account/project-delete.js";
import { projectList } from "../cli/account/project-list.js";
import { teamCreate, teamList } from "../cli/account/team.js";
import { toBase64 } from "../src/core/bytes.js";
import {
  createIdentity,
  randomKey,
  unwrapForRecipient,
  wrapForRecipient,
  type WrappedForRecipient,
} from "../src/core/identity.js";
import { teamKeyContext } from "../src/core/org-model.js";
import { newProject, sealProject } from "../src/core/projects.js";

const SERVER = "https://vault.test";

interface PostedTeam {
  id: string;
  name: string;
  wrappedKey: WrappedForRecipient;
}

async function fakeOrg(refusal?: { code: string; params?: Record<string, unknown> }) {
  const identity = await createIdentity();
  const teamKey = randomKey();
  const seal = async (name: string, secretCount: number) => {
    const id = crypto.randomUUID();
    return { id, secretCount, sealed: await sealProject(teamKey, id, 1, newProject(name)) };
  };
  const payments = await seal("Payments", 2);
  const scratch = await seal("Scratch", 0);
  const wrappedKey = await wrapForRecipient(identity.publicKey, teamKey, teamKeyContext("t1", 1));
  const team = (id: string, name: string, key: typeof wrappedKey | null) => ({
    id,
    name,
    members: [],
    viewers: [],
    generation: 1,
    rekeyNeeded: false,
    wrappedKey: key,
  });
  const posted: PostedTeam[] = [];
  const deleted: string[] = [];
  const request: typeof fetch = async (url, init) => {
    const route = String(url).slice(SERVER.length);
    const method = init?.method ?? "GET";
    if (method !== "GET" && refusal) {
      return Response.json({ error: "refused", ...refusal }, { status: 403 });
    }
    if (route === "/api/orgs") {
      return Response.json({
        orgs: [
          { id: "o1", name: "Acme" },
          { id: "o2", name: "Empty Org" },
        ],
      });
    }
    if (route === "/api/orgs/o1") {
      return Response.json({
        teams: [team("t1", "Core", wrappedKey), team("t2", "Other", null)],
        projects: { t1: { generation: 1, projects: [payments, scratch] } },
      });
    }
    if (route === "/api/orgs/o2") {
      return Response.json({ teams: [], projects: {} });
    }
    if (route === "/api/orgs/o1/teams" && method === "POST") {
      posted.push(JSON.parse(String(init?.body)) as PostedTeam);
      return Response.json({ id: posted.at(-1)!.id }, { status: 201 });
    }
    if (method === "DELETE") {
      deleted.push(route);
      return Response.json({ ok: true });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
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
  const questions: string[] = [];
  const printed: string[] = [];
  const context = (answer = true): Context => ({
    env: {},
    cwd: "/",
    keyring,
    request,
    log: () => {},
    out: (text) => printed.push(text),
    ask: async () => "",
    askPassword: async () => "",
    choose: async () => 0,
    confirm: async (question) => {
      questions.push(question);
      return answer;
    },
  });
  const routeOf = (project: { id: string }) => `/api/orgs/o1/teams/t1/projects/${project.id}`;
  return { context, identity, posted, deleted, questions, printed, payments, scratch, routeOf };
}

const flags = (positional: string[], extra: Partial<Flags> = {}): Flags => ({
  command: [],
  positional,
  org: "acme",
  ...extra,
});

describe("7key team", () => {
  it("creates a team whose new key only the creator can unwrap", async () => {
    const org = await fakeOrg();
    expect(await teamCreate(flags([" SendKeel Team "]), org.context())).toBe(0);
    expect(org.posted).toHaveLength(1);
    const { id, name, wrappedKey } = org.posted[0]!;
    expect(name).toBe("SendKeel Team");
    const key = await unwrapForRecipient(org.identity, wrappedKey, teamKeyContext(id, 0));
    expect(key).toHaveLength(32);
  });

  it("creates nothing for a missing, long or taken name", async () => {
    const org = await fakeOrg();
    await expect(teamCreate(flags([]), org.context())).rejects.toThrow(/Pass one team name/);
    await expect(teamCreate(flags(["a", "b"]), org.context())).rejects.toThrow(/quoted/);
    await expect(teamCreate(flags(["x".repeat(81)]), org.context())).rejects.toThrow(/at most 80/);
    await expect(teamCreate(flags(["other"]), org.context())).rejects.toThrow(/already has/);
    expect(org.posted).toEqual([]);
  });

  it("explains the plan's team limit", async () => {
    const org = await fakeOrg({ code: "orgs.team_limit", params: { limit: 3 } });
    await expect(teamCreate(flags(["New"]), org.context())).rejects.toThrow(/at most 3 teams/);
  });

  it("lists every team and marks the ones the account is not in", async () => {
    const org = await fakeOrg();
    expect(await teamList(flags([]), org.context())).toBe(0);
    expect(org.printed).toEqual([
      "Acme / Core  [core]\n",
      "Acme / Other  [other]  (you are not in this team)\n",
    ]);
    await expect(teamList(flags([], { org: "nope" }), org.context())).rejects.toThrow(
      /acme, empty-org/,
    );
  });
});

describe("7key command groups", () => {
  it("runs env create on the account even when a CI link is set", async () => {
    await expect(main(["env", "create"], { SEVENKEY_LINK: "o1.l1" })).rejects.toThrow(
      /7key env create <name>/,
    );
  });

  it("names the commands of a group for an unknown one", async () => {
    await expect(main(["team", "nope"], {})).rejects.toThrow(/create \| list/);
  });
});

describe("7key project list and delete", () => {
  it("lists projects across organizations with their secret counts", async () => {
    const org = await fakeOrg();
    expect(await projectList(flags([], { org: undefined }), org.context())).toBe(0);
    expect(org.printed).toEqual([
      "Acme / Core / Payments  [payments]  Development, Staging, Production  2 secrets\n",
      "Acme / Core / Scratch  [scratch]  Development, Staging, Production  0 secrets\n",
    ]);
  });

  it("names the team and secret count before deleting, and stops on no", async () => {
    const org = await fakeOrg();
    expect(await projectDelete(flags(["payments"]), org.context(false))).toBe(1);
    expect(org.questions[0]).toContain("Acme / Core / Payments with 2 secrets");
    expect(org.deleted).toEqual([]);
    expect(await projectDelete(flags(["payments"]), org.context())).toBe(0);
    expect(org.deleted).toEqual([org.routeOf(org.payments)]);
  });

  it("lets --yes delete only an empty project unless --force is given", async () => {
    const org = await fakeOrg();
    await expect(projectDelete(flags(["payments"], { yes: true }), org.context())).rejects.toThrow(
      /holds 2 secrets/,
    );
    expect(org.deleted).toEqual([]);
    await projectDelete(flags(["scratch"], { yes: true }), org.context());
    await projectDelete(flags(["payments"], { yes: true, force: true }), org.context());
    expect(org.deleted).toEqual([org.routeOf(org.scratch), org.routeOf(org.payments)]);
    expect(org.questions).toEqual([]);
  });

  it("explains a refusal", async () => {
    const org = await fakeOrg({ code: "orgs.forbidden" });
    await expect(projectDelete(flags(["scratch"], { yes: true }), org.context())).rejects.toThrow(
      /only organization admins/,
    );
  });
});
