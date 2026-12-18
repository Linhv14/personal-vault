import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromBase64Url, utf8Decode } from "../src/core/bytes.js";
import { githubTokenContext, readGithubOutcome } from "../src/core/github.js";
import {
  createIdentity,
  isWrappedForRecipient,
  unwrapForRecipient,
  type Identity,
} from "../src/core/identity.js";
import {
  GITHUB_STATE_TTL_SECONDS,
  githubApp,
  issueGithubState,
  verifyGithubState,
} from "../src/worker/github-app.js";
import { readJsonObject, stringField } from "./helpers.js";
import {
  accountRecord,
  freezeClockAtT0,
  REGISTRATION_TOKEN,
  setTime,
  startWorker,
  T0,
  type TestWorker,
} from "./worker-harness.js";

const CONFIGURED = {
  GITHUB_APP_CLIENT_ID: "Iv23liTestClient",
  GITHUB_APP_CLIENT_SECRET: "client-secret-value",
  GITHUB_APP_SLUG: "7key-vault-test",
};
const SECRET_ENV = { EMAIL_PROBE_SECRET: "state-secret" };
const RETURN_TO = "https://vault.test/app/";
const EXTENSION_RETURN = "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/";
const GITHUB_TOKEN = "ghu_userToServerTokenValue";

let identity: Identity;

beforeEach(async () => {
  identity = await createIdentity();
});

describe("GitHub state", () => {
  it("verifies a state it issued until it expires", async () => {
    const state = await issueGithubState(
      SECRET_ENV,
      { returnTo: RETURN_TO, publicKey: identity.publicKey },
      T0,
    );
    expect(await verifyGithubState(SECRET_ENV, state, T0 + 1)).toEqual({
      returnTo: RETURN_TO,
      publicKey: identity.publicKey,
      expiresAt: T0 + GITHUB_STATE_TTL_SECONDS,
    });
    expect(await verifyGithubState(SECRET_ENV, state, T0 + GITHUB_STATE_TTL_SECONDS)).toBeNull();
  });

  it("rejects a state signed with another secret, altered, or malformed", async () => {
    const state = await issueGithubState(
      SECRET_ENV,
      { returnTo: RETURN_TO, publicKey: identity.publicKey },
      T0,
    );
    const [body, mac] = state.split(".") as [string, string];
    const other = await issueGithubState(
      SECRET_ENV,
      { returnTo: EXTENSION_RETURN, publicKey: identity.publicKey },
      T0,
    );
    expect(await verifyGithubState({ EMAIL_PROBE_SECRET: "other" }, state, T0)).toBeNull();
    expect(await verifyGithubState(SECRET_ENV, `${other.split(".")[0]}.${mac}`, T0)).toBeNull();
    expect(await verifyGithubState(SECRET_ENV, `${body}.${mac}.x`, T0)).toBeNull();
    expect(await verifyGithubState(SECRET_ENV, body, T0)).toBeNull();
    expect(await verifyGithubState(SECRET_ENV, "", T0)).toBeNull();
    expect(await verifyGithubState(SECRET_ENV, undefined, T0)).toBeNull();
    expect(await verifyGithubState(SECRET_ENV, "x".repeat(5000), T0)).toBeNull();
  });

  it("is configured only when client ID, secret and slug are all set", () => {
    expect(githubApp({ ...SECRET_ENV, ...CONFIGURED })).toEqual({
      clientId: CONFIGURED.GITHUB_APP_CLIENT_ID,
      clientSecret: CONFIGURED.GITHUB_APP_CLIENT_SECRET,
      slug: CONFIGURED.GITHUB_APP_SLUG,
    });
    expect(githubApp(SECRET_ENV)).toBeNull();
    expect(githubApp({ ...SECRET_ENV, ...CONFIGURED, GITHUB_APP_CLIENT_SECRET: "" })).toBeNull();
    expect(githubApp({ ...SECRET_ENV, ...CONFIGURED, GITHUB_APP_SLUG: "Bad Slug" })).toBeNull();
  });
});

