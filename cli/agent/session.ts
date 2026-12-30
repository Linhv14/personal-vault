import { toBase64, utf8Encode, type Bytes } from "#core/bytes.js";
import {
  deriveAuthKey,
  deriveMasterKey,
  deriveWrappingKey,
  importVaultKey,
  open,
  type KdfParams,
  type SealedData,
} from "#core/crypto.js";
import { randomKey, unwrapForRecipient, wrapForRecipient, type Identity } from "#core/identity.js";
import { teamKeyContext, type OrgRole, type TeamView, type WrappedKey } from "#core/org-model.js";
import {
  openProject,
  sealProject,
  refersTo,
  openSecretWithOrigin,
  sealSecret,
  type Environment,
  type ProjectContent,
  type SecretAccess,
  type SecretContent,
} from "#core/projects.js";

export class AgentError extends Error {}

export class Unreachable extends AgentError {}

export class ServerRefusal extends AgentError {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly params: Record<string, unknown>,
  ) {
    super(message);
  }
}

interface LoginAnswer {
  token?: string;
  expiresAt?: number;
  wrappedVaultKey?: SealedData;
  twoFactor?: string;
  challenge?: string;
}

const CODE_ATTEMPTS = 3;

export interface Session {
  server: string;
  token: string;
  expiresAt?: number;
  identity: Identity;
  request: typeof fetch;
}

export type StoredSecret = SecretContent & { id: string };

export interface Selected {
  orgId: string;
  teamId: string;
  projectId: string;
  projectName: string;
  project: ProjectContent;
  generation: number;
  environment: Environment;
  secrets: StoredSecret[];
}

export async function call<T>(
  request: typeof fetch,
  server: string,
  path: string,
  init: RequestInit & { token?: string } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) {
    headers.set("Content-Type", "application/json");
  }
  if (init.token) {
    headers.set("Authorization", `Bearer ${init.token}`);
  }
  let response: Response;
  try {
    response = await request(`${server}${path}`, { ...init, headers });
  } catch {
    throw new Unreachable(`Cannot reach ${server}`);
  }
  const body = (await response.json().catch(() => ({}))) as T & {
    error?: string;
    code?: string;
    params?: Record<string, unknown>;
  };
  if (response.status === 401 && init.token) {
    throw new AgentError("Your 7key session has expired. Run: 7key login");
  }
  if (!response.ok) {
    throw new ServerRefusal(
      `${server} refused ${path} (${response.status}): ${body.error ?? ""}`,
      response.status,
      body.code,
      body.params ?? {},
    );
  }
  return body;
}

async function masterKeyOf(
  request: typeof fetch,
  origin: string,
  email: string,
  password: string,
): Promise<Bytes> {
  const { kdf } = await call<{ kdf: KdfParams }>(request, origin, "/api/auth/prelogin", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
  return deriveMasterKey(email, password, kdf);
}

export async function signIn(
  server: string,
  email: string,
  password: string,
  request: typeof fetch = fetch,
  askCode?: (question: string) => Promise<string>,
): Promise<Session> {
  const origin = new URL(server).origin;
  const masterKey = await masterKeyOf(request, origin, email, password);
  const authKey = toBase64(await deriveAuthKey(masterKey));
  let login = await call<LoginAnswer>(request, origin, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, authKey }),
  }).catch((error: unknown) => {
    throw error instanceof AgentError
      ? signInError(error, "Wrong email or master password")
      : error;
  });
  if (login.twoFactor === "required" && login.challenge) {
    if (!askCode) {
      throw new AgentError("This account uses two-factor authentication. Run 7key login first");
    }
    login = await secondFactor(request, origin, login.challenge, askCode);
  }
  if (!login.token || !login.wrappedVaultKey) {
    throw new AgentError(
      "The server asked for a sign-in step this 7key does not know. Update 7key",
    );
  }
  return openSession(request, origin, masterKey, {
    token: login.token,
    expiresAt: login.expiresAt,
    wrappedVaultKey: login.wrappedVaultKey,
  });
}

export async function unlockAccount(
  request: typeof fetch,
  origin: string,
  account: { email: string; kdf: KdfParams },
  password: string,
  answer: { token: string; expiresAt?: number; wrappedVaultKey: SealedData },
): Promise<Session> {
  const masterKey = await deriveMasterKey(account.email, password, account.kdf);
  return openSession(request, origin, masterKey, answer).catch((error: unknown) => {
    if (error instanceof DOMException && error.name === "OperationError") {
      throw new AgentError("Wrong master password");
    }
    throw error;
  });
}

