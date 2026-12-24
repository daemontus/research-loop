/**
 * The Dashboard's client for the daemon API.
 *
 * The API token is entered once in the page and kept in `localStorage`. It is
 * never put in a URL: every request carries it as an `Authorization: Bearer`
 * header. Every type of the API is the daemon's own: `src/schema.ts` is the one
 * place they are written, and only its types are imported (never its code).
 */
import type {
  AgentDefinition,
  AgentDefinitionListResponse,
  ApiError as ApiErrorBody,
  Binding,
  BindingListResponse,
  CatalogProviderSummary,
  Compaction,
  CompactionStrategyListResponse,
  CreateAgentDefinitionRequest,
  CreateEnvironmentRequest,
  CreateGitIdentityRequest,
  CreateProjectRequest,
  CreateProviderRequest,
  ContainerLimits,
  Environment,
  GitHazardReport,
  GitHubStatusResponse,
  GitIdentity,
  GitIdentityCheck,
  HealthResponse,
  HumanMessage,
  InboxDismissResponse,
  InboxResponse,
  Job,
  LaunchSessionRequest,
  Mention,
  MentionListResponse,
  ModelMetadataPatch,
  Notification,
  NotificationListResponse,
  OwnerNotice,
  PodmanCheckReport,
  Project,
  ProjectReadiness,
  Provider,
  ProviderLimitsRequest,
  PurgeResponse,
  Secret,
  Session,
  Settings,
  SetupStatus,
  Skill,
  StorageReport,
  TestEmailResponse,
  Tombstone,
  TranscriptPage,
  UpdateAgentDefinitionRequest,
  UpdateEnvironmentRequest,
  UpdateGitIdentityRequest,
  UpdateProjectRequest,
  UpdateProviderRequest,
  UpdateSettingsRequest,
  UploadResponse,
  UsageReport,
  WorkflowInfo,
} from "../../src/schema.ts";

export type * from "../../src/schema.ts";

const TOKEN_KEY = "pat-a-mat.token";

/** A request the daemon refused: its message, the API's error code and the HTTP status. */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

/** What a failure says to the Operator, whatever was thrown. */
export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The error of a response that is not ok; a body that is not the API's error shape keeps the status. */
async function errorOf(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => null);
  if (body !== null && typeof body === "object" && "error" in body) {
    const { code, message } = (body as ApiErrorBody).error;
    return new ApiError(response.status, code, message);
  }
  return new ApiError(response.status, "http_error", `HTTP ${response.status}`);
}

/** `GET /api/skills`: every skill in the library, by name. */
export async function fetchSkills(token: string, signal?: AbortSignal): Promise<Skill[]> {
  const body = await request<{ skills: Skill[] }>(token, "/api/skills", signal === undefined ? {} : { signal });
  return body.skills;
}

/** `POST /api/skills` with a local host folder. */
export async function addLocalSkill(
  token: string,
  path: string,
  options: { pin?: boolean; repin?: boolean } = {},
): Promise<Skill> {
  return await request<Skill>(token, "/api/skills", {
    method: "POST",
    body: JSON.stringify({ source: { kind: "local", path }, ...options }),
  });
}

/** `POST /api/skills` from skills.sh (the daemon runs the `skills` CLI on the host). */
export async function installSkillFromRegistry(
  token: string,
  ref: string,
  options: { skill?: string; pin?: boolean; repin?: boolean } = {},
): Promise<Skill> {
  const source: { kind: "skills.sh"; ref: string; skill?: string } = { kind: "skills.sh", ref };
  if (options.skill !== undefined && options.skill.trim() !== "") source.skill = options.skill.trim();
  return await request<Skill>(token, "/api/skills", {
    method: "POST",
    body: JSON.stringify({
      source,
      ...(options.pin === undefined ? {} : { pin: options.pin }),
      ...(options.repin === undefined ? {} : { repin: options.repin }),
    }),
  });
}

