import {
  fromBase64Url,
  randomBytes,
  timingSafeEqual,
  toBase64Url,
  utf8Decode,
  utf8Encode,
} from "#core/bytes.js";
import { isPublicKey } from "#core/identity.js";
import { isPlainObject } from "#core/json.js";
import { keyedHashBytes } from "./keyed-hash.js";

export const GITHUB_STATE_TTL_SECONDS = 600;
const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_EXCHANGE = "https://github.com/login/oauth/access_token";
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const MAX_STATE_LENGTH = 1024;

export interface GithubAppEnv {
  EMAIL_PROBE_SECRET: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_SLUG?: string;
}

export interface GithubApp {
  clientId: string;
  clientSecret: string;
  slug: string;
}

export interface GithubState {
  returnTo: string;
  publicKey: string;
  expiresAt: number;
}

export function githubApp(env: GithubAppEnv): GithubApp | null {
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim();
  const slug = env.GITHUB_APP_SLUG?.trim();
  return clientId && clientSecret && slug && SLUG.test(slug)
    ? { clientId, clientSecret, slug }
    : null;
}

export function githubCallbackUrl(origin: string): string {
  return `${origin}/api/github/callback`;
}

function stateMac(env: GithubAppEnv, body: string): Promise<Uint8Array> {
  return keyedHashBytes(env.EMAIL_PROBE_SECRET, `github-state:${body}`);
}

export async function issueGithubState(
  env: GithubAppEnv,
  request: { returnTo: string; publicKey: string },
  now: number,
): Promise<string> {
  const body = toBase64Url(
    utf8Encode(
      JSON.stringify({
        r: request.returnTo,
        k: request.publicKey,
        e: now + GITHUB_STATE_TTL_SECONDS,
        n: toBase64Url(randomBytes(16)),
      }),
    ),
  );
  return `${body}.${toBase64Url(await stateMac(env, body))}`;
}

function readStateBody(body: string): GithubState | null {
  try {
    const parsed: unknown = JSON.parse(utf8Decode(fromBase64Url(body)));
    if (
      isPlainObject(parsed) &&
      typeof parsed.r === "string" &&
      isPublicKey(parsed.k) &&
      typeof parsed.e === "number" &&
      typeof parsed.n === "string"
    ) {
      return { returnTo: parsed.r, publicKey: parsed.k, expiresAt: parsed.e };
    }
  } catch {
    return null;
  }
  return null;
}

export async function verifyGithubState(
  env: GithubAppEnv,
  state: unknown,
  now: number,
): Promise<GithubState | null> {
  if (typeof state !== "string" || state.length > MAX_STATE_LENGTH) {
    return null;
  }
  const [body, mac, extra] = state.split(".");
  if (!body || !mac || extra !== undefined) {
    return null;
  }
  let provided: Uint8Array;
  try {
    provided = fromBase64Url(mac);
  } catch {
    return null;
  }
  if (!timingSafeEqual(provided, await stateMac(env, body))) {
    return null;
  }
  const parsed = readStateBody(body);
  return parsed && parsed.expiresAt > now ? parsed : null;
}

export function githubAuthorizeUrl(app: GithubApp, origin: string, state: string): string {
  const url = new URL(GITHUB_AUTHORIZE);
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("redirect_uri", githubCallbackUrl(origin));
  url.searchParams.set("state", state);
  return url.href;
}

export function githubInstallUrl(app: GithubApp, state: string): string {
  const url = new URL(`https://github.com/apps/${app.slug}/installations/new`);
  url.searchParams.set("state", state);
  return url.href;
}

export async function exchangeGithubCode(
  app: GithubApp,
  origin: string,
  code: string,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetcher(GITHUB_TOKEN_EXCHANGE, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        redirect_uri: githubCallbackUrl(origin),
      }),
    });
  } catch {
    return null;
  }
  if (!response.ok) {
    return null;
  }
  const body: unknown = await response.json().catch(() => null);
  return isPlainObject(body) && typeof body.access_token === "string" && body.access_token
    ? body.access_token
    : null;
}
