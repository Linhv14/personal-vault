import { blake2b } from "blakejs";
import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { concat, fromBase64, toBase64, utf8Decode } from "../src/core/bytes.js";
import {
  environmentsUrl,
  githubOutcomeFragment,
  installationRepositoriesUrl,
  installationsUrl,
  isGithubReturn,
  readGithubOutcome,
  secretPublicKeyUrl,
  secretUrl,
  variablesUrl,
  variableUrl,
} from "../src/core/github.js";
import { githubHeaders, secretPayload } from "../extension/lib/github.js";
import { sealedBox } from "../extension/lib/sealed-box.js";

const ORIGIN = "https://vault.test";

function openSealed(sealed: string, pair: nacl.BoxKeyPair): string | null {
  const bytes = fromBase64(sealed);
  const ephemeral = bytes.slice(0, nacl.box.publicKeyLength);
  const nonce = blake2b(concat(ephemeral, pair.publicKey), undefined, nacl.box.nonceLength);
  const opened = nacl.box.open(
    bytes.slice(nacl.box.publicKeyLength),
    nonce,
    ephemeral,
    pair.secretKey,
  );
  return opened ? utf8Decode(opened) : null;
}

describe("GitHub API URLs", () => {
  const repository = { repository: "acme/api", environment: null };
  const environment = { repository: "acme/api", environment: "prod/eu west" };

  it("targets repository secrets and variables under actions", () => {
    expect(secretPublicKeyUrl(repository)).toBe(
      "https://api.github.com/repos/acme/api/actions/secrets/public-key",
    );
    expect(secretUrl(repository, "SEVENKEY_KEY")).toBe(
      "https://api.github.com/repos/acme/api/actions/secrets/SEVENKEY_KEY",
    );
    expect(variablesUrl(repository)).toBe(
      "https://api.github.com/repos/acme/api/actions/variables",
    );
    expect(variableUrl(repository, "SEVENKEY_LINK")).toBe(
      "https://api.github.com/repos/acme/api/actions/variables/SEVENKEY_LINK",
    );
  });

  it("targets environment secrets and variables with the name encoded", () => {
    const base = "https://api.github.com/repos/acme/api/environments/prod%2Feu%20west";
    expect(secretPublicKeyUrl(environment)).toBe(`${base}/secrets/public-key`);
    expect(secretUrl(environment, "SEVENKEY_KEY")).toBe(`${base}/secrets/SEVENKEY_KEY`);
    expect(variableUrl(environment, "SEVENKEY_LINK")).toBe(`${base}/variables/SEVENKEY_LINK`);
  });

  it("pages installations, repositories and environments", () => {
    expect(installationsUrl(2)).toBe(
      "https://api.github.com/user/installations?per_page=100&page=2",
    );
    expect(installationRepositoriesUrl(42, 1)).toBe(
      "https://api.github.com/user/installations/42/repositories?per_page=100&page=1",
    );
    expect(environmentsUrl("https://github.com/Acme/api.git", 1)).toBe(
      "https://api.github.com/repos/Acme/api/environments?per_page=100&page=1",
    );
  });

  it("refuses anything that is not owner/repo", () => {
    expect(() => secretUrl({ repository: "acme/../x", environment: null }, "A")).toThrow();
    expect(() => environmentsUrl("acme", 1)).toThrow();
  });

  it("sends the token only as a bearer header with the pinned API version", () => {
    expect(githubHeaders("ghu_x")).toEqual({
      Accept: "application/vnd.github+json",
      Authorization: "Bearer ghu_x",
      "X-GitHub-Api-Version": "2022-11-28",
    });
  });
});

describe("GitHub return", () => {
  it("accepts the web console and extension redirect addresses only", () => {
    expect(isGithubReturn(`${ORIGIN}/app/`, ORIGIN)).toBe(true);
    expect(
      isGithubReturn("https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/", ORIGIN),
    ).toBe(true);
    expect(isGithubReturn("https://evil.example/app/", ORIGIN)).toBe(false);
    expect(isGithubReturn(`${ORIGIN}/app/x`, ORIGIN)).toBe(false);
    expect(isGithubReturn("https://abc.chromiumapp.org.evil.example/", ORIGIN)).toBe(false);
    expect(isGithubReturn(null, ORIGIN)).toBe(false);
  });

  it("reads back what the callback writes into the fragment", () => {
    const token = `${ORIGIN}/app/#${githubOutcomeFragment({ state: "s.1", token: "abc" })}`;
    expect(readGithubOutcome(token)).toEqual({ state: "s.1", token: "abc" });
    const denied = `${ORIGIN}/app/#${githubOutcomeFragment({ state: "s.1", error: "denied" })}`;
    expect(readGithubOutcome(denied)).toEqual({ state: "s.1", error: "denied" });
    expect(readGithubOutcome(`${ORIGIN}/app/#github_error=other`)).toBeNull();
    expect(readGithubOutcome(`${ORIGIN}/app/#sso_grant=x`)).toBeNull();
    expect(readGithubOutcome("not a url")).toBeNull();
  });
});

describe("sealed box for GitHub secrets", () => {
  it("is base64 of an ephemeral key, the box and its tag, opened only by the recipient", () => {
    const recipient = nacl.box.keyPair();
    const value = "1pw1.publicKey.privateKey";
    const sealed = sealedBox(value, toBase64(recipient.publicKey));

    expect(sealed).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(fromBase64(sealed).length).toBe(
      nacl.box.publicKeyLength + nacl.box.overheadLength + value.length,
    );
    expect(sealed).not.toContain(value);
    expect(openSealed(sealed, recipient)).toBe(value);
    expect(openSealed(sealed, nacl.box.keyPair())).toBeNull();
    expect(sealedBox(value, toBase64(recipient.publicKey))).not.toBe(sealed);
  });

  it("rejects a key that is not 32 bytes", () => {
    expect(() => sealedBox("x", toBase64(new Uint8Array(31)))).toThrow();
  });

  it("builds the PUT body GitHub expects", () => {
    const recipient = nacl.box.keyPair();
    const payload = secretPayload(
      { key: toBase64(recipient.publicKey), key_id: "568250167242549743" },
      "secret",
    );
    expect(Object.keys(payload).sort()).toEqual(["encrypted_value", "key_id"]);
    expect(payload.key_id).toBe("568250167242549743");
    expect(openSealed(payload.encrypted_value, recipient)).toBe("secret");
  });
});