/** `PUT /api/skills/{name}/pin`: pin or unpin a skill. */
export async function pinSkill(token: string, name: string, pinned: boolean): Promise<Skill> {
  return await request<Skill>(token, `/api/skills/${encodeURIComponent(name)}/pin`, {
    method: "PUT",
    body: JSON.stringify({ pinned }),
  });
}

/** `DELETE /api/skills/{name}`: remove a skill from the library. */
export async function removeSkill(token: string, name: string): Promise<void> {
  await request<null>(token, `/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** The token the Operator entered, or null. */
export function storedToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function storeToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // A browser that refuses localStorage still works for this page view.
  }
}

export function forgetToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  if (!response.ok) throw await errorOf(response);
  return (await response.json().catch(() => null)) as T;
}

/** `GET /api/providers`: every configured Provider. */
export async function fetchProviders(token: string, signal?: AbortSignal): Promise<Provider[]> {
  const body = await request<{ providers: Provider[] }>(token, "/api/providers", signal === undefined ? {} : { signal });
  return body.providers;
}

/** `GET /api/providers/catalog`: the Providers this build can add from pi-ai's catalog. */
export async function fetchCatalog(token: string, signal?: AbortSignal): Promise<CatalogProviderSummary[]> {
  const body = await request<{ providers: CatalogProviderSummary[] }>(
    token,
    "/api/providers/catalog",
    signal === undefined ? {} : { signal },
  );
  return body.providers;
}

/** `POST /api/providers`: add a catalog Provider or a custom OpenAI-compatible endpoint. */
export async function createProvider(
  token: string,
  body: CreateProviderRequest,
): Promise<Provider> {
  return await request<Provider>(token, "/api/providers", { method: "POST", body: JSON.stringify(body) });
}

/** `PATCH /api/providers/{id}`: rename a Provider or change a custom one's base URL. */
export async function updateProvider(
  token: string,
  id: string,
  body: UpdateProviderRequest,
): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** `DELETE /api/providers/{id}`: delete a Provider, its models and its key. */
export async function deleteProvider(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** `PUT /api/providers/{id}/key`: set the API key. The key never comes back. */
export async function setProviderKey(token: string, id: string, apiKey: string): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}/key`, {
    method: "PUT",
    body: JSON.stringify({ apiKey }),
  });
}

/** `DELETE /api/providers/{id}/key`: forget the API key. */
export async function deleteProviderKey(token: string, id: string): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}/key`, { method: "DELETE" });
}

/** `PUT /api/providers/{id}/limits`: change the concurrency cap, the budget or the retry policies. */
export async function setProviderLimits(token: string, id: string, body: ProviderLimitsRequest): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}/limits`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** `PUT /api/providers/{id}/models/{modelId}`: pin (or clear) model metadata. */
export async function putModelMetadata(
  token: string,
  id: string,
  modelId: string,
  patch: ModelMetadataPatch,
): Promise<Provider> {
  return await request<Provider>(
    token,
    `/api/providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`,
    { method: "PUT", body: JSON.stringify(patch) },
  );
}

/** `DELETE /api/providers/{id}/models/{modelId}`: drop a model from a Provider. */
export async function deleteModelMetadata(token: string, id: string, modelId: string): Promise<Provider> {
  return await request<Provider>(
    token,
    `/api/providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`,
    { method: "DELETE" },
  );
}

/** `POST /api/providers/{id}/discover`: ask a custom endpoint for its model list. */
export async function discoverModels(token: string, id: string): Promise<Provider> {
  const body = await request<{ provider: Provider }>(
    token,
    `/api/providers/${encodeURIComponent(id)}/discover`,
    { method: "POST", body: JSON.stringify({}) },
  );
  return body.provider;
}

/** Call `GET /api/health` with the token. */
export async function fetchHealth(token: string, signal?: AbortSignal): Promise<HealthResponse> {
  return await request<HealthResponse>(token, "/api/health", signal === undefined ? {} : { signal });
}

