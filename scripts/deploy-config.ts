import { parse, stringify } from "smol-toml";

export interface DeployOptions {
  registrationMode: "token" | "open";
  customDomain: string | null;
  aliasDomains: string[];
  emailFrom: string | null;
  emailProvider: EmailProvider;
  turnstileSiteKey: string | null;
  siteService: string | null;
  privacyUrl: string | null;
  attachments: AttachmentsOption;
  fileMaxMb: number | null;
  accountFilesMb: number | null;
  githubAppClientId: string | null;
  githubAppSlug: string | null;
}

export type AttachmentsOption = (typeof ATTACHMENTS_OPTIONS)[number];

const ATTACHMENTS_OPTIONS = ["off", "all", "paid"] as const;

export const FILES_BUCKET = "vault-files";

type EmailProvider = (typeof EMAIL_PROVIDERS)[number];

const EMAIL_PROVIDERS = ["resend", "cloudflare"] as const;

export const DEFAULT_DEPLOY_OPTIONS: Readonly<DeployOptions> = Object.freeze({
  registrationMode: "token",
  customDomain: null,
  aliasDomains: [],
  emailFrom: null,
  emailProvider: "resend",
  turnstileSiteKey: null,
  siteService: null,
  privacyUrl: null,
  attachments: "off",
  fileMaxMb: null,
  accountFilesMb: null,
  githubAppClientId: null,
  githubAppSlug: null,
});

function megabytes(flag: string, value: string): number | null {
  if (value === "none") {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000) {
    throw new Error(`${flag} takes a whole number of megabytes, not ${value}`);
  }
  return parsed;
}

function isEmailProvider(value: string): value is EmailProvider {
  return (EMAIL_PROVIDERS as readonly string[]).includes(value);
}
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TURNSTILE_SITE_KEY = /^[0-9a-zA-Z_-]{10,64}$/;
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const GITHUB_CLIENT_ID = /^[A-Za-z0-9.]{1,64}$/;
export const GITHUB_APP_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function clearable(value: string): string | null {
  return value === "none" ? null : value;
}

export function parseDeployFlags(argv: readonly string[]): Partial<DeployOptions> {
  const flags: Partial<DeployOptions> = {};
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
      case "--open-registration":
        flags.registrationMode = "open";
        break;
      case "--token-registration":
        flags.registrationMode = "token";
        break;
      case "--domain": {
        const domain = clearable(takeValue().toLowerCase());
        if (domain && !HOSTNAME.test(domain)) {
          throw new Error(`Not a hostname: ${domain}`);
        }
        flags.customDomain = domain;
        break;
      }
      case "--email-from": {
        const address = clearable(takeValue());
        if (address && !EMAIL.test(address)) {
          throw new Error(`Not an email address: ${address}`);
        }
        flags.emailFrom = address;
        break;
      }
      case "--email-provider": {
        const provider = takeValue();
        if (!isEmailProvider(provider)) {
          throw new Error(`--email-provider must be one of: ${EMAIL_PROVIDERS.join(", ")}`);
        }
        flags.emailProvider = provider;
        break;
      }
      case "--turnstile-site-key": {
        const siteKey = clearable(takeValue());
        if (siteKey && !TURNSTILE_SITE_KEY.test(siteKey)) {
          throw new Error(`Not a Turnstile site key: ${siteKey}`);
        }
        flags.turnstileSiteKey = siteKey;
        break;
      }
      case "--site-service": {
        const service = clearable(takeValue());
        if (service && !WORKER_NAME.test(service)) {
          throw new Error(`Not a Worker name: ${service}`);
        }
        flags.siteService = service;
        break;
      }
      case "--attachments": {
        const mode = takeValue();
        if (!(ATTACHMENTS_OPTIONS as readonly string[]).includes(mode)) {
          throw new Error(`--attachments takes all, paid or off, not ${mode}`);
        }
        flags.attachments = mode as AttachmentsOption;
        break;
      }
      case "--file-max-mb":
        flags.fileMaxMb = megabytes(flag, takeValue());
        break;
      case "--account-files-mb":
        flags.accountFilesMb = megabytes(flag, takeValue());
        break;
      case "--privacy-url": {
        const url = clearable(takeValue());
        if (url && !isHttpsUrl(url)) {
          throw new Error(`Not an https URL: ${url}`);
        }
        flags.privacyUrl = url;
        break;
      }
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return flags;
}