async function openSession(
  request: typeof fetch,
  origin: string,
  masterKey: Bytes,
  answer: { token: string; expiresAt?: number; wrappedVaultKey: SealedData },
): Promise<Session> {
  const vaultKey = await importVaultKey(
    await open(await deriveWrappingKey(masterKey), answer.wrappedVaultKey),
  );
  const { identity } = await call<{
    identity: { publicKey: string; wrappedPrivateKey: SealedData } | null;
  }>(request, origin, "/api/account/identity", { token: answer.token });
  if (!identity) {
    throw new AgentError("This account has no key pair yet. Open the 7key console once first.");
  }
  return {
    server: origin,
    token: answer.token,
    expiresAt: answer.expiresAt,
    request,
    identity: {
      publicKey: identity.publicKey,
      privateKey: await open(
        vaultKey,
        identity.wrappedPrivateKey,
        utf8Encode("personal-vault/account-private-key"),
      ),
    },
  };
}

function signInError(error: AgentError, fallback: string): AgentError {
  if (error instanceof ServerRefusal && error.status === 429) {
    return new AgentError(
      `Too many attempts. Try again in ${String(error.params.seconds)} seconds`,
    );
  }
  if (error instanceof ServerRefusal && error.code === "auth.sso_required") {
    return new AgentError("Your organization requires single sign-on. Run: 7key login --sso");
  }
  if (error instanceof ServerRefusal && error.code === "auth.two_factor_expired") {
    return new AgentError("The sign-in timed out. Run 7key login again");
  }
  return error instanceof ServerRefusal ? new AgentError(fallback) : error;
}

async function secondFactor(
  request: typeof fetch,
  origin: string,
  challenge: string,
  askCode: (question: string) => Promise<string>,
): Promise<LoginAnswer> {
  for (let attempt = 1; ; attempt++) {
    const question = attempt === 1 ? "2FA code (or backup code): " : "Wrong code. 2FA code: ";
    const code = (await askCode(question)).trim();
    try {
      return await call<LoginAnswer>(request, origin, "/api/auth/login/2fa", {
        method: "POST",
        body: JSON.stringify({ challenge, code }),
      });
    } catch (error) {
      const wrong = error instanceof ServerRefusal && error.code === "auth.invalid_2fa";
      if (!wrong || attempt >= CODE_ATTEMPTS) {
        throw error instanceof AgentError ? signInError(error, "Wrong 2FA code") : error;
      }
    }
  }
}

export async function signOut(session: Session): Promise<void> {
  await call(session.request, session.server, "/api/auth/logout", {
    method: "POST",
    token: session.token,
  }).catch(() => {});
}

export interface ProjectChoice {
  orgId: string;
  orgName: string;
  teamId: string;
  teamName: string;
  projectId: string;
  content: ProjectContent;
  secretCount: number;
  generation: number;
  teamKey: Uint8Array<ArrayBuffer>;
}

export interface EnvironmentRef {
  orgId: string;
  teamId: string;
  projectId: string;
  environmentId: string;
}

export function findEnvironment(
  content: ProjectContent,
  wanted: { id?: string; name?: string },
): Environment {
  const environment = content.environments.find((entry) =>
    wanted.name ? refersTo(wanted.name, entry) : entry.id === wanted.id,
  );
  if (environment) {
    return environment;
  }
  const names = content.environments.map((entry) => entry.name).join(", ");
  throw new AgentError(
    wanted.name
      ? `No environment "${wanted.name}" in ${content.name} (${names})`
      : "The linked environment is gone; run 7key link",
  );
}

function getter(session: Session) {
  return <T>(path: string) =>
    call<T>(session.request, session.server, path, { token: session.token });
}

export interface OrgChoice {
  id: string;
  name: string;
  role: OrgRole;
}

export async function listOrgs(session: Session): Promise<OrgChoice[]> {
  const { orgs } = await getter(session)<{ orgs: OrgChoice[] }>("/api/orgs");
  return orgs;
}

export async function deleteOrg(
  session: Session,
  orgId: string,
  owner: { email: string; password: string },
): Promise<void> {
  const { request, server, token } = session;
  const masterKey = await masterKeyOf(request, server, owner.email, owner.password);
  await call(request, server, `/api/orgs/${orgId}/delete`, {
    method: "POST",
    token,
    body: JSON.stringify({ authKey: toBase64(await deriveAuthKey(masterKey)) }),
  });
}

interface OrgDetail {
  teams: TeamView[];
  projects: Record<
    string,
    { generation: number; projects: { id: string; sealed: SealedData; secretCount: number }[] }
  >;
}