/** `GET /api/usage`: the usage report — totals overall and per day, Provider, Session and Agent (ticket 13). */
export async function fetchUsage(token: string, signal?: AbortSignal): Promise<UsageReport> {
  return await request<UsageReport>(token, "/api/usage", signal === undefined ? {} : { signal });
}

/** `GET /api/sessions`: every Session, newest first. */
export async function fetchSessions(token: string, signal?: AbortSignal): Promise<Session[]> {
  const body = await request<{ sessions: Session[] }>(token, "/api/sessions", signal === undefined ? {} : { signal });
  return body.sessions;
}

/** `GET /api/sessions/{id}`. */
export async function fetchSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}`, signal === undefined ? {} : { signal });
}

/** `GET /api/environments`: every Environment. */
export async function fetchEnvironments(token: string, signal?: AbortSignal): Promise<Environment[]> {
  const body = await request<{ environments: Environment[] }>(
    token,
    "/api/environments",
    signal === undefined ? {} : { signal },
  );
  return body.environments;
}

/** What a Container gets where its Environment sets no limit; null is no limit. */
export async function fetchDefaultLimits(token: string, signal?: AbortSignal): Promise<ContainerLimits> {
  const body = await request<{ defaultLimits: ContainerLimits }>(
    token,
    "/api/environments",
    signal === undefined ? {} : { signal },
  );
  return body.defaultLimits;
}

/** `POST /api/environments`: create an Environment. */
export async function createEnvironment(
  token: string,
  body: CreateEnvironmentRequest,
): Promise<Environment> {
  return await request<Environment>(token, "/api/environments", { method: "POST", body: JSON.stringify(body) });
}

/** `PUT /api/environments/{id}`: edit an Environment. */
export async function updateEnvironment(token: string, id: string, body: UpdateEnvironmentRequest): Promise<Environment> {
  return await request<Environment>(token, `/api/environments/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** `DELETE /api/environments/{id}`: delete an Environment. */
