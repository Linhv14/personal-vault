import { useState } from "preact/hooks";
import { isVariable, type SecretAccess, type SecretKind } from "#core/projects.js";
import type { Secret } from "#ext/lib/projects.js";
import { Icon } from "#ext/ui/components/Icon.js";
import { IconButton } from "#ext/ui/components/IconButton.js";
import { useT } from "#ext/ui/i18n.js";
import { Badge, When } from "../components.js";
import { toast, useConsole } from "../data.js";
import { HostChips } from "./HostChips.js";
import { KindPicker } from "./project-dialogs.js";

function copy(value: string, done: string) {
  void navigator.clipboard.writeText(value).then(() => toast(done));
}

function SecretRow({
  secret,
  editable,
  busy,
  onSave,
  onDelete,
  onAccess,
  onHosts,
  onHistory,
}: {
  secret: Secret;
  editable: boolean;
  busy: boolean;
  onSave: (value: string, kind: SecretKind) => Promise<boolean>;
  onDelete: () => void;
  onAccess: (access: SecretAccess) => void;
  onHosts: (hosts: string[]) => void;
  onHistory: () => void;
}) {
  const t = useT();
  const { emailOf } = useConsole();
  const variable = isVariable(secret);
  const [shown, setShown] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [kind, setKind] = useState<SecretKind>(secret.kind ?? "secret");

  return (
    <tr
      className={draft !== null ? "editing" : busy ? "pending-row" : ""}
      aria-busy={busy || undefined}
    >
      <td className="secret-name">
        <code>{secret.name}</code>
        {variable && <Badge>{t("console.kind_variable")}</Badge>}
      </td>
      <td className="secret-value">
        {draft !== null ? (
          <form
            className="inline-edit"
            onSubmit={(event) => {
              event.preventDefault();
              const value = draft;
              setDraft(null);
              void onSave(value, kind).then((saved) => {
                if (!saved) {
                  setDraft(value);
                }
              });
            }}
          >
            <textarea
              className="mono"
              rows={Math.min(6, Math.max(1, draft.split("\n").length))}
              value={draft}
              autoFocus
              spellcheck={false}
              aria-label={secret.name}
              onInput={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setDraft(null);
                }
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className="inline-edit-actions">
              <KindPicker value={kind} onChange={setKind} />
              <button type="submit" className="btn primary sm">
                {t("projects.save")}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => setDraft(null)}>
                {t("pin.cancel")}
              </button>
            </div>
          </form>
        ) : variable ? (
          <span className="value-plain">
            {secret.value || <span className="muted">{t("console.empty_value")}</span>}
          </span>
        ) : (
          <button
            type="button"
            className={shown ? "value-toggle shown" : "value-toggle"}
            title={t(shown ? "projects.hide" : "projects.reveal")}
            onClick={() => {
              if (!shown) {
                onAccess("revealed");
              }
              setShown(!shown);
            }}
          >
            {shown
              ? secret.value || <span className="muted">{t("console.empty_value")}</span>
              : "••••••••••••"}
          </button>
        )}
      </td>
      <td className="secret-hosts">
        {variable ? (
          <span className="muted">—</span>
        ) : (
          <HostChips
            hosts={secret.hosts ?? []}
            name={secret.name}
            value={secret.value}
            editable={editable}
            onChange={onHosts}
          />
        )}
      </td>
      <td className="muted secret-updated" title={emailOf(secret.updatedBy)}>
        <When at={secret.updatedAt} />
      </td>
      <td className="row-actions">
        <div className="row-actions-inner">
          <IconButton
            icon="copy"
            label={t("projects.copy")}
            onClick={() => {
              if (!variable) {
                onAccess("copied");
              }
              copy(secret.value, t("console.copied_name", { name: secret.name }));
            }}
          />
          <IconButton icon="history" label={t("console.history")} onClick={onHistory} />
          {editable && (
            <>
              <IconButton
                icon="pencil"
                label={t("projects.edit")}
                onClick={() => {
                  if (!variable) {
                    onAccess("revealed");
                  }
                  setKind(secret.kind ?? "secret");
                  setDraft(secret.value);
                }}
              />
              <IconButton
                icon="trash"
                className="danger"
                label={t("projects.delete_secret")}
                onClick={onDelete}
              />
            </>
          )}
        </div>
      </td>
    </tr>
  );
}

export function SecretsTable({
  secrets,
  query,
  editable,
  busyIds,
  onSave,
  onDelete,
  onAccess,
  onHosts,
  onHistory,
}: {
  secrets: Secret[];
  query: string;
  editable: boolean;
  busyIds: ReadonlySet<string>;
  onSave: (secret: Secret, value: string, kind: SecretKind) => Promise<boolean>;
  onDelete: (secret: Secret) => void;
  onAccess: (access: SecretAccess, secretId: string) => void;
  onHosts: (secret: Secret, hosts: string[]) => void;
  onHistory: (secret: Secret) => void;
}) {
  const t = useT();
  const needle = query.trim().toLowerCase();
  const visible = secrets.filter((secret) => secret.name.toLowerCase().includes(needle));
  if (secrets.length === 0) {
    return null;
  }
  return (
    <>
      <table className="table secrets-table">
        <colgroup>
          <col className="col-name" />
          <col />
          <col className="col-hosts" />
          <col className="col-updated" />
          <col className="col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th>{t("console.secret_name")}</th>
            <th>{t("projects.secret_value")}</th>
            <th title={t("console.agent_hosts_hint")}>{t("console.agent_hosts")}</th>
            <th>{t("console.last_change")}</th>
            <th aria-label={t("console.actions")} />
          </tr>
        </thead>
        <tbody>
          {visible.map((secret) => (
            <SecretRow
              key={secret.id}
              secret={secret}
              editable={editable}
              busy={busyIds.has(secret.id)}
              onSave={(value, kind) => onSave(secret, value, kind)}
              onDelete={() => onDelete(secret)}
              onAccess={(access) => onAccess(access, secret.id)}
              onHosts={(hosts) => onHosts(secret, hosts)}
              onHistory={() => onHistory(secret)}
            />
          ))}
        </tbody>
      </table>
      {visible.length === 0 && (
        <p className="table-empty">
          <Icon name="search" />
          {t("console.no_match")}
        </p>
      )}
    </>
  );
}
