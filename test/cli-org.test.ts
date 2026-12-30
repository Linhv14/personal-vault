import { describe, expect, it } from "vitest";
import type { Context, Flags } from "../cli/account/commands.js";
import { saveLogin, type Keyring } from "../cli/account/credentials.js";
import { orgDelete, orgList } from "../cli/account/org.js";
import { toBase64 } from "../src/core/bytes.js";
import { deriveAuthKey, deriveMasterKey, type KdfParams } from "../src/core/crypto.js";
import { createIdentity } from "../src/core/identity.js";
import { accountRecord } from "./worker-harness.js";

const SERVER = "https://vault.test";
const EMAIL = "me@example.com";
const PASSWORD = "correct horse battery staple";
const ORGS = [
  { id: "o1", name: "Acme", role: "owner" },
  { id: "o2", name: "Test Org", role: "owner" },
  { id: "o3", name: "Twin", role: "owner" },
  { id: "o4", name: "Twin", role: "member" },
];

async function account(refusal?: string) {
  const kdf = accountRecord().kdf as KdfParams;
  const identity = await createIdentity();
  const deleted: { route: string; authKey: string }[] = [];
  const request: typeof fetch = async (url, init) => {
    const route = String(url).slice(SERVER.length);
    if (route === "/api/orgs") {
      return Response.json({ orgs: ORGS });
    }
    if (route === "/api/auth/prelogin") {
      return Response.json({ kdf });
    }
    if (refusal) {
      return Response.json({ error: "refused", code: refusal }, { status: 409 });
    }
    const { authKey } = JSON.parse(String(init?.body)) as { authKey: string };
    deleted.push({ route, authKey });
    return Response.json({ ok: true });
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
    email: EMAIL,
    token: "session",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    publicKey: identity.publicKey,
    privateKey: toBase64(identity.privateKey),
  });
  const asked: string[] = [];
  const printed: string[] = [];
  const context = (answer = true): Context => ({
    env: {},
    cwd: "/",
    keyring,
    request,
    log: () => {},
    out: (text) => printed.push(text),
    ask: async () => "",
    askPassword: async (question) => {
      asked.push(question);
      return PASSWORD;
    },
    choose: async () => 0,
    confirm: async (question) => {
      asked.push(question);
      return answer;
    },
  });
  const authKey = async () =>
    toBase64(await deriveAuthKey(await deriveMasterKey(EMAIL, PASSWORD, kdf)));
  return { context, deleted, asked, printed, authKey };
}

const flags = (positional: string[], extra: Partial<Flags> = {}): Flags => ({
  command: [],
  positional,
  ...extra,
});

describe("7key org", () => {
  it("lists every organization with its role and id", async () => {
    const me = await account();
    expect(await orgList(flags([]), me.context())).toBe(0);
    expect(me.printed[1]).toBe("Test Org  [test-org]  owner  o2\n");
    expect(me.printed).toHaveLength(4);
  });

  it("deletes the named organization with proof of the master password", async () => {
    const me = await account();
    expect(await orgDelete(flags(["test-org"]), me.context())).toBe(0);
    expect(me.asked[0]).toContain("Test Org");
    expect(me.asked[1]).toContain(EMAIL);
    expect(me.deleted).toEqual([{ route: "/api/orgs/o2/delete", authKey: await me.authKey() }]);
  });

  it("stops on no, and still asks for the password with --yes", async () => {
    const me = await account();
    expect(await orgDelete(flags(["acme"]), me.context(false))).toBe(1);
    expect(me.deleted).toEqual([]);
    me.asked.length = 0;
    expect(await orgDelete(flags(["acme"], { yes: true }), me.context())).toBe(0);
    expect(me.asked).toEqual([`Master password for ${EMAIL}: `]);
  });

  it("deletes nothing for a missing, unknown or ambiguous name", async () => {
    const me = await account();
    await expect(orgDelete(flags([]), me.context())).rejects.toThrow(/7key org delete <ref>/);
    await expect(orgDelete(flags(["nope"]), me.context())).rejects.toThrow(/No organization/);
    await expect(orgDelete(flags(["twin"]), me.context())).rejects.toThrow(/o3, o4/);
    expect(me.asked).toEqual([]);
    expect(me.deleted).toEqual([]);
  });

  it("explains a refusal", async () => {
    const full = await account("orgs.not_empty");
    await expect(orgDelete(flags(["acme"]), full.context())).rejects.toThrow(/teams.*members/);
    const wrong = await account("auth.invalid_credentials");
    await expect(orgDelete(flags(["acme"]), wrong.context())).rejects.toThrow(
      /wrong master password/,
    );
  });
});