export function resolveDeployOptions(
  saved: Record<string, unknown> = {},
  flags: Partial<DeployOptions> = {},
): DeployOptions {
  const known = Object.fromEntries(
    Object.keys(DEFAULT_DEPLOY_OPTIONS)
      .filter((key) => saved[key] !== undefined)
      .map((key) => [key, saved[key]]),
  ) as Partial<DeployOptions>;
  return { ...DEFAULT_DEPLOY_OPTIONS, ...known, ...flags };
}

export function requiredSecrets(options: DeployOptions): string[] {
  const secrets = ["REGISTRATION_TOKEN", "EMAIL_PROBE_SECRET", "AT_REST_SECRET"];
  if (options.emailFrom && options.emailProvider === "resend") {
    secrets.push("RESEND_API_KEY");
  }
  if (options.turnstileSiteKey) {
    secrets.push("TURNSTILE_SECRET");
  }
  if (options.githubAppClientId && options.githubAppSlug) {
    secrets.push("GITHUB_APP_CLIENT_SECRET");
  }
  return secrets;
}

interface WranglerConfig {
  account_id?: string;
  d1_databases?: { binding: string; database_id?: string }[];
  vars?: Record<string, string>;
  routes?: { pattern: string; custom_domain: boolean }[];
  workers_dev?: boolean;
  send_email?: { name: string }[];
  secrets?: { required: string[] };
  services?: { binding: string; service: string }[];
  r2_buckets?: { binding: string; bucket_name: string }[];
}

export function renderConfig(
  template: string,
  input: { accountId: string; databaseId: string; options: DeployOptions },
): string {
  const { accountId, databaseId, options } = input;
  const config = parse(template) as WranglerConfig;
  const database = config.d1_databases?.find((binding) => binding.binding === "DB");
  if (!database) {
    throw new Error('wrangler.toml has no D1 binding named "DB"');
  }

  database.database_id = databaseId;
  config.account_id = accountId;
  const vars: Record<string, string> = {
    ...config.vars,
    REGISTRATION_MODE: options.registrationMode,
  };
  config.vars = vars;

  if (options.customDomain) {
    const domains = [options.customDomain, ...options.aliasDomains];
    for (const domain of domains) {
      if (!HOSTNAME.test(domain)) {
        throw new Error(`Not a hostname: ${domain}`);
      }
    }
    config.routes = domains.map((pattern) => ({ pattern, custom_domain: true }));
    config.workers_dev = true;
  }
  if (options.emailFrom) {
    vars.EMAIL_FROM = options.emailFrom;
    if (options.emailProvider === "cloudflare") {
      config.send_email = [{ name: "EMAIL" }];
    }
  }

  if (options.turnstileSiteKey) {
    vars.TURNSTILE_SITE_KEY = options.turnstileSiteKey;
  }

  if (options.siteService) {
    if (!WORKER_NAME.test(options.siteService)) {
      throw new Error(`Not a Worker name: ${options.siteService}`);
    }
    config.services = [
      ...(config.services ?? []).filter((service) => service.binding !== "SITE"),
      { binding: "SITE", service: options.siteService },
    ];
  }

  if (options.privacyUrl) {
    if (!isHttpsUrl(options.privacyUrl)) {
      throw new Error(`Not an https URL: ${options.privacyUrl}`);
    }
    vars.PRIVACY_URL = options.privacyUrl;
  }

  if (options.attachments !== "off") {
    config.r2_buckets = [
      ...(config.r2_buckets ?? []).filter((bucket) => bucket.binding !== "FILES"),
      { binding: "FILES", bucket_name: FILES_BUCKET },
    ];
    vars.ATTACHMENTS = options.attachments;
    if (options.fileMaxMb) {
      vars.FILE_MAX_BYTES = String(options.fileMaxMb * 1024 * 1024);
    }
    if (options.accountFilesMb) {
      vars.ACCOUNT_FILES_BYTES = String(options.accountFilesMb * 1024 * 1024);
    }
  }

  if (options.githubAppClientId && options.githubAppSlug) {
    if (!GITHUB_CLIENT_ID.test(options.githubAppClientId)) {
      throw new Error(`Not a GitHub App client ID: ${options.githubAppClientId}`);
    }
    if (!GITHUB_APP_SLUG.test(options.githubAppSlug)) {
      throw new Error(`Not a GitHub App slug: ${options.githubAppSlug}`);
    }
    vars.GITHUB_APP_CLIENT_ID = options.githubAppClientId;
    vars.GITHUB_APP_SLUG = options.githubAppSlug;
  }

  config.secrets = { required: requiredSecrets(options) };

  return `# Generated by \`npm run deploy\` from wrangler.toml. Do not edit.\n\n${stringify(config)}\n`;
}
