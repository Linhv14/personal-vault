import { beforeEach, describe, expect, it } from "vitest";
import { durableNamespace } from "./durable-storage.js";
import { readJsonObject } from "./helpers.js";
import { signedInAccount } from "./sso-harness.js";
import { freezeClockAtT0, startWorker, T0, wrongKey, type TestWorker } from "./worker-harness.js";

const STORE = new URL("../src/worker/orgs/org-object.ts", import.meta.url).href;
const { OrgStore } = (await import(STORE)) as {
  OrgStore: new (ctx: unknown, env: unknown) => object;
};

type Account = Awaited<ReturnType<typeof signedInAccount>>;

let worker: TestWorker;
let stores: ReturnType<typeof durableNamespace<object>>;
let owner: Account;
let orgId: string;

freezeClockAtT0();

beforeEach(async () => {
  stores = durableNamespace((state) => new OrgStore({ storage: state.storage }, {}));
  worker = await startWorker({ vars: { ORG_STORE: stores.binding } });
  owner = await signedInAccount(worker, "owner@acme.com");
  const created = await worker.fetch("/api/orgs", {
    method: "POST",
    token: owner.token,
    json: { name: "Acme" },
  });
  orgId = String((await readJsonObject(created)).id);
});

async function remove(account: Account, authKey = account.record.authKey) {
  const response = await worker.fetch(`/api/orgs/${orgId}/delete`, {
    method: "POST",
    token: account.token,
    json: { authKey },
  });
  await worker.settle();
  return { status: response.status, body: await readJsonObject(response) };
}

async function join(email: string, role: "admin" | "member"): Promise<Account> {
  const invited = await worker.fetch(`/api/orgs/${orgId}/invites`, {
    method: "POST",
    token: owner.token,
    json: { email, role },
  });
  const account = await signedInAccount(worker, email);
  const { id } = await readJsonObject(invited);
  const accepted = await worker.fetch(`/api/invites/${String(id)}/accept`, {
    method: "POST",
    token: account.token,
  });
  expect(accepted.status).toBe(200);
  return account;
}

const d1Count = (table: string) =>
  worker.d1.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
const storeCount = (table: string) =>
  stores.state(`org:${orgId}`).db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;

describe("deleting an organization", () => {
  it("removes its rows, pending invitations and activity log", async () => {
    await worker.fetch(`/api/orgs/${orgId}/invites`, {
      method: "POST",
      token: owner.token,
      json: { email: "later@acme.com", role: "member" },
    });
    expect(storeCount("audit")).toBe(2);
    expect(await remove(owner)).toMatchObject({ status: 200, body: { ok: true } });
    expect(["orgs", "org_members", "org_invites"].map(d1Count)).toEqual([0, 0, 0]);
    expect(["members", "audit"].map(storeCount)).toEqual([0, 0]);
    expect((await remove(owner)).status).toBe(404);
  });

  it("leaves other organizations alone", async () => {
    await worker.fetch("/api/orgs", {
      method: "POST",
      token: owner.token,
      json: { name: "Other" },
    });
    await remove(owner);
    const mine = await worker.fetch("/api/orgs", { token: owner.token });
    expect(await readJsonObject(mine)).toMatchObject({ orgs: [{ name: "Other", role: "owner" }] });
  });

  it("needs the owner's master password", async () => {
    expect(await remove(owner, wrongKey())).toMatchObject({
      status: 403,
      body: { code: "auth.invalid_credentials" },
    });
    expect(d1Count("orgs")).toBe(1);
  });

  it("refuses admins, members and outsiders", async () => {
    const admin = await join("admin@acme.com", "admin");
    const member = await join("member@acme.com", "member");
    const outsider = await signedInAccount(worker, "outsider@else.com");
    expect((await remove(admin)).status).toBe(403);
    expect((await remove(member)).status).toBe(403);
    expect((await remove(outsider)).status).toBe(404);
    expect(d1Count("orgs")).toBe(1);
  });

  it("refuses while another member is left", async () => {
    await join("member@acme.com", "member");
    expect(await remove(owner)).toMatchObject({ status: 409, body: { code: "orgs.not_empty" } });
    expect(d1Count("org_members")).toBe(2);
    expect(storeCount("members")).toBe(2);
  });

  it("refuses while a team is left", async () => {
    stores
      .state(`org:${orgId}`)
      .db.prepare("INSERT INTO teams (id, name, created_at) VALUES ('t1', 'Core', ?)")
      .run(T0);
    expect(await remove(owner)).toMatchObject({ status: 409, body: { code: "orgs.not_empty" } });
    expect(d1Count("orgs")).toBe(1);
    expect(storeCount("teams")).toBe(1);
  });
});