export async function deleteEnvironment(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/environments/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/**
 * `POST /api/environments/{id}/build`: build the Environment's image and stream
 * its build log. `onLog` is called with every chunk as it arrives; the log has
 * ended when the promise settles, and the Environment record holds the result.
 */
export async function buildEnvironment(
  token: string,
  id: string,
  options: { force?: boolean; onLog?: (chunk: string) => void; signal?: AbortSignal } = {},
): Promise<void> {
  const response = await fetch(`/api/environments/${encodeURIComponent(id)}/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(options.force === true ? { force: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!response.ok) throw await errorOf(response);
  const reader = response.body?.getReader();
  if (reader === undefined) {
    options.onLog?.(await response.text());
    return;
  }
  const decoder = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value !== undefined && value.length > 0) options.onLog?.(decoder.decode(value, { stream: true }));
  }
  const rest = decoder.decode();
  if (rest !== "") options.onLog?.(rest);
}

/** `POST /api/sessions`: launch a Session with a prompt, a model and a Sandbox source. */
export async function launchSession(
  token: string,
  request_: LaunchSessionRequest,
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, "/api/sessions", {
    method: "POST",
    body: JSON.stringify(request_),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `GET /api/agent-definitions`: every Agent definition, bundled ones first, and any unreadable file (ticket 18). */
export async function fetchAgentDefinitions(token: string, signal?: AbortSignal): Promise<AgentDefinitionListResponse> {
  return await request<AgentDefinitionListResponse>(token, "/api/agent-definitions", signal === undefined ? {} : { signal });
}

/** `POST /api/agent-definitions`: create a custom Agent definition. */
export async function createAgentDefinition(token: string, input: CreateAgentDefinitionRequest): Promise<AgentDefinition> {
  return await request<AgentDefinition>(token, "/api/agent-definitions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** `PUT /api/agent-definitions/{id}`: replace an Agent definition's fields (a bundled one included). */
export async function updateAgentDefinition(
  token: string,
  id: string,
  input: UpdateAgentDefinitionRequest,
): Promise<AgentDefinition> {
  return await request<AgentDefinition>(token, `/api/agent-definitions/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** `DELETE /api/agent-definitions/{id}`: delete a custom definition (a bundled one cannot be deleted). */
export async function deleteAgentDefinition(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/agent-definitions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** `POST /api/agent-definitions/{id}/reset`: restore a bundled definition to the shipped text. */
export async function resetAgentDefinition(token: string, id: string): Promise<AgentDefinition> {
  return await request<AgentDefinition>(token, `/api/agent-definitions/${encodeURIComponent(id)}/reset`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `GET /api/workflows`: the Workflows this build runs and the Slots a launch must bind (ticket 18). */
export async function fetchWorkflows(token: string, signal?: AbortSignal): Promise<WorkflowInfo[]> {
  const body = await request<{ workflows: WorkflowInfo[] }>(token, "/api/workflows", signal === undefined ? {} : { signal });
  return body.workflows;
}

/** `GET /api/compaction-strategies`: the Compaction strategies a Slot may be bound to (ticket 26). */
export async function fetchCompactionStrategies(
  token: string,
  signal?: AbortSignal,
): Promise<CompactionStrategyListResponse> {
  return await request<CompactionStrategyListResponse>(
    token,
    "/api/compaction-strategies",
    signal === undefined ? {} : { signal },
  );
}

/** `GET /api/secrets`: every stored Secret's metadata. The API never returns a value. */
export async function fetchSecrets(token: string, signal?: AbortSignal): Promise<Secret[]> {
  const body = await request<{ secrets: Secret[] }>(token, "/api/secrets", signal === undefined ? {} : { signal });
  return body.secrets;
}

/** `POST /api/secrets`: store a new named Secret. The value is write-only. */
export async function createSecret(token: string, name: string, value: string): Promise<Secret> {
  return await request<Secret>(token, "/api/secrets", {
    method: "POST",
    body: JSON.stringify({ name, value }),
  });
}

/** `PUT /api/secrets/{name}`: replace a stored Secret's value. The value is write-only. */
export async function setSecretValue(token: string, name: string, value: string): Promise<Secret> {
  return await request<Secret>(token, `/api/secrets/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });
}

/** `DELETE /api/secrets/{name}`: delete a named Secret. */
export async function deleteSecret(token: string, name: string): Promise<void> {
  await request<null>(token, `/api/secrets/${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** `GET /api/settings`: the Operator's settings (the Import roots). */
export async function fetchSettings(token: string, signal?: AbortSignal): Promise<Settings> {
  return await request<Settings>(token, "/api/settings", signal === undefined ? {} : { signal });
}

/** `PUT /api/settings`: change the Import roots, the idle grace period, the disk guard threshold or the SMTP settings. */
export async function saveSettings(
  token: string,
  settings: UpdateSettingsRequest,
): Promise<Settings> {
  return await request<Settings>(token, "/api/settings", { method: "PUT", body: JSON.stringify(settings) });
}

/** `POST /api/settings/test-email`: try the stored mail settings on the Operator's own address. */
export async function sendTestEmail(token: string): Promise<TestEmailResponse> {
  return await request<TestEmailResponse>(token, "/api/settings/test-email", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `GET /api/notifications`: every notification with how its email went, newest first. */
export async function fetchNotifications(token: string, signal?: AbortSignal): Promise<Notification[]> {
  const body = await request<NotificationListResponse>(token, "/api/notifications", signal === undefined ? {} : { signal });
  return body.notifications;
}

/** `POST /api/sessions/{id}/agents/{slot}/messages`: send a human message to one Agent (ticket 12). */
export async function sendHumanMessage(
  token: string,
  sessionId: string,
  slot: string,
  text: string,
  signal?: AbortSignal,
): Promise<HumanMessage> {
  return await request<HumanMessage>(
    token,
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(slot)}/messages`,
    { method: "POST", body: JSON.stringify({ text }), ...(signal === undefined ? {} : { signal }) },
  );
}

/** `GET /api/sessions/{id}/agents/{slot}/jobs`: the Agent's background Jobs, oldest first (ticket 24). */
export async function fetchJobs(
  token: string,
  sessionId: string,
  slot: string,
  signal?: AbortSignal,
): Promise<Job[]> {
  const body = await request<{ jobs: Job[] }>(
    token,
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(slot)}/jobs`,
    signal === undefined ? {} : { signal },
  );
  return body.jobs;
}

/** `GET /api/sessions/{id}/agents/{slot}/compactions`: the Agent's compaction log, oldest first (ticket 26). */
export async function fetchCompactions(
  token: string,
  sessionId: string,
  slot: string,
  signal?: AbortSignal,
): Promise<Compaction[]> {
  const body = await request<{ compactions: Compaction[] }>(
    token,
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(slot)}/compactions`,
    signal === undefined ? {} : { signal },
  );
  return body.compactions;
}

/** `POST /api/uploads`: send an archive's bytes and get the id to launch with. */
export async function uploadArchive(token: string, file: File): Promise<UploadResponse> {
  const response = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: await file.arrayBuffer(),
  });
  if (!response.ok) throw await errorOf(response);
  return (await response.json().catch(() => null)) as UploadResponse;
}

/** `GET /api/sessions/{id}/export`: the Session's Sandbox as a tar archive. */
export async function fetchSessionExport(
  token: string,
  id: string,
): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/export`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw await errorOf(response);
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  return { blob: await response.blob(), filename: match?.[1] ?? `pat-a-mat-${id}.tar` };
}

/** `POST /api/sessions/{id}/pause`: stop new model requests for the Session. */
export async function pauseSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "pause", signal);
}

/** `POST /api/sessions/{id}/resume`: let a paused Session carry on. */
export async function resumeSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "resume", signal);
}

/**
 * `PUT /api/sessions/{id}/budget`: set (or clear, with null) a Session's token
 * budget (ticket 22). Raising it above what the Session has used clears a
 * `token_budget` block and lets the Session carry on.
 */
export async function setTokenBudget(
  token: string,
  id: string,
  tokenBudget: number | null,
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/budget`, {
    method: "PUT",
    body: JSON.stringify({ tokenBudget }),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `POST /api/sessions/{id}/abort`: end the Session in the terminal `aborted` status. */
export async function abortSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "abort", signal);
}

async function sessionControl(
  token: string,
  id: string,
  action: "pause" | "resume" | "abort",
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    body: JSON.stringify({}),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `POST /api/sessions/{id}/final-approval`: the Operator signs off. */
export async function giveFinalApproval(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/final-approval`, {
    method: "POST",
    body: JSON.stringify({}),
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * `GET /api/sessions/{id}/agents/{slot}/transcript`: one page of an Agent's
 * transcript by cursor. `after` pages towards newer entries, `before` pages
 * towards older ones; without either the oldest page comes back.
 */
export async function fetchTranscript(
  token: string,
  id: string,
  slot: string,
  query: { after?: number; before?: number; limit?: number } = {},
  signal?: AbortSignal,
): Promise<TranscriptPage> {
  const params = new URLSearchParams();
  if (query.after !== undefined) params.set("after", String(query.after));
  if (query.before !== undefined) params.set("before", String(query.before));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const suffix = params.toString();
  return await request<TranscriptPage>(
    token,
    `/api/sessions/${encodeURIComponent(id)}/agents/${encodeURIComponent(slot)}/transcript${suffix === "" ? "" : `?${suffix}`}`,
    signal === undefined ? {} : { signal },
  );
}

// ---------------------------------------------------------------------------
// Disk and retention (ticket 14)
// ---------------------------------------------------------------------------

/** `GET /api/storage`: free space, the guard, the data directory and every Session's disk use. */
export async function fetchStorage(token: string, signal?: AbortSignal): Promise<StorageReport> {
  return await request<StorageReport>(token, "/api/storage", signal === undefined ? {} : { signal });
}

/** `GET /api/tombstones`: every Tombstone a delete left, most recent first. */
export async function fetchTombstones(token: string, signal?: AbortSignal): Promise<Tombstone[]> {
  const body = await request<{ tombstones: Tombstone[] }>(
    token,
    "/api/tombstones",
    signal === undefined ? {} : { signal },
  );
  return body.tombstones;
}

/** `GET /api/github/status`: how reading GitHub goes, per Git identity. */
export async function fetchGitHubStatus(token: string, signal?: AbortSignal): Promise<GitHubStatusResponse> {
  return await request<GitHubStatusResponse>(token, "/api/github/status", signal === undefined ? {} : { signal });
}

/** `GET /api/mentions`: the newest mentions of the bot and what came of each. */
export async function fetchMentions(token: string, signal?: AbortSignal): Promise<Mention[]> {
  const body = await request<MentionListResponse>(token, "/api/mentions?limit=100", signal === undefined ? {} : { signal });
  return body.mentions;
}

/** `GET /api/bindings`: the pull requests and issues Agents are responsible for. */
export async function fetchBindings(token: string, signal?: AbortSignal): Promise<Binding[]> {
  const body = await request<BindingListResponse>(token, "/api/bindings", signal === undefined ? {} : { signal });
  return body.bindings;
}

/** `POST /api/git-identities/{id}/check`: ask GitHub whether the identity's token works. */
export async function checkGitIdentity(token: string, id: string): Promise<GitIdentityCheck> {
  return await request<GitIdentityCheck>(token, `/api/git-identities/${encodeURIComponent(id)}/check`, {
    method: "POST",
    body: "{}",
  });
}

/** `GET /api/notices`: the owner notices, newest first. */
export async function fetchNotices(token: string, signal?: AbortSignal): Promise<OwnerNotice[]> {
  const body = await request<{ notices: OwnerNotice[] }>(token, "/api/notices", signal === undefined ? {} : { signal });
  return body.notices;
}

/** `POST /api/notices/{id}/read`: the Operator dismissed a notice. */
export async function markNoticeRead(token: string, id: string): Promise<OwnerNotice> {
  return await request<OwnerNotice>(token, `/api/notices/${encodeURIComponent(id)}/read`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `GET /api/inbox`: the Operator's needs-you inbox (ticket 15). */
export async function fetchInbox(token: string, signal?: AbortSignal): Promise<InboxResponse> {
  return await request<InboxResponse>(token, "/api/inbox", signal === undefined ? {} : { signal });
}

/** `POST /api/inbox/{id}/dismiss`: dismiss an owner notice or a failed Session; any other item answers `409`. */
export async function dismissInboxItem(
  token: string,
  id: string,
): Promise<InboxDismissResponse> {
  return await request<InboxDismissResponse>(
    token,
    `/api/inbox/${encodeURIComponent(id)}/dismiss`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

/** `GET /api/sessions/{id}/hazards`: the git hazard scan of a Session's Sandbox (a warning, not a block). */
export async function fetchSessionHazards(token: string, id: string, signal?: AbortSignal): Promise<GitHazardReport> {
  return await request<GitHazardReport>(
    token,
    `/api/sessions/${encodeURIComponent(id)}/hazards`,
    signal === undefined ? {} : { signal },
  );
}

/** `POST /api/sessions/{id}/archive`: remove the Layers, caches and scratch, keep transcripts, Plans and stats. */
export async function archiveSession(token: string, id: string): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/archive`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `POST /api/sessions/{id}/delete`: also remove transcripts and Plans, keeping a Tombstone. */
export async function deleteSession(token: string, id: string): Promise<Tombstone> {
  return await request<Tombstone>(token, `/api/sessions/${encodeURIComponent(id)}/delete`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `POST /api/sessions/{id}/purge`: remove everything, usage records included. Cannot be undone. */
export async function purgeSession(token: string, id: string): Promise<PurgeResponse> {
  return await request<PurgeResponse>(token, `/api/sessions/${encodeURIComponent(id)}/purge`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

// ---------------------------------------------------------------------------
// First-run setup (ticket 17)
// ---------------------------------------------------------------------------

/** `GET /api/setup`: what a fresh data directory still needs. */
export async function fetchSetup(token: string, signal?: AbortSignal): Promise<SetupStatus> {
  return await request<SetupStatus>(token, "/api/setup", signal === undefined ? {} : { signal });
}

/** `POST /api/setup/complete`: mark the first-run setup as finished (or skipped). */
export async function completeSetup(token: string, options: { skipped?: boolean } = {}): Promise<SetupStatus> {
  return await request<SetupStatus>(token, "/api/setup/complete", {
    method: "POST",
    body: JSON.stringify(options.skipped === true ? { skipped: true } : {}),
  });
}

/** `POST /api/setup/check`: run the Podman check again. */
export async function checkPodman(token: string): Promise<PodmanCheckReport> {
  return await request<PodmanCheckReport>(token, "/api/setup/check", { method: "POST", body: JSON.stringify({}) });
}

// ---------------------------------------------------------------------------
// Git identities and Projects (ticket 30)
// ---------------------------------------------------------------------------

/** `GET /api/git-identities`: every Git identity. Never a token. */
export async function fetchGitIdentities(token: string, signal?: AbortSignal): Promise<GitIdentity[]> {
  const body = await request<{ identities: GitIdentity[] }>(
    token,
    "/api/git-identities",
    signal === undefined ? {} : { signal },
  );
  return body.identities;
}

/** `POST /api/git-identities`: register a Git identity (the token is write-only). */
export async function createGitIdentity(token: string, input: CreateGitIdentityRequest): Promise<GitIdentity> {
  return await request<GitIdentity>(token, "/api/git-identities", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** `PUT /api/git-identities/{id}`: change an identity; a `token` rotates it. */
export async function updateGitIdentity(token: string, id: string, change: UpdateGitIdentityRequest): Promise<GitIdentity> {
  return await request<GitIdentity>(token, `/api/git-identities/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(change),
  });
}

/** `DELETE /api/git-identities/{id}`: delete an identity and its token Secret. */
export async function deleteGitIdentity(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/git-identities/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** `GET /api/projects`: every Project. */
export async function fetchProjects(token: string, signal?: AbortSignal): Promise<Project[]> {
  const body = await request<{ projects: Project[] }>(token, "/api/projects", signal === undefined ? {} : { signal });
  return body.projects;
}

/** `POST /api/projects`: register a Project. */
export async function createProject(token: string, input: CreateProjectRequest): Promise<Project> {
  return await request<Project>(token, "/api/projects", { method: "POST", body: JSON.stringify(input) });
}

/** `PUT /api/projects/{id}`: change a Project. */
export async function updateProject(token: string, id: string, change: UpdateProjectRequest): Promise<Project> {
  return await request<Project>(token, `/api/projects/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(change),
  });
}

/** `GET /api/projects/{id}/readiness`: would a launch in the Project work now? */
export async function fetchProjectReadiness(token: string, id: string, signal?: AbortSignal): Promise<ProjectReadiness> {
  return await request<ProjectReadiness>(
    token,
    `/api/projects/${encodeURIComponent(id)}/readiness`,
    signal === undefined ? {} : { signal },
  );
}

/** `DELETE /api/projects/{id}`: delete a Project. */
export async function deleteProject(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
}
