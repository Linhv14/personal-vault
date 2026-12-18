import { utf8Encode, type Bytes } from "./bytes.js";
import { parseRepository } from "./ci.js";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const KEY_SECRET_NAME = "SEVENKEY_KEY";
export const LINK_VARIABLE_NAME = "SEVENKEY_LINK";
export const GITHUB_PAGE_SIZE = 100;
export const GITHUB_CHANNEL = "7key-github-connect";

const EXTENSION_RETURN = /^https:\/\/[a-p]{32}\.chromiumapp\.org\/$/;
const TOKEN_FIELD = "github_token";
const STATE_FIELD = "github_state";
const ERROR_FIELD = "github_error";
const OUTCOME_ERRORS = ["denied", "failed"] as const;

export type GithubOutcomeError = (typeof OUTCOME_ERRORS)[number];

export type GithubOutcome =
  { state: string; token: string } | { state: string | null; error: GithubOutcomeError };

export interface GithubTarget {
  repository: string;
  environment: string | null;
}

export function githubWebReturn(origin: string): string {
  return `${origin}/app/`;
}

export function isGithubReturn(value: unknown, origin: string): value is string {
  return (
    typeof value === "string" && (value === githubWebReturn(origin) || EXTENSION_RETURN.test(value))
  );
}

export function githubTokenContext(state: string): Bytes {
  return utf8Encode(`personal-vault/github-token/${state}`);
}

export function githubOutcomeFragment(outcome: GithubOutcome): string {
  const fields: Record<string, string> =
    "token" in outcome
      ? { [TOKEN_FIELD]: outcome.token, [STATE_FIELD]: outcome.state }
      : {
          [ERROR_FIELD]: outcome.error,
          ...(outcome.state ? { [STATE_FIELD]: outcome.state } : {}),
        };
  return new URLSearchParams(fields).toString();
}

export function readGithubOutcome(url: string): GithubOutcome | null {
  let fields: URLSearchParams;
  try {
    fields = new URLSearchParams(new URL(url).hash.replace(/^#/, ""));
  } catch {
    return null;
  }
  const state = fields.get(STATE_FIELD);
  const token = fields.get(TOKEN_FIELD);
  const error = fields.get(ERROR_FIELD);
  if (token && state) {
    return { state, token };
  }
  const known = OUTCOME_ERRORS.find((entry) => entry === error);
  return known ? { state, error: known } : null;
}

function repositoryPath(repository: string): string {
  const parsed = parseRepository(repository);
  if (parsed === null) {
    throw new Error("Not a GitHub repository");
  }
  return parsed.split("/").map(encodeURIComponent).join("/");
}

function targetBase({ repository, environment }: GithubTarget): string {
  const base = `${GITHUB_API}/repos/${repositoryPath(repository)}`;
  return environment === null
    ? `${base}/actions`
    : `${base}/environments/${encodeURIComponent(environment)}`;
}

function paged(url: string, page: number): string {
  return `${url}?per_page=${GITHUB_PAGE_SIZE}&page=${page}`;
}

export function installationsUrl(page: number): string {
  return paged(`${GITHUB_API}/user/installations`, page);
}

export function installationRepositoriesUrl(installationId: number, page: number): string {
  return paged(`${GITHUB_API}/user/installations/${installationId}/repositories`, page);
}

export function environmentsUrl(repository: string, page: number): string {
  return paged(`${GITHUB_API}/repos/${repositoryPath(repository)}/environments`, page);
}

export function secretPublicKeyUrl(target: GithubTarget): string {
  return `${targetBase(target)}/secrets/public-key`;
}

export function secretUrl(target: GithubTarget, name: string): string {
  return `${targetBase(target)}/secrets/${encodeURIComponent(name)}`;
}

export function variablesUrl(target: GithubTarget): string {
  return `${targetBase(target)}/variables`;
}

export function variableUrl(target: GithubTarget, name: string): string {
  return `${variablesUrl(target)}/${encodeURIComponent(name)}`;
}
