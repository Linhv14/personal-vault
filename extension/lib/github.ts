import { fromBase64Url, utf8Decode } from "#core/bytes.js";
import {
  environmentsUrl,
  GITHUB_API_VERSION,
  GITHUB_CHANNEL,
  githubTokenContext,
  githubWebReturn,
  installationRepositoriesUrl,
  installationsUrl,
  KEY_SECRET_NAME,
  LINK_VARIABLE_NAME,
  readGithubOutcome,
  secretPublicKeyUrl,
  secretUrl,
  variablesUrl,
  variableUrl,
  type GithubTarget,
} from "#core/github.js";
import { createIdentity, isWrappedForRecipient, unwrapForRecipient } from "#core/identity.js";
import { isPlainObject, isString } from "#core/json.js";
import { ApiError, request } from "./api.js";
import { sealedBox } from "./sealed-box.js";

const MAX_PAGES = 10;
const POPUP_POLL_MS = 500;

export interface GithubRepository {
  fullName: string;
  defaultBranch: string;
}

export interface SecretPayload {
  encrypted_value: string;
  key_id: string;
}

interface Launcher {
  returnTo: string;
  launch(url: string): Promise<string | null>;
}

let token: string | null = null;

export function githubToken(): string | null {
  return token;
}

export function forgetGithubToken(): void {
  token = null;
}

function waitForPopup(url: string): Promise<string | null> {
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(GITHUB_CHANNEL);
    const popup = window.open(url, GITHUB_CHANNEL, "popup,width=520,height=720");
    let closedChecks = 0;
    const timer = setInterval(() => {
      closedChecks = popup?.closed === false ? 0 : closedChecks + 1;
      if (closedChecks > 1) {
        finish(null);
      }
    }, POPUP_POLL_MS);
    function finish(result: string | null) {
      clearInterval(timer);
      channel.close();
      resolve(result);
    }
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (typeof event.data === "string" && readGithubOutcome(event.data)) {
        finish(event.data);
      }
    };
  });
}

function launcher(): Launcher {
  if (typeof chrome !== "undefined" && typeof chrome.identity?.getRedirectURL === "function") {
    return {
      returnTo: chrome.identity.getRedirectURL(),
      launch: (url) =>
        chrome.identity
          .launchWebAuthFlow({ url, interactive: true })
          .then((returned) => returned ?? null)
          .catch(() => null),
    };
  }
  return { returnTo: githubWebReturn(location.origin), launch: waitForPopup };
}

export function relayGithubOutcome(): boolean {
  const url = location.href;
  if (!readGithubOutcome(url)) {
    return false;
  }
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  const channel = new BroadcastChannel(GITHUB_CHANNEL);
  channel.postMessage(url);
  channel.close();
  window.close();
  return true;
}

function isConnectResponse(value: unknown): value is { state: string; url: string } {
  return isPlainObject(value) && isString(value.state) && isString(value.url);
}

export async function connectGithub(install = false): Promise<string | null> {
  const identity = await createIdentity();
  const auth = launcher();
  const started = await request<unknown>("/api/github/connect", {
    method: "POST",
    body: JSON.stringify({ returnTo: auth.returnTo, publicKey: identity.publicKey, install }),
  });
  if (!isConnectResponse(started)) {
    throw new ApiError("error.api.bad_response", 200);
  }
  const returned = await auth.launch(started.url);
  if (!returned) {
    return null;
  }
  const outcome = readGithubOutcome(returned);
  if (!outcome || outcome.state !== started.state) {
    throw new ApiError("error.github.invalid_state", 400);
  }
  if ("error" in outcome) {
    throw new ApiError(`error.github.${outcome.error}`, 0);
  }
  let wrapped: unknown;
  try {
    wrapped = JSON.parse(utf8Decode(fromBase64Url(outcome.token)));
  } catch {
    wrapped = null;
  }
  if (!isWrappedForRecipient(wrapped)) {
    throw new ApiError("error.github.failed", 0);
  }
  token = utf8Decode(
    await unwrapForRecipient(identity, wrapped, githubTokenContext(started.state)),
  );
  return token;
}

