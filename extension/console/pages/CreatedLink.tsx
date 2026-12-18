import { useEffect, useState } from "preact/hooks";
import { ACTION_MAJOR, ACTION_REPOSITORY, DEFAULT_SERVER } from "#core/brand.js";
import { KEY_SECRET_NAME, LINK_VARIABLE_NAME, type GithubTarget } from "#core/github.js";
import { getLocal } from "#ext/lib/storage.js";
import { IconButton } from "#ext/ui/components/IconButton.js";
import { useT } from "#ext/ui/i18n.js";
import { Dialog, Field } from "../components.js";
import { toast } from "../data.js";

export interface Created {
  repository: string;
  reference: string;
  repoKey: string;
  github?: { written: GithubTarget } | { failure: string };
}

function copy(value: string, done: string) {
  void navigator.clipboard.writeText(value).then(() => toast(done));
}

function workflow(link: string, environment: string | null, server: string): string {
  return [
    "permissions:",
    "  id-token: write",
    "  contents: read",
    "",
    ...(environment === null ? [] : [`environment: ${environment}`, ""]),
    "steps:",
    `  - uses: ${ACTION_REPOSITORY}@${ACTION_MAJOR}`,
    "    with:",
    `      link: ${link}`,
    `      key: \${{ secrets.${KEY_SECRET_NAME} }}`,
    ...(server === DEFAULT_SERVER ? [] : [`      server: ${server}`]),
  ].join("\n");
}

export function CreatedDialog({ created, onClose }: { created: Created; onClose: () => void }) {
  const t = useT();
  const [server, setServer] = useState(
    location.origin.startsWith("chrome-extension") ? DEFAULT_SERVER : location.origin,
  );
  useEffect(() => {
    if (!location.origin.startsWith("chrome-extension")) {
      return;
    }
    void getLocal().then(({ apiUrl }) => apiUrl && setServer(apiUrl.replace(/\/$/, "")));
  }, []);
  const written = created.github && "written" in created.github ? created.github.written : null;
  const failure = created.github && "failure" in created.github ? created.github.failure : null;
  const snippet = written
    ? workflow(`\${{ vars.${LINK_VARIABLE_NAME} }}`, written.environment, server)
    : workflow(created.reference, null, server);
  return (
    <Dialog
      title={t("ci.created_title", { repository: created.repository })}
      submitLabel={t("console.done")}
      onClose={onClose}
      onSubmit={onClose}
    >
      {written && (
        <p className="field-hint">
          {written.environment === null
            ? t("ci.github_written_repository", { repository: created.repository })
            : t("ci.github_written_environment", { environment: written.environment })}
        </p>
      )}
      {failure && (
        <p className="alert" role="alert">
          {t("ci.github_write_failed", { reason: failure })}
        </p>
      )}
      {!written && (
        <Field label={KEY_SECRET_NAME} hint={t("ci.key_hint")}>
          <div className="copy-field">
            <code>{created.repoKey}</code>
            <IconButton
              icon="copy"
              label={t("projects.copy")}
              onClick={() => copy(created.repoKey, t("projects.copied"))}
            />
          </div>
        </Field>
      )}
      <Field label={t("ci.workflow")}>
        <div className="copy-field block">
          <pre>{snippet}</pre>
          <IconButton
            icon="copy"
            label={t("projects.copy")}
            onClick={() => copy(snippet, t("projects.copied"))}
          />
        </div>
      </Field>
    </Dialog>
  );
}