describe("GitHub routes", () => {
  freezeClockAtT0();

  let worker: TestWorker;
  let session: string;
  const exchanges: { url: string; body: Record<string, unknown> }[] = [];
  const realFetch = globalThis.fetch;

  async function signIn(target: TestWorker): Promise<string> {
    const response = await target.fetch("/api/auth/register", {
      method: "POST",
      headers: { "x-registration-token": REGISTRATION_TOKEN },
      json: { email: "admin@example.com", ...accountRecord() },
    });
    return stringField(await readJsonObject(response), "token");
  }

  async function connect(body: Record<string, unknown>) {
    return worker.fetch("/api/github/connect", { method: "POST", token: session, json: body });
  }

  async function startedState(returnTo = RETURN_TO): Promise<string> {
    const response = await connect({ returnTo, publicKey: identity.publicKey });
    return stringField(await readJsonObject(response), "state");
  }

  function callback(query: Record<string, string>) {
    return worker.fetch(`/api/github/callback?${new URLSearchParams(query).toString()}`, {
      redirect: "manual",
    });
  }

  beforeEach(async () => {
    worker = await startWorker({ vars: CONFIGURED });
    session = await signIn(worker);
    exchanges.length = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://github.com/login/oauth/access_token")) {
        return realFetch(input, init);
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      exchanges.push({ url, body });
      return body.code === "good-code"
        ? Response.json({ access_token: GITHUB_TOKEN, token_type: "bearer" })
        : Response.json({ error: "bad_verification_code" });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hides the feature when the App is not configured", async () => {
    const bare = await startWorker();
    const config = await readJsonObject(await bare.fetch("/api/config"));
    expect(config.githubApp).toBeUndefined();
    const response = await bare.fetch("/api/github/connect", {
      method: "POST",
      token: await signIn(bare),
      json: { returnTo: RETURN_TO, publicKey: identity.publicKey },
    });
    expect(response.status).toBe(404);
    expect((await readJsonObject(response)).code).toBe("github.not_configured");
    expect((await bare.fetch("/api/github/callback?state=x&code=y")).status).toBe(404);

    expect((await readJsonObject(await worker.fetch("/api/config"))).githubApp).toBe(true);
  });

  it("starts only for a signed-in member with an allowed return address and key", async () => {
    const anonymous = await worker.fetch("/api/github/connect", {
      method: "POST",
      json: { returnTo: RETURN_TO, publicKey: identity.publicKey },
    });
    expect(anonymous.status).toBe(401);
    for (const body of [
      { returnTo: "https://evil.example/app/", publicKey: identity.publicKey },
      { returnTo: RETURN_TO, publicKey: "not a key" },
      { returnTo: RETURN_TO, publicKey: identity.publicKey, install: "yes" },
    ]) {
      const response = await connect(body);
      expect(response.status).toBe(400);
      expect((await readJsonObject(response)).code).toBe("github.invalid_request");
    }
  });

  it("sends the member to GitHub's authorize page or the install page with the state", async () => {
    const authorize = await readJsonObject(
      await connect({ returnTo: EXTENSION_RETURN, publicKey: identity.publicKey }),
    );
    const url = new URL(stringField(authorize, "url"));
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(CONFIGURED.GITHUB_APP_CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe("https://vault.test/api/github/callback");
    expect(url.searchParams.get("state")).toBe(stringField(authorize, "state"));

    const install = await readJsonObject(
      await connect({ returnTo: RETURN_TO, publicKey: identity.publicKey, install: true }),
    );
    const installUrl = new URL(stringField(install, "url"));
    expect(installUrl.origin + installUrl.pathname).toBe(
      `https://github.com/apps/${CONFIGURED.GITHUB_APP_SLUG}/installations/new`,
    );
    expect(installUrl.searchParams.get("state")).toBe(stringField(install, "state"));
  });

  it("rejects a callback with a missing, forged or expired state without calling GitHub", async () => {
    const state = await startedState();
    const forged = `${state.split(".")[0]}.${"A".repeat(43)}`;
    const queries: Record<string, string>[] = [
      { code: "good-code" },
      { code: "good-code", state: forged },
    ];
    for (const query of queries) {
      const response = await callback(query);
      expect(response.status).toBe(400);
      expect((await readJsonObject(response)).code).toBe("github.invalid_state");
    }
    setTime(T0 + GITHUB_STATE_TTL_SECONDS);
    const expired = await callback({ code: "good-code", state });
    expect(expired.status).toBe(400);
    expect(exchanges).toEqual([]);
  });

  it("hands the token back sealed to the page's key and stores nothing", async () => {
    const state = await startedState();
    const writesBefore = worker.d1.log.length;
    const response = await callback({ code: "good-code", state });

    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith(`${RETURN_TO}#`)).toBe(true);
    expect(location).not.toContain(GITHUB_TOKEN);
    expect(exchanges).toEqual([
      {
        url: "https://github.com/login/oauth/access_token",
        body: {
          client_id: CONFIGURED.GITHUB_APP_CLIENT_ID,
          client_secret: CONFIGURED.GITHUB_APP_CLIENT_SECRET,
          code: "good-code",
          redirect_uri: "https://vault.test/api/github/callback",
        },
      },
    ]);

    const outcome = readGithubOutcome(location);
    if (!outcome || !("token" in outcome)) {
      throw new Error("expected a token outcome");
    }
    expect(outcome.state).toBe(state);
    const wrapped: unknown = JSON.parse(utf8Decode(fromBase64Url(outcome.token)));
    expect(isWrappedForRecipient(wrapped)).toBe(true);
    const opened = await unwrapForRecipient(identity, wrapped as never, githubTokenContext(state));
    expect(utf8Decode(opened)).toBe(GITHUB_TOKEN);

    expect(worker.d1.log.slice(writesBefore)).toEqual([]);
    const tables = worker.d1.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    for (const { name } of tables) {
      const rows = JSON.stringify(worker.d1.db.prepare(`SELECT * FROM "${name}"`).all());
      expect(rows, name).not.toContain(GITHUB_TOKEN);
    }
  });

  it("reports a refusal or a failed exchange back to the page", async () => {
    const state = await startedState();
    const denied = await callback({ error: "access_denied", state });
    expect(readGithubOutcome(denied.headers.get("location") ?? "")).toEqual({
      state,
      error: "denied",
    });
    const failed = await callback({ code: "bad-code", state });
    expect(readGithubOutcome(failed.headers.get("location") ?? "")).toEqual({
      state,
      error: "failed",
    });
  });
});