export function githubHeaders(accessToken: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${accessToken}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
}

async function call(url: string, init: { method?: string; body?: unknown } = {}) {
  if (!token) {
    throw new ApiError("error.github.expired", 401);
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        ...githubHeaders(token),
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError("error.api.offline", 0);
  }
  if (response.status === 401) {
    forgetGithubToken();
    throw new ApiError("error.github.expired", 401);
  }
  return response;
}

async function readOk(response: Response): Promise<unknown> {
  if (response.status === 403 || response.status === 404) {
    throw new ApiError("error.github.forbidden", response.status);
  }
  if (!response.ok) {
    throw new ApiError("error.github.request_failed", response.status, {
      status: response.status,
    });
  }
  return response.status === 204 ? null : response.json().catch(() => null);
}

async function pages<T>(
  url: (page: number) => string,
  field: string,
  pick: (entry: unknown) => T | null,
): Promise<T[]> {
  const found: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await readOk(await call(url(page)));
    const entries = isPlainObject(body) && Array.isArray(body[field]) ? body[field] : [];
    found.push(...entries.map(pick).filter((entry): entry is T => entry !== null));
    const total =
      isPlainObject(body) && typeof body.total_count === "number" ? body.total_count : 0;
    if (entries.length === 0 || found.length >= total) {
      break;
    }
  }
  return found;
}

const installationId = (entry: unknown) =>
  isPlainObject(entry) && typeof entry.id === "number" ? entry.id : null;

const repository = (entry: unknown): GithubRepository | null =>
  isPlainObject(entry) && isString(entry.full_name) && isString(entry.default_branch)
    ? { fullName: entry.full_name, defaultBranch: entry.default_branch }
    : null;

const environmentName = (entry: unknown) =>
  isPlainObject(entry) && isString(entry.name) ? entry.name : null;

export async function listGithubRepositories(): Promise<GithubRepository[]> {
  const installations = await pages(installationsUrl, "installations", installationId);
  const byName = new Map<string, GithubRepository>();
  for (const id of installations) {
    const repositories = await pages(
      (page) => installationRepositoriesUrl(id, page),
      "repositories",
      repository,
    );
    for (const entry of repositories) {
      byName.set(entry.fullName.toLowerCase(), entry);
    }
  }
  return [...byName.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));
}

export async function listGithubEnvironments(repositoryName: string): Promise<string[]> {
  try {
    return await pages(
      (page) => environmentsUrl(repositoryName, page),
      "environments",
      environmentName,
    );
  } catch (failure) {
    if (failure instanceof ApiError && failure.messageKey === "error.github.forbidden") {
      return [];
    }
    throw failure;
  }
}

export function secretPayload(
  publicKey: { key: string; key_id: string },
  value: string,
): SecretPayload {
  return { encrypted_value: sealedBox(value, publicKey.key), key_id: publicKey.key_id };
}

function isPublicKeyBody(value: unknown): value is { key: string; key_id: string } {
  return isPlainObject(value) && isString(value.key) && isString(value.key_id);
}

export async function writeLinkToGithub(
  target: GithubTarget,
  written: { repoKey: string; reference: string },
): Promise<void> {
  const publicKey = await readOk(await call(secretPublicKeyUrl(target)));
  if (!isPublicKeyBody(publicKey)) {
    throw new ApiError("error.api.bad_response", 200);
  }
  await readOk(
    await call(secretUrl(target, KEY_SECRET_NAME), {
      method: "PUT",
      body: secretPayload(publicKey, written.repoKey),
    }),
  );
  const variable = { name: LINK_VARIABLE_NAME, value: written.reference };
  const updated = await call(variableUrl(target, LINK_VARIABLE_NAME), {
    method: "PATCH",
    body: variable,
  });
  if (updated.status === 404) {
    await readOk(await call(variablesUrl(target), { method: "POST", body: variable }));
    return;
  }
  await readOk(updated);
}
