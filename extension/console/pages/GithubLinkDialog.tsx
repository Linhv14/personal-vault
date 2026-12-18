import { useEffect, useState } from "preact/hooks";
import { formText } from "#ui/form-data.js";
import { isBranch, isGithubEnvironment, parseRepository } from "#core/ci.js";
import type { GithubTarget } from "#core/github.js";
import { describeError } from "#i18n/index.js";
import {
  connectGithub,
  listGithubEnvironments,
  listGithubRepositories,
  writeLinkToGithub,
  type GithubRepository,
} from "#ext/lib/github.js";
import { createLink, type Project } from "#ext/lib/projects.js";
import { useT } from "#ext/ui/i18n.js";
import { attempt } from "#ext/ui/store/feedback.js";
import { Dialog, Field } from "../components.js";
import { useConsole } from "../data.js";
import type { Created } from "./CreatedLink.js";

type Rule = "branch" | "environment";

export function GithubLinkDialog({
  project,
  onClose,
  onCreated,
}: {
  project: Project;
  onClose: () => void;
  onCreated: (created: Created) => void;
}) {
  const t = useT();
  const { detail, run } = useConsole();
  const [repositories, setRepositories] = useState<GithubRepository[] | null>(null);
  const [selected, setSelected] = useState("");
  const [environments, setEnvironments] = useState<string[] | null>(null);
  const [rule, setRule] = useState<Rule>("branch");
  const [error, setError] = useState<string | null>(null);
  const describe = (failure: unknown) => describeError(failure, t);
  const repository = repositories?.find((entry) => entry.fullName === selected) ?? null;

  const loadRepositories = () =>
    attempt(async () => {
      const found = await listGithubRepositories();
      setRepositories(found);
      setSelected((current) =>
        found.some((entry) => entry.fullName === current) ? current : (found[0]?.fullName ?? ""),
      );
    }, describe);

  useEffect(() => {
    void loadRepositories();
  }, []);

  useEffect(() => {
    setEnvironments(null);
    if (!selected) {
      return;
    }
    let current = true;
    listGithubEnvironments(selected).then(
      (found) => current && setEnvironments(found),
      (failure: unknown) => {
        if (current) {
          setEnvironments([]);
          setError(describe(failure));
        }
      },
    );
    return () => {
      current = false;
    };
  }, [selected]);

  const install = () =>
    void attempt(async () => {
      if (await connectGithub(true)) {
        await loadRepositories();
      }
    }, describe);

  return (
    <Dialog
      title={t("ci.github_title")}
      submitLabel={t("ci.github_link")}
      onClose={onClose}
      onSubmit={(form) => {
        const data = new FormData(form);
        const name = parseRepository(selected);
        const value = formText(data, "rule").trim();
        if (name === null) {
          return setError(t("ci.invalid_repository"));
        }
        if (rule === "branch" ? !isBranch(value) : !isGithubEnvironment(value)) {
          return setError(t("ci.invalid_rule"));
        }
        const target: GithubTarget = {
          repository: name,
          environment: rule === "environment" ? value : null,
        };
        void run(async () => {
          const created = await createLink(detail.org.id, project, {
            environmentId: formText(data, "environment"),
            repository: name,
            branch: rule === "branch" ? value : null,
            githubEnvironment: target.environment,
          });
          try {
            await writeLinkToGithub(target, created);
            onCreated({ repository: name, ...created, github: { written: target } });
          } catch (failure) {
            onCreated({ repository: name, ...created, github: { failure: describe(failure) } });
          }
        }, "ci.linked");
      }}
    >
      <Field label={t("ci.repository")}>
        {repositories === null ? (
          <p className="field-hint">{t("ci.github_loading")}</p>
        ) : repositories.length === 0 ? (
          <p className="field-hint">{t("ci.github_none")}</p>
        ) : (
          <select
            name="repository"
            className="mono"
            value={selected}
            onChange={(event) => {
              setSelected(event.currentTarget.value);
              setError(null);
            }}
          >
            {repositories.map((entry) => (
              <option value={entry.fullName} key={entry.fullName}>
                {entry.fullName}
              </option>
            ))}
          </select>
        )}
      </Field>
      <button type="button" className="btn ghost sm" onClick={install}>
        {t("ci.github_install")}
      </button>
      <Field label={t("console.environment")}>
        <select name="environment" defaultValue={project.content.environments.at(-1)?.id}>
          {project.content.environments.map((env) => (
            <option value={env.id} key={env.id}>
              {env.name}
            </option>
          ))}
        </select>
      </Field>
      <Field
        label={t("ci.allowed")}
        hint={t(rule === "branch" ? "ci.github_branch_hint" : "ci.github_environment_hint")}
      >
        <div className="segmented" role="radiogroup">
          {(["branch", "environment"] as const).map((entry) => (
            <button
              key={entry}
              type="button"
              role="radio"
              aria-checked={rule === entry}
              aria-selected={rule === entry}
              onClick={() => {
                setRule(entry);
                setError(null);
              }}
            >
              {t(entry === "branch" ? "ci.rule_branch" : "ci.rule_environment")}
            </button>
          ))}
        </div>
        {rule === "environment" && environments && environments.length > 0 ? (
          <select name="rule" className="mono" key={`${selected}-environments`}>
            {environments.map((name) => (
              <option value={name} key={name}>
                {name}
              </option>
            ))}
          </select>
        ) : (
          <input
            name="rule"
            className="mono"
            key={`${selected}-${rule}`}
            defaultValue={rule === "branch" ? (repository?.defaultBranch ?? "main") : "production"}
            required
            autoComplete="off"
            spellcheck={false}
            onInput={() => setError(null)}
          />
        )}
      </Field>
      {error && <p className="form-error">{error}</p>}
    </Dialog>
  );
}
