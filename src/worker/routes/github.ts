import { Hono, type Context } from "hono";
import { toBase64Url, utf8Encode } from "#core/bytes.js";
import {
  githubOutcomeFragment,
  githubTokenContext,
  isGithubReturn,
  type GithubOutcome,
} from "#core/github.js";
import { isPublicKey, wrapForRecipient } from "#core/identity.js";
import { now } from "../clock.js";
import { apiError } from "../errors.js";
import {
  exchangeGithubCode,
  githubApp,
  githubAuthorizeUrl,
  githubInstallUrl,
  issueGithubState,
  verifyGithubState,
} from "../github-app.js";
import { readJson } from "../http.js";
import type { AppBindings } from "../types.js";

const CODE = /^[A-Za-z0-9_-]{1,100}$/;

const github = new Hono<AppBindings>();

const origin = (c: Context<AppBindings>) => new URL(c.req.url).origin;

github.post("/connect", async (c) => {
  const app = githubApp(c.env);
  if (!app) {
    return c.json(apiError("github.not_configured"), 404);
  }
  const body = await readJson(c);
  const { returnTo, publicKey, install } = body;
  if (
    !isGithubReturn(returnTo, origin(c)) ||
    !isPublicKey(publicKey) ||
    (install !== undefined && typeof install !== "boolean")
  ) {
    return c.json(apiError("github.invalid_request"), 400);
  }
  const state = await issueGithubState(c.env, { returnTo, publicKey }, now());
  return c.json({
    state,
    url: install ? githubInstallUrl(app, state) : githubAuthorizeUrl(app, origin(c), state),
  });
});

github.get("/callback", async (c) => {
  const app = githubApp(c.env);
  if (!app) {
    return c.json(apiError("github.not_configured"), 404);
  }
  const state = c.req.query("state") ?? "";
  const pending = await verifyGithubState(c.env, state, now());
  if (!pending) {
    return c.json(apiError("github.invalid_state"), 400);
  }
  const back = (outcome: GithubOutcome) =>
    c.redirect(`${pending.returnTo}#${githubOutcomeFragment(outcome)}`, 302);
  const code = c.req.query("code");
  if (!code || !CODE.test(code)) {
    return back({ state, error: "denied" });
  }
  const token = await exchangeGithubCode(app, origin(c), code);
  if (!token) {
    return back({ state, error: "failed" });
  }
  const wrapped = await wrapForRecipient(
    pending.publicKey,
    utf8Encode(token),
    githubTokenContext(state),
  );
  return back({ state, token: toBase64Url(utf8Encode(JSON.stringify(wrapped))) });
});

export default github;