function orgDetail(session: Session, orgId: string): Promise<OrgDetail> {
  return getter(session)<OrgDetail>(`/api/orgs/${orgId}`);
}

export interface TeamChoice {
  id: string;
  name: string;
  generation: number;
  wrappedKey: WrappedKey;
}

export async function listTeams(session: Session, orgId: string): Promise<TeamChoice[]> {
  const { teams } = await orgDetail(session, orgId);
  return teams.flatMap(({ id, name, generation, wrappedKey }) =>
    wrappedKey ? [{ id, name, generation, wrappedKey }] : [],
  );
}

export async function listTeamNames(
  session: Session,
  orgId: string,
): Promise<{ id: string; name: string; joined: boolean }[]> {
  const { teams } = await orgDetail(session, orgId);
  return teams.map(({ id, name, wrappedKey }) => ({ id, name, joined: wrappedKey !== null }));
}

export async function createTeam(session: Session, orgId: string, name: string): Promise<void> {
  const id = crypto.randomUUID();
  const wrappedKey = await wrapForRecipient(
    session.identity.publicKey,
    randomKey(),
    teamKeyContext(id, 0),
  );
  await call(session.request, session.server, `/api/orgs/${orgId}/teams`, {
    method: "POST",
    token: session.token,
    body: JSON.stringify({ id, name, wrappedKey }),
  });
}

export async function deleteProject(session: Session, choice: ProjectChoice): Promise<void> {
  const { orgId, teamId, projectId } = choice;
  await call(
    session.request,
    session.server,
    `/api/orgs/${orgId}/teams/${teamId}/projects/${projectId}`,
    { method: "DELETE", token: session.token },
  );
}

export async function createProject(
  session: Session,
  orgId: string,
  team: TeamChoice,
  content: ProjectContent,
): Promise<string> {
  const teamKey = new Uint8Array(
    await unwrapForRecipient(
      session.identity,
      team.wrappedKey,
      teamKeyContext(team.id, team.generation),
    ),
  );
  const projectId = crypto.randomUUID();
  await call(session.request, session.server, `/api/orgs/${orgId}/teams/${team.id}/projects`, {
    method: "POST",
    token: session.token,
    body: JSON.stringify({
      id: projectId,
      sealed: await sealProject(teamKey, projectId, team.generation, content),
      generation: team.generation,
    }),
  });
  return projectId;
}

export async function listProjects(
  session: Session,
  org: { id: string; name: string },
): Promise<ProjectChoice[]> {
  const detail = await orgDetail(session, org.id);
  const choices: ProjectChoice[] = [];
  for (const team of detail.teams) {
    const listed = detail.projects[team.id];
    if (!team.wrappedKey || !listed) {
      continue;
    }
    const teamKey = new Uint8Array(
      await unwrapForRecipient(
        session.identity,
        team.wrappedKey,
        teamKeyContext(team.id, listed.generation),
      ),
    );
    for (const record of listed.projects) {
      choices.push({
        orgId: org.id,
        orgName: org.name,
        teamId: team.id,
        teamName: team.name,
        projectId: record.id,
        content: await openProject(teamKey, record.id, listed.generation, record.sealed),
        secretCount: record.secretCount,
        generation: listed.generation,
        teamKey,
      });
    }
  }
  return choices;
}

