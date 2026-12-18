import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEPLOY_OPTIONS,
  renderConfig,
  requiredSecrets,
  resolveDeployOptions,
} from "../scripts/deploy-config.ts";
import {
  defaultAppName,
  githubAppManifest,
  isGithubAppConversion,
  manifestFormAction,
  manifestPage,
  parseGithubAppFlags,
} from "../scripts/github-app.ts";

const template = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

describe("GitHub App manifest", () => {
  const manifest = githubAppManifest({
    server: "https://vault.example.com/",
    name: "7key vault.example.com",
    redirectUrl: "http://127.0.0.1:5555/created",
    isPublic: false,
  });

  it("asks for user authorization on install, no webhook, and only the needed permissions", () => {
    expect(manifest).toMatchObject({
      url: "https://vault.example.com",
      callback_urls: ["https://vault.example.com/api/github/callback"],
      redirect_url: "http://127.0.0.1:5555/created",
      request_oauth_on_install: true,
      public: false,
      default_events: [],
      default_permissions: {
        metadata: "read",
        actions: "read",
        environments: "write",
        secrets: "write",
        actions_variables: "write",
      },
    });
    expect(manifest).not.toHaveProperty("hook_attributes");
  });

  it("posts to the account or organization page with the state", () => {
    expect(manifestFormAction(null, "s t")).toBe(
      "https://github.com/settings/apps/new?state=s%20t",
    );
    expect(manifestFormAction("acme", "s")).toBe(
      "https://github.com/organizations/acme/settings/apps/new?state=s",
    );
  });

  it("escapes the manifest into the form", () => {
    const page = manifestPage("https://github.com/settings/apps/new?state=a&b", {
      name: '"><script>',
    });
    expect(page).toContain('action="https://github.com/settings/apps/new?state=a&amp;b"');
    expect(page).not.toContain('"><script>');
  });

  it("names the app after the server within GitHub's 34 characters", () => {
    expect(defaultAppName("https://7key.online")).toBe("7key 7key.online");
    expect(defaultAppName("https://a-very-long-subdomain.example.com").length).toBeLessThanOrEqual(
      34,
    );
  });

  it("reads its flags", () => {
    expect(parseGithubAppFlags(["--org", "acme", "--public", "--production"])).toEqual({
      org: "acme",
      name: null,
      isPublic: true,
      production: true,
    });
    expect(() => parseGithubAppFlags(["--org", "bad/org"])).toThrow();
    expect(() => parseGithubAppFlags(["--name", "x".repeat(35)])).toThrow();
    expect(() => parseGithubAppFlags(["--webhook"])).toThrow();
  });

  it("accepts only a complete conversion response", () => {
    const conversion = {
      id: 1,
      slug: "7key-vault",
      client_id: "Iv23li",
      client_secret: "secret",
      html_url: "https://github.com/apps/7key-vault",
      pem: "-----BEGIN RSA PRIVATE KEY-----",
    };
    expect(isGithubAppConversion(conversion)).toBe(true);
    expect(isGithubAppConversion({ ...conversion, client_secret: undefined })).toBe(false);
    expect(isGithubAppConversion(null)).toBe(false);
  });
});

describe("GitHub App deploy options", () => {
  const withApp = resolveDeployOptions(
    { githubAppClientId: "Iv23liClient", githubAppSlug: "7key-vault" },
    {},
  );

  it("adds the client ID and slug as vars and requires the client secret", () => {
    const config = parse(
      renderConfig(template, { accountId: "a", databaseId: "d", options: withApp }),
    ) as { vars: Record<string, string>; secrets: { required: string[] } };
    expect(config.vars.GITHUB_APP_CLIENT_ID).toBe("Iv23liClient");
    expect(config.vars.GITHUB_APP_SLUG).toBe("7key-vault");
    expect(config.secrets.required).toContain("GITHUB_APP_CLIENT_SECRET");
  });

  it("leaves everything out when no App was created", () => {
    const config = parse(
      renderConfig(template, { accountId: "a", databaseId: "d", options: DEFAULT_DEPLOY_OPTIONS }),
    ) as { vars: Record<string, string> };
    expect(config.vars.GITHUB_APP_CLIENT_ID).toBeUndefined();
    expect(requiredSecrets(DEFAULT_DEPLOY_OPTIONS)).not.toContain("GITHUB_APP_CLIENT_SECRET");
  });

  it("refuses a malformed slug", () => {
    expect(() =>
      renderConfig(template, {
        accountId: "a",
        databaseId: "d",
        options: { ...withApp, githubAppSlug: "Bad Slug" },
      }),
    ).toThrow();
  });
});
