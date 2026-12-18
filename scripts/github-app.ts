export interface GithubAppFlags {
  org: string | null;
  name: string | null;
  isPublic: boolean;
  production: boolean;
}

export interface GithubAppConversion {
  id: number;
  slug: string;
  client_id: string;
  client_secret: string;
  html_url: string;
}

const MAX_APP_NAME = 34;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const GITHUB_APP_PERMISSIONS = {
  metadata: "read",
  actions: "read",
  environments: "write",
  secrets: "write",
  actions_variables: "write",
} as const;

export function parseGithubAppFlags(argv: readonly string[]): GithubAppFlags {
  const flags: GithubAppFlags = { org: null, name: null, isPublic: false, production: false };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const takeValue = () => {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${flag} needs a value`);
      }
      return value;
    };
    switch (flag) {
      case "--org": {
        const org = takeValue();
        if (!GITHUB_LOGIN.test(org)) {
          throw new Error(`Not a GitHub organization: ${org}`);
        }
        flags.org = org;
        break;
      }
      case "--name": {
        const name = takeValue().trim();
        if (!name || name.length > MAX_APP_NAME) {
          throw new Error(`--name takes 1 to ${MAX_APP_NAME} characters`);
        }
        flags.name = name;
        break;
      }
      case "--public":
        flags.isPublic = true;
        break;
      case "--production":
        flags.production = true;
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return flags;
}

export function defaultAppName(server: string): string {
  return `7key ${new URL(server).hostname}`.slice(0, MAX_APP_NAME).trim();
}

export function githubAppManifest(input: {
  server: string;
  name: string;
  redirectUrl: string;
  isPublic: boolean;
}): Record<string, unknown> {
  const server = input.server.replace(/\/$/, "");
  return {
    name: input.name,
    url: server,
    description: "Writes the 7key repository key into GitHub Actions secrets from your browser.",
    redirect_url: input.redirectUrl,
    callback_urls: [`${server}/api/github/callback`],
    request_oauth_on_install: true,
    public: input.isPublic,
    default_permissions: GITHUB_APP_PERMISSIONS,
    default_events: [],
  };
}

export function manifestFormAction(org: string | null, state: string): string {
  const base = org
    ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : "https://github.com/settings/apps/new";
  return `${base}?state=${encodeURIComponent(state)}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function manifestPage(action: string, manifest: Record<string, unknown>): string {
  return [
    "<!doctype html>",
    '<meta charset="utf-8">',
    "<title>Create the 7key GitHub App</title>",
    `<form method="post" action="${escapeHtml(action)}">`,
    `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">`,
    '<button type="submit">Continue to GitHub</button>',
    "</form>",
    "<script>document.forms[0].submit()</script>",
    "",
  ].join("\n");
}

export function isGithubAppConversion(value: unknown): value is GithubAppConversion {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const body = value as Record<string, unknown>;
  return (
    typeof body.id === "number" &&
    typeof body.slug === "string" &&
    typeof body.client_id === "string" &&
    typeof body.client_secret === "string" &&
    typeof body.html_url === "string"
  );
}
