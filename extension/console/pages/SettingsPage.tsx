import { useState } from "preact/hooks";
import { formText } from "#ui/form-data.js";
import { createOrg, deleteOrg, isOrgAdmin, planLimits, removeMember } from "#ext/lib/orgs.js";
import { requireAuthKey } from "#ext/lib/reauth.js";
import { Fingerprint } from "#ext/ui/components/Fingerprint.js";
import { useT } from "#ext/ui/i18n.js";
import {
  Badge,
  Dialog,
  Field,
  MasterPasswordField,
  PageHeader,
  PanelHead,
  RoleBadge,
  Usage,
} from "../components.js";
import { useConsole } from "../data.js";
import { ROLE_LABEL } from "../labels.js";
import { href, navigate } from "../router.js";
import { SsoLinkPanel, SsoSettingsPanel } from "#ext/commercial.js";
import { DomainsPanel } from "./DomainsPanel.js";

type Modal = "create" | "leave" | "delete" | null;

export function SettingsPage() {
  const t = useT();
  const { detail, identity, projects, me, run, orgs } = useConsole();
  const [modal, setModal] = useState<Modal>(null);
  const { org, members, invites, teams } = detail;
  const limits = planLimits(org.plan);
  const deletable = teams.length === 0 && members.length === 1;

  return (
    <>
      <PageHeader title={t("console.settings")} />

      {isOrgAdmin(org.role) && (
        <section className="panel">
          <PanelHead
            title={t("console.usage")}
            text={t("orgs.your_role", { role: t(ROLE_LABEL[org.role]) })}
          />
          <div className="usage-grid">
            <Usage
              label={t("console.seats")}
              used={members.length + invites.length}
              limit={limits.seats}
            />
            <Usage label={t("orgs.teams")} used={teams.length} limit={limits.teams} />
            <Usage label={t("projects.tab")} used={projects?.length ?? 0} limit={limits.projects} />
          </div>
        </section>
      )}

      {isOrgAdmin(org.role) && <DomainsPanel key={detail.org.allowedDomains.join()} />}

      {isOrgAdmin(org.role) && <SsoSettingsPanel key={org.id} />}

      <SsoLinkPanel key={`link-${org.id}`} />

      <section className="panel">
        <PanelHead title={t("console.your_key")} text={t("console.your_key_hint")} />
        <Fingerprint publicKey={identity.publicKey} />
      </section>

      <section className="panel">
        <PanelHead
          title={t("console.organizations")}
          text={t("console.organizations_hint")}
          action={
            <button type="button" className="btn" onClick={() => setModal("create")}>
              {t("orgs.create_title")}
            </button>
          }
        />
        <table className="table">
          <thead>
            <tr>
              <th>{t("console.secret_name")}</th>
              <th>{t("orgs.role")}</th>
            </tr>
          </thead>
          <tbody>
            {orgs.map((entry) => (
              <tr key={entry.id}>
                <td>
                  <span className="cell-title">
                    <a href={href(entry.id, { page: "projects" })}>{entry.name}</a>
                    {entry.id === org.id && <Badge>{t("console.current")}</Badge>}
                  </span>
                </td>
                <td>
                  <RoleBadge role={entry.role} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {org.role !== "owner" && me && (
        <section className="panel danger-zone">
          <PanelHead
            title={t("orgs.leave")}
            text={t("console.leave_text")}
            action={
              <button type="button" className="btn danger" onClick={() => setModal("leave")}>
                {t("orgs.leave")}
              </button>
            }
          />
        </section>
      )}

      {org.role === "owner" && (
        <section className="panel danger-zone">
          <PanelHead
            title={t("orgs.delete")}
            text={t(deletable ? "console.delete_org_text" : "error.orgs.not_empty")}
            action={
              <button
                type="button"
                className="btn danger"
                disabled={!deletable}
                onClick={() => setModal("delete")}
              >
                {t("orgs.delete")}
              </button>
            }
          />
        </section>
      )}

      {modal === "create" && (
        <Dialog
          title={t("orgs.create_title")}
          submitLabel={t("orgs.create")}
          onClose={() => setModal(null)}
          onSubmit={(form) => {
            const name = formText(new FormData(form), "name").trim();
            void run(async () => {
              const created = await createOrg(name);
              setModal(null);
              navigate(created.id, { page: "projects" });
            }, "orgs.created");
          }}
        >
          <Field label={t("orgs.name")}>
            <input name="name" maxLength={80} required autoFocus />
          </Field>
        </Dialog>
      )}
      {modal === "delete" && (
        <Dialog
          title={t("orgs.delete")}
          description={t("orgs.delete_confirm", { name: org.name })}
          highlight={[org.name]}
          submitLabel={t("orgs.delete")}
          danger
          onClose={() => setModal(null)}
          onSubmit={(form) => {
            const password = formText(new FormData(form), "password");
            void run(async () => {
              await deleteOrg(org.id, await requireAuthKey(password));
              setModal(null);
              location.hash = "";
            }, "orgs.deleted");
          }}
        >
          <MasterPasswordField />
        </Dialog>
      )}
      {modal === "leave" && me && (
        <Dialog
          title={t("orgs.leave")}
          description={t("orgs.leave_confirm", { name: org.name })}
          highlight={[org.name]}
          submitLabel={t("orgs.leave")}
          danger
          onClose={() => setModal(null)}
          onSubmit={() =>
            void run(async () => {
              await removeMember(org.id, me.accountId);
              setModal(null);
              location.hash = "";
            }, "orgs.left")
          }
        />
      )}
    </>
  );
}