async function openEnvironment(
  session: Session,
  choice: ProjectChoice,
  environment: Environment,
): Promise<Selected> {
  const { secrets } = await getter(session)<{ secrets: { id: string; sealed: SealedData }[] }>(
    `/api/orgs/${choice.orgId}/teams/${choice.teamId}/projects/${choice.projectId}/environments/${environment.id}/secrets`,
  );
  const opened = await Promise.all(
    secrets.map(async (record) => ({
      ...(
        await openSecretWithOrigin(
          choice.content,
          {
            projectId: choice.projectId,
            generation: choice.generation,
            environmentId: environment.id,
            secretId: record.id,
          },
          record.sealed,
        )
      ).content,
      id: record.id,
    })),
  );
  return {
    orgId: choice.orgId,
    teamId: choice.teamId,
    projectId: choice.projectId,
    projectName: choice.content.name,
    project: choice.content,
    generation: choice.generation,
    environment,
    secrets: opened.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function loadEnvironment(
  session: Session,
  ref: EnvironmentRef,
  environmentName?: string,
): Promise<Selected> {
  const org = (await listOrgs(session)).find((entry) => entry.id === ref.orgId);
  if (!org) {
    throw new AgentError("The linked organization is gone or you left it; run 7key link");
  }
  const choice = (await listProjects(session, org)).find(
    (entry) => entry.projectId === ref.projectId && entry.teamId === ref.teamId,
  );
  if (!choice) {
    throw new AgentError("The linked project is gone or out of reach; run 7key link");
  }
  const environment = findEnvironment(choice.content, {
    id: ref.environmentId,
    name: environmentName,
  });
  return openEnvironment(session, choice, environment);
}

export async function selectProject(
  session: Session,
  projectName: string,
  orgName?: string,
): Promise<ProjectChoice> {
  const matches: ProjectChoice[] = [];
  for (const org of (await listOrgs(session)).filter(
    (entry) => !orgName || refersTo(orgName, entry),
  )) {
    for (const choice of await listProjects(session, org)) {
      if (refersTo(projectName, { id: choice.projectId, name: choice.content.name })) {
        matches.push(choice);
      }
    }
  }
  if (matches.length === 0) {
    const scope = orgName ? ` of ${orgName}` : "";
    throw new AgentError(`No project "${projectName}" in your teams${scope}`);
  }
  if (matches.length > 1) {
    const places = matches.map((entry) => `${entry.orgName} / ${entry.teamName}`).join(", ");
    throw new AgentError(`"${projectName}" is in ${places}; pass --org, or the project id`);
  }
  return matches[0]!;
}

export async function selectEnvironment(
  session: Session,
  projectName: string,
  environmentName: string,
  orgName?: string,
): Promise<Selected> {
  const choice = await selectProject(session, projectName, orgName);
  const environment = findEnvironment(choice.content, { name: environmentName });
  return openEnvironment(session, choice, environment);
}

export async function saveProject(
  session: Session,
  choice: ProjectChoice,
  content: ProjectContent,
): Promise<void> {
  const { orgId, teamId, projectId, generation, teamKey } = choice;
  await call(
    session.request,
    session.server,
    `/api/orgs/${orgId}/teams/${teamId}/projects/${projectId}`,
    {
      method: "PUT",
      token: session.token,
      body: JSON.stringify({
        sealed: await sealProject(teamKey, projectId, generation, content),
        generation,
      }),
    },
  );
}

const WRITE_BATCH = 500;

export async function writeSecrets(
  session: Session,
  selected: Selected,
  writes: StoredSecret[],
): Promise<void> {
  const sealed = await Promise.all(
    writes.map(async ({ id, ...content }) => ({
      id,
      environmentId: selected.environment.id,
      sealed: await sealSecret(
        selected.project,
        {
          projectId: selected.projectId,
          generation: selected.generation,
          environmentId: selected.environment.id,
          secretId: id,
        },
        content,
      ),
    })),
  );
  const path = `/api/orgs/${selected.orgId}/teams/${selected.teamId}/projects/${selected.projectId}/secrets`;
  for (let start = 0; start < sealed.length; start += WRITE_BATCH) {
    await call(session.request, session.server, path, {
      method: "POST",
      token: session.token,
      body: JSON.stringify({
        generation: selected.generation,
        secrets: sealed.slice(start, start + WRITE_BATCH),
      }),
    });
  }
}

export async function deleteSecrets(
  session: Session,
  selected: Selected,
  ids: string[],
): Promise<void> {
  const path = `/api/orgs/${selected.orgId}/teams/${selected.teamId}/projects/${selected.projectId}/secrets/delete`;
  for (let start = 0; start < ids.length; start += WRITE_BATCH) {
    await call(session.request, session.server, path, {
      method: "POST",
      token: session.token,
      body: JSON.stringify({ ids: ids.slice(start, start + WRITE_BATCH) }),
    });
  }
}

const ACCESS_RETRY_DELAYS_MS = [500, 2000];

function worthRetrying(error: unknown): boolean {
  return error instanceof Unreachable || (error instanceof ServerRefusal && error.status >= 500);
}

export async function noteAccess(
  session: Session,
  selected: Selected,
  access: SecretAccess,
  pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const path = `/api/orgs/${selected.orgId}/teams/${selected.teamId}/projects/${selected.projectId}/access`;
  const body = JSON.stringify({ events: [{ environmentId: selected.environment.id, access }] });
  for (let attempt = 0; ; attempt++) {
    try {
      await call(session.request, session.server, path, {
        method: "POST",
        token: session.token,
        body,
      });
      return;
    } catch (error) {
      const delay = ACCESS_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !worthRetrying(error)) {
        const reason = error instanceof Error ? error.message : String(error);
        process.stderr.write(
          `7key: could not record this access in the activity log (${reason})\n`,
        );
        return;
      }
      await pause(delay);
    }
  }
}
