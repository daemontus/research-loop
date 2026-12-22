import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type JSX } from "react";

import {
  fetchAgentDefinitions,
  fetchCompactionStrategies,
  fetchEnvironments,
  fetchGitIdentities,
  fetchProjects,
  fetchProviders,
  fetchSecrets,
  fetchSettings,
  fetchSessions,
  fetchSkills,
  fetchStorage,
  fetchTombstones,
  fetchWorkflows,
  launchSession,
  uploadArchive,
  type AgentDefinition,
  type CompactionStrategyInfo,
  type Environment,
  type GitIdentity,
  type Project,
  type Provider,
  type SandboxSourceSpec,
  type Secret,
  type Session,
  type SessionLimitsRequest,
  type SessionStorage,
  type Skill,
  type SlotBindingRequest,
  type StorageReport,
  type Tombstone,
  type WorkflowInfo,
} from "../api.ts";
import { costLabel, sumUsage, tokensLabel } from "../cost.ts";
import { useEventView, type EventClient } from "../events.ts";
import { activeAgentsLabel, formatBytes, progressLabel, statusLabel, timeLabel } from "../format.ts";

/** One Slot's binding draft in the launch form (ticket 18; compaction by ticket 26, options by ticket 27). */
interface SlotBindingDraft {
  definition: string;
  model: string;
  environment: string;
  skills: string[];
  /** The Compaction strategy this Slot uses; empty means the daemon's default. */
  compactionStrategy: string;
  /** The Slot's compaction model (`<provider>/<model>`), when it names one. */
  compactionModel: string;
  /** The chosen strategy's option values, as typed, by option name; empty means the strategy's default. */
  compactionOptions: Record<string, string>;
}

/** The four Sandbox sources the launch form offers (ticket 07). */
export type SourceKind = "empty" | "clone" | "host-path" | "archive";

const SOURCE_LABELS: Record<SourceKind, string> = {
  empty: "Empty Sandbox",
  clone: "Git clone (URL and branch)",
  "host-path": "Host path inside an Import root",
  archive: "Uploaded archive (tar)",
};

interface Props {
  token: string;
  /** The page's one WebSocket client; the overview subscribes to the `overview` view. */
  events: EventClient | null;
  /**
   * Open one Session: a one-shot Session goes straight to its Agent's
   * transcript (the Session page is skipped), another Workflow to its page.
   */
  onOpen: (session: Session) => void;
}

/** Put a Session that changed into the list, newest first. */
function upsertSession(current: Session[] | null, next: Session): Session[] {
  if (current === null) return [next];
  const index = current.findIndex((session) => session.id === next.id);
  if (index >= 0) {
    const copy = [...current];
    copy[index] = next;
    return copy;
  }
  return [next, ...current];
}

/**
 * The factory overview (ticket 11): launch a Session, and every Session with
 * its status, rough progress, active Agents, its token usage and estimated
 * cost (ticket 13) and what it uses on disk (ticket 14, with the free space of
 * the data filesystem beside it and the disk guard's banner when it is active).
 * The Tombstones a delete left are listed below the Sessions.
 *
 * It updates live from the `overview` view of the page's one WebSocket — there
 * is no polling — and a Session's cost moves as its requests complete, because
 * the Session event carries its usage totals. Disk use is measured by the
 * daemon, not carried by events: the overview refetches `GET /api/storage`
 * (coalesced, at most every 200 ms) when a Session event arrives, when a
 * Session is removed (a delete or a purge) and after a resync.
 */
/** What each of the advanced options' limits is called, for a launch error (ticket 22). */
const LIMIT_LABELS: Record<keyof SessionLimitsRequest, string> = {
  maxDepth: "The max Subagent depth",
  maxConcurrentActiveAgents: "The max concurrent active Agents",
  maxTotalSpawned: "The max Subagents spawned in total",
  maxReviewRejections: "The max review rejections per run",
};

export function SessionsView({ token, events, onOpen }: Props): JSX.Element {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [promptFile, setPromptFile] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState("");
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [environmentId, setEnvironmentId] = useState("default");
  /** The Project this launch is in (ticket 30): its defaults pre-fill the form. */
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  /** The Git identity the Session acts as (ticket 30); empty means none. */
  const [identities, setIdentities] = useState<GitIdentity[]>([]);
  const [identityId, setIdentityId] = useState("");
  /**
   * The Project's per-Slot bindings, kept apart from the form's draft so that
   * the Slot-binding defaults can apply them however late the definitions
   * arrive (ticket 30).
   */
  const projectBindings = useRef<Record<string, SlotBindingRequest>>({});
  const [sourceKind, setSourceKind] = useState<SourceKind>("empty");
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneBranch, setCloneBranch] = useState("");
  const [hostPath, setHostPath] = useState("");
  const [archiveFile, setArchiveFile] = useState<File | null>(null);
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [granted, setGranted] = useState<string[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [chosenSkills, setChosenSkills] = useState<string[]>([]);
  /** Who this Session's notifications are emailed to (ticket 15): one address per line. */
  const [recipients, setRecipients] = useState("");
  /** The Operator's own address, the placeholder: the default when the field is empty. */
  const [operatorEmail, setOperatorEmail] = useState("");
  /** The Workflows this build runs and the Agent definitions a Slot may be bound to (ticket 18). */
  const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
  const [definitions, setDefinitions] = useState<AgentDefinition[]>([]);
  const [workflowName, setWorkflowName] = useState("");
  // The advanced options (ticket 22): the Session's tree limits and its token
  // budget. An empty field sends nothing, so the daemon applies its own
  // default; "unlimited" sends `null` for that limit.
  const [maxDepth, setMaxDepth] = useState("");
  const [maxDepthUnlimited, setMaxDepthUnlimited] = useState(false);
  const [maxActive, setMaxActive] = useState("");
  const [maxActiveUnlimited, setMaxActiveUnlimited] = useState(false);
  const [maxTotal, setMaxTotal] = useState("");
  const [maxTotalUnlimited, setMaxTotalUnlimited] = useState(false);
  const [maxReview, setMaxReview] = useState("");
  const [maxReviewUnlimited, setMaxReviewUnlimited] = useState(false);
  const [tokenBudget, setTokenBudget] = useState("");
  /**
   * Per-Slot binding drafts, keyed by Slot id: definition, model, Environment
   * and skills overrides, plus the Slot's compaction strategy and compaction
   * model (ticket 26).
   */
  const [slotBindings, setSlotBindings] = useState<Record<string, SlotBindingDraft>>({});
  /** The Compaction strategies this build registers, for the per-Slot strategy select (ticket 26). */
  const [compactionStrategies, setCompactionStrategies] = useState<CompactionStrategyInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  /** `GET /api/storage`: free space, the disk guard and every Session's disk use (ticket 14). */
  const [storage, setStorage] = useState<StorageReport | null>(null);
  /** The Tombstones a delete left (ticket 14). */
  const [tombstones, setTombstones] = useState<Tombstone[] | null>(null);
  const storageTimer = useRef<number | null>(null);

  const refresh = useCallback(
    (signal?: AbortSignal) => {
      fetchSessions(token, signal)
        .then((list) => {
          setSessions(list);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal?.aborted === true) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [token],
  );

  const refreshStorage = useCallback(
    (signal?: AbortSignal) => {
      fetchStorage(token, signal)
        .then((report) => {
          setStorage(report);
        })
        .catch(() => {
          // Disk numbers that cannot be read leave the last ones in place.
        });
      fetchTombstones(token, signal)
        .then((list) => {
          setTombstones(list);
        })
        .catch(() => {
          // The tombstone list is informational.
        });
    },
    [token],
  );

  /** Refetch the disk numbers and the tombstones, at most once per 200 ms. */
  const scheduleStorageRefresh = useCallback(() => {
    if (storageTimer.current !== null) return;
    storageTimer.current = window.setTimeout(() => {
      storageTimer.current = null;
      refreshStorage();
    }, 200);
  }, [refreshStorage]);

  // The initial list comes from REST; after that only the WebSocket's events
  // update it (a reconnect or a dropped burst refetches it). The disk numbers
  // and the Tombstones are fetched with it and refetched on the same signals.
  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    refreshStorage(controller.signal);
    return () => {
      controller.abort();
      if (storageTimer.current !== null) window.clearTimeout(storageTimer.current);
      storageTimer.current = null;
    };
  }, [refresh, refreshStorage]);

  useEventView(
    events,
    { kind: "overview" },
    (event) => {
      if (event.kind === "session") {
        setSessions((current) => upsertSession(current, event.session));
        setError(null);
        scheduleStorageRefresh();
        return;
      }
      if (event.kind === "session.removed") {
        // A Session was deleted or purged: it leaves the list at once, and the
        // disk numbers and the Tombstones are refetched.
        setSessions((current) => (current === null ? current : current.filter((item) => item.id !== event.sessionId)));
        setTombstones((current) => (current === null ? current : current.filter((item) => item.sessionId !== event.sessionId)));
        scheduleStorageRefresh();
      }
    },
    () => {
      refresh();
      refreshStorage();
    },
  );

  // The Provider choice and the model suggestions come from the API, once.
  useEffect(() => {
    const controller = new AbortController();
    fetchProviders(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setProviders(list);
        setProviderId((current) => current || (list[0]?.id ?? ""));
      })
      .catch(() => {
        // A Session can still be launched by typing a model string.
      });
    return () => controller.abort();
  }, [token]);

  // The Secrets the Operator may grant to this Session (ticket 09). A grant is
  // by name; the value never leaves the daemon.
  useEffect(() => {
    const controller = new AbortController();
    fetchSecrets(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setSecrets(list);
        setGranted((current) => current.filter((name) => list.some((entry) => entry.name === name)));
      })
      .catch(() => {
        // A Session can still be launched without granting anything.
      });
    return () => controller.abort();
  }, [token]);

  /** Tick or untick one Secret for the next launch. */
  const toggleGrant = useCallback((name: string, on: boolean) => {
    setGranted((current) =>
      on ? (current.includes(name) ? current : [...current, name]) : current.filter((entry) => entry !== name),
    );
  }, []);

  // The Skill library, for the launch form's multi-select (ticket 10).
  useEffect(() => {
    const controller = new AbortController();
    fetchSkills(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setSkills(list);
        setChosenSkills((current) => current.filter((name) => list.some((entry) => entry.name === name)));
      })
      .catch(() => {
        // A Session can still be launched without skills.
      });
    return () => controller.abort();
  }, [token]);

  // The Workflows and the Agent definitions (ticket 18): the launch form
  // chooses a Workflow and binds each of its Slots to a definition of the
  // Role the Slot requires.
  useEffect(() => {
    const controller = new AbortController();
    fetchWorkflows(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setWorkflows(list);
        setWorkflowName((current) =>
          list.some((entry) => entry.name === current) ? current : (list[0]?.name ?? ""),
        );
      })
      .catch(() => {
        // Without the list the launch simply sends no Workflow and no bindings.
      });
    return () => controller.abort();
  }, [token]);

  // The Compaction strategies a Slot may be bound to (ticket 26): `truncation`
  // today, and whatever tickets 27–29 register. Without the list the form
  // offers the default alone.
  useEffect(() => {
    const controller = new AbortController();
    fetchCompactionStrategies(token, controller.signal)
      .then((body) => {
        if (controller.signal.aborted) return;
        setCompactionStrategies(body.strategies);
      })
      .catch(() => {
        // The launch sends no compaction binding without a choice, so the
        // daemon's default applies.
      });
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    const controller = new AbortController();
    fetchAgentDefinitions(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setDefinitions(list.definitions);
      })
      .catch(() => {
        // Without the definitions the bundled defaults are still chosen by the daemon.
      });
    return () => controller.abort();
  }, [token]);

  const selectedWorkflow = workflows.find((entry) => entry.name === workflowName) ?? workflows[0] ?? null;

  // Fill each Slot's binding with a sensible default: the Workflow's default
  // binding, else the first definition of the Role the Slot requires.
  useEffect(() => {
    if (selectedWorkflow === null) return;
    setSlotBindings((current) => {
      const next: Record<string, SlotBindingDraft> = {};
      for (const slot of selectedWorkflow.slots) {
        const prev = current[slot.id];
        const preferred = selectedWorkflow.defaultBindings[slot.id] ?? "";
        const valid =
          prev !== undefined &&
          prev.definition !== "" &&
          definitions.some((entry) => entry.id === prev.definition && entry.role === slot.role);
        // A Project's binding for this Slot (ticket 30) applies when the form
        // has no valid choice of its own yet: the definitions load after the
        // Project is chosen, so the Project's choice is kept here.
        const wanted = projectBindings.current[slot.id];
        const validWanted =
          wanted !== undefined &&
          definitions.some((entry) => entry.id === wanted.definition && entry.role === slot.role);
        const chosen = valid
          ? (prev as { definition: string }).definition
          : validWanted
            ? (wanted as SlotBindingRequest).definition
            : (definitions.find((entry) => entry.id === preferred && entry.role === slot.role)?.id ??
              definitions.find((entry) => entry.role === slot.role)?.id ??
              "");
        next[slot.id] = {
          definition: chosen,
          model: prev?.model ?? (validWanted ? (wanted?.model ?? "") : ""),
          environment: prev?.environment ?? (validWanted ? (wanted?.environment ?? "") : ""),
          skills: prev?.skills ?? [],
          compactionStrategy: prev?.compactionStrategy ?? "",
          compactionModel: prev?.compactionModel ?? "",
          compactionOptions: prev?.compactionOptions ?? {},
        };
      }
      return next;
    });
  }, [definitions, selectedWorkflow]);

  const slotsReady =
    selectedWorkflow === null ||
    selectedWorkflow.slots.every((slot) => (slotBindings[slot.id]?.definition ?? "") !== "");

  // The Operator's email address (ticket 15), the default recipient: it is the
  // launch form's placeholder, so an empty field says who the email will go to.
  useEffect(() => {
    const controller = new AbortController();
    fetchSettings(token, controller.signal)
      .then((settings) => {
        if (controller.signal.aborted) return;
        setOperatorEmail(settings.smtp.operatorEmail);
      })
      .catch(() => {
        // Without it the placeholder simply says "the Operator's address".
      });
    return () => controller.abort();
  }, [token]);

  // The Environments the Operator may launch in; the built-in `default` is the
  // choice until they pick another.
  useEffect(() => {
    const controller = new AbortController();
    fetchEnvironments(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setEnvironments(list);
        setEnvironmentId((current) => (list.some((entry) => entry.id === current) ? current : (list[0]?.id ?? "default")));
      })
      .catch(() => {
        // Without the list the launch still names the built-in default.
      });
    return () => controller.abort();
  }, [token]);

  // The Projects (ticket 30) and the Git identities: the launch form's
  // Project selector, and the identity selector.
  useEffect(() => {
    const controller = new AbortController();
    fetchProjects(token, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setProjects(list);
      })
      .catch(() => {
        // Without the list the form simply launches outside any Project.
      });
    fetchGitIdentities(token, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setIdentities(list);
      })
      .catch(() => {
        // Without the list a Session can still be launched without an identity.
      });
    return () => controller.abort();
  }, [token]);

  /**
   * Choosing a Project (ticket 30) fills the form with the Project's defaults:
   * the clone source, the Environment, the Workflow and its Slot bindings, the
   * model, the identity, the skills, the Secrets, the recipients, the tree
   * limits and the token budget. Anything the Operator typed stays editable —
   * the pre-fill is a head start, not a lock.
   */
  const chooseProject = useCallback(
    (id: string) => {
      setProjectId(id);
      const project = projects.find((entry) => entry.id === id);
      if (project === undefined) {
        projectBindings.current = {};
        return;
      }
      projectBindings.current = project.bindings;
      setSourceKind("clone");
      setCloneUrl(project.repo.url);
      setCloneBranch(project.repo.branch ?? "");
      setEnvironmentId(project.environment ?? "default");
      if (project.workflow !== null) setWorkflowName(project.workflow);
      if (project.model !== null) setModel(project.model);
      setIdentityId(project.identity ?? "");
      setChosenSkills([...project.skills]);
      setGranted([...project.secrets]);
      setRecipients(project.recipients.join("\n"));
      setMaxDepth(project.limits.maxDepth === null || project.limits.maxDepth === undefined ? "" : String(project.limits.maxDepth));
      setMaxDepthUnlimited(project.limits.maxDepth === null);
      setMaxActive(
        project.limits.maxConcurrentActiveAgents === null || project.limits.maxConcurrentActiveAgents === undefined
          ? ""
          : String(project.limits.maxConcurrentActiveAgents),
      );
      setMaxActiveUnlimited(project.limits.maxConcurrentActiveAgents === null);
      setMaxTotal(
        project.limits.maxTotalSpawned === null || project.limits.maxTotalSpawned === undefined
          ? ""
          : String(project.limits.maxTotalSpawned),
      );
      setMaxTotalUnlimited(project.limits.maxTotalSpawned === null);
      setMaxReview(
        project.limits.maxReviewRejections === null || project.limits.maxReviewRejections === undefined
          ? ""
          : String(project.limits.maxReviewRejections),
      );
      setMaxReviewUnlimited(project.limits.maxReviewRejections === null);
      setTokenBudget(project.tokenBudget === null ? "" : String(project.tokenBudget));
      for (const [slotId, binding] of Object.entries(project.bindings)) {
        setSlotBindings((current) => ({
          ...current,
          [slotId]: {
            definition: binding.definition,
            model: binding.model ?? "",
            environment: binding.environment ?? "",
            skills: binding.skills ?? [],
            compactionStrategy: binding.compaction?.strategy ?? "",
            compactionModel: binding.compaction?.model ?? "",
            compactionOptions: {},
          },
        }));
      }
      setLaunchError(null);
    },
    [projects],
  );

  /** What one Session uses on disk, from the storage report; null until it has loaded. */
  const storageOf = useCallback(
    (sessionId: string): SessionStorage | null => storage?.sessions.find((entry) => entry.sessionId === sessionId) ?? null,
    [storage],
  );

  const selectedProvider = providers.find((provider) => provider.id === providerId) ?? null;
  // The cost of the Sessions listed here: each Session's usage totals come
  // with the Session record, so the overview needs no second request.
  const totalUsage = sessions === null ? null : sumUsage(sessions.map((session) => session.usage));

  /** Choosing a Provider offers its first model, so the form stays one click. */
  const chooseProvider = useCallback(
    (id: string) => {
      setProviderId(id);
      const provider = providers.find((entry) => entry.id === id);
      const first = provider?.models[0]?.id;
      if (first !== undefined) setModel(`${id}/${first}`);
    },
    [providers],
  );

  /** A model string typed in full also moves the Provider choice along. */
  const chooseModel = useCallback(
    (value: string) => {
      setModel(value);
      const slash = value.indexOf("/");
      if (slash > 0) {
        const prefix = value.slice(0, slash);
        if (providers.some((provider) => provider.id === prefix)) setProviderId(prefix);
      }
    },
    [providers],
  );

  /** Reading a prompt file fills the prompt field; the file itself is never sent. */
  const choosePromptFile = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    if (file === null) return;
    setPromptFile(file.name);
    void file
      .text()
      .then((text) => {
        setPrompt(text);
        setLaunchError(null);
      })
      .catch((cause: unknown) => {
        setPromptFile(null);
        setLaunchError(cause instanceof Error ? cause.message : String(cause));
      });
  }, []);

  /** Is the chosen source complete enough to launch? */
  const sourceReady =
    sourceKind === "empty" ||
    (sourceKind === "clone" && cloneUrl.trim() !== "") ||
    (sourceKind === "host-path" && hostPath.trim() !== "") ||
    (sourceKind === "archive" && archiveFile !== null);

  const launch = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmedPrompt = prompt.trim();
      const trimmedModel = model.trim();
      if (trimmedPrompt === "" || trimmedModel === "" || !sourceReady) return;
      setBusy(true);
      setLaunchError(null);
      const chosen: SourceKind = sourceKind;
      void (async () => {
        let source: SandboxSourceSpec;
        if (chosen === "clone") {
          source = {
            kind: "clone",
            url: cloneUrl.trim(),
            ...(cloneBranch.trim() === "" ? {} : { branch: cloneBranch.trim() }),
          };
        } else if (chosen === "host-path") {
          source = { kind: "host-path", path: hostPath.trim() };
        } else if (chosen === "archive") {
          if (archiveFile === null) throw new Error("choose an archive file first");
          const upload = await uploadArchive(token, archiveFile);
          source = { kind: "archive", upload: upload.id };
        } else {
          source = { kind: "empty" };
        }
        const recipientList = recipients
          .split(/[\n,]/)
          .map((line) => line.trim())
          .filter((line) => line !== "");
        // Each Slot of the chosen Workflow is bound to its Agent definition,
        // with optional per-Slot model, Environment and skills overrides
        // (ticket 18). An empty override is left out so the definition and the
        // Session-level fields apply.
        // The advanced options (ticket 22): the tree limits the Operator set
        // (a field left empty is the daemon's default, "unlimited" is `null`)
        // and the token budget. A number that is not a positive whole number
        // is refused here, before anything is sent.
        const limits: SessionLimitsRequest = {};
        const setLimit = (key: keyof SessionLimitsRequest, text: string, unlimited: boolean): string | null => {
          if (unlimited) {
            limits[key] = null;
            return null;
          }
          if (text.trim() === "") return null;
          const value = Number(text);
          if (!Number.isInteger(value) || value < 1) {
            return `${LIMIT_LABELS[key]} must be a whole number of at least 1, or unlimited.`;
          }
          limits[key] = value;
          return null;
        };
        const limitProblem =
          setLimit("maxDepth", maxDepth, maxDepthUnlimited) ??
          setLimit("maxConcurrentActiveAgents", maxActive, maxActiveUnlimited) ??
          setLimit("maxTotalSpawned", maxTotal, maxTotalUnlimited) ??
          setLimit("maxReviewRejections", maxReview, maxReviewUnlimited);
        if (limitProblem !== null) throw new Error(limitProblem);
        let budget: number | null | undefined;
        if (tokenBudget.trim() !== "") {
          const value = Number(tokenBudget);
          if (!Number.isInteger(value) || value < 1) {
            throw new Error("The token budget must be a whole number of at least 1 token, or empty for none.");
          }
          budget = value;
        }
        const bindings: Record<string, SlotBindingRequest> = {};
        for (const slot of selectedWorkflow?.slots ?? []) {
          const draft = slotBindings[slot.id];
          if (draft === undefined || draft.definition === "") continue;
          const compactionStrategy = draft.compactionStrategy.trim();
          const compactionModel = draft.compactionModel.trim();
          const compactionOptions: Record<string, number> = {};
          const chosenStrategy = compactionStrategies.find((entry) => entry.name === compactionStrategy) ?? null;
          for (const option of chosenStrategy?.options ?? []) {
            const raw = (draft.compactionOptions[option.name] ?? "").trim();
            if (raw === "") continue;
            const value = Number(raw);
            if (!Number.isInteger(value)) {
              throw new Error(
                `The ${option.name} compaction option must be a whole number between ${option.min} and ` +
                  `${option.max}, or empty for the default (${option.default}).`,
              );
            }
            compactionOptions[option.name] = value;
          }
          const compaction =
            compactionStrategy === "" && compactionModel === "" && Object.keys(compactionOptions).length === 0
              ? undefined
              : {
                  ...(compactionStrategy === "" ? {} : { strategy: compactionStrategy }),
                  ...(compactionModel === "" ? {} : { model: compactionModel }),
                  ...(Object.keys(compactionOptions).length === 0 ? {} : { options: compactionOptions }),
                };
          bindings[slot.id] = {
            definition: draft.definition,
            ...(draft.model.trim() === "" ? {} : { model: draft.model.trim() }),
            ...(draft.environment === "" ? {} : { environment: draft.environment }),
            ...(draft.skills.length === 0 ? {} : { skills: draft.skills }),
            ...(compaction === undefined ? {} : { compaction }),
          };
        }
        return await launchSession(token, {
          prompt: trimmedPrompt,
          model: trimmedModel,
          ...(projectId === "" ? {} : { project: projectId }),
          identity: identityId === "" ? null : identityId,
          ...(selectedWorkflow === null ? {} : { workflow: selectedWorkflow.name }),
          ...(Object.keys(bindings).length === 0 ? {} : { bindings }),
          source,
          environment: environmentId,
          ...(granted.length === 0 ? {} : { secrets: granted }),
          ...(chosenSkills.length === 0 ? {} : { skills: chosenSkills }),
          ...(recipientList.length === 0 ? {} : { recipients: recipientList }),
          ...(Object.keys(limits).length === 0 ? {} : { limits }),
          ...(budget === undefined ? {} : { tokenBudget: budget }),
        });
      })()
        .then((session) => {
          setPrompt("");
          setPromptFile(null);
          setGranted([]);
          setChosenSkills([]);
          setRecipients("");
          setSlotBindings({});
          setMaxDepth("");
          setMaxDepthUnlimited(false);
          setMaxActive("");
          setMaxActiveUnlimited(false);
          setMaxTotal("");
          setMaxTotalUnlimited(false);
          setMaxReview("");
          setMaxReviewUnlimited(false);
          setTokenBudget("");
          setSessions((current) => [session, ...(current ?? []).filter((item) => item.id !== session.id)]);
          onOpen(session);
        })
        .catch((cause: unknown) => {
          setLaunchError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => setBusy(false));
    },
    [
      archiveFile,
      chosenSkills,
      cloneBranch,
      cloneUrl,
      environmentId,
      granted,
      hostPath,
      maxActive,
      maxActiveUnlimited,
      maxDepth,
      maxDepthUnlimited,
      maxReview,
      maxReviewUnlimited,
      maxTotal,
      maxTotalUnlimited,
      identityId,
      model,
      onOpen,
      projectId,
      prompt,
      recipients,
      selectedWorkflow,
      slotBindings,
      sourceKind,
      sourceReady,
      token,
      tokenBudget,
    ],
  );

  return (
    <div className="stack">
      <section className="panel">
        <h2>Launch a Session</h2>
        <form className="launch-form" onSubmit={launch}>
          <label htmlFor="launch-project">Project</label>
          <select
            id="launch-project"
            data-testid="launch-project"
            name="project"
            value={projectId}
            onChange={(event) => chooseProject(event.target.value)}
          >
            <option value="">(no Project — set everything by hand)</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name} ({project.id})
              </option>
            ))}
          </select>
          {projectId === "" ? null : (
            <p className="muted" data-testid="launch-project-note">
              The Project's defaults are filled in below. What you change here wins; the repository is the clone
              source unless you choose another.
            </p>
          )}
          <label htmlFor="launch-identity">Git identity</label>
          <select
            id="launch-identity"
            data-testid="launch-identity"
            name="identity"
            value={identityId}
            onChange={(event) => setIdentityId(event.target.value)}
          >
            <option value="">(no Git identity)</option>
            {identities.map((identity) => (
              <option key={identity.id} value={identity.id}>
                {identity.id} ({identity.login})
              </option>
            ))}
          </select>
          <label htmlFor="launch-prompt">Prompt</label>
          <textarea
            id="launch-prompt"
            data-testid="launch-prompt"
            name="prompt"
            rows={4}
            placeholder="What should the Session do?"
            value={prompt}
            onChange={(event) => {
              setPrompt(event.target.value);
              setPromptFile(null);
            }}
          />
          <label htmlFor="launch-prompt-file">…or load a prompt file</label>
          <input
            id="launch-prompt-file"
            data-testid="launch-prompt-file"
            name="promptFile"
            type="file"
            accept=".txt,.md,text/plain,text/markdown"
            onChange={choosePromptFile}
          />
          {promptFile !== null ? (
            <p className="muted" data-testid="launch-prompt-file-name">
              Loaded the prompt from {promptFile}
            </p>
          ) : null}
          <label htmlFor="launch-source">Sandbox source</label>
          <select
            id="launch-source"
            data-testid="launch-source"
            name="source"
            value={sourceKind}
            onChange={(event) => setSourceKind(event.target.value as SourceKind)}
          >
            {(Object.keys(SOURCE_LABELS) as SourceKind[]).map((kind) => (
              <option key={kind} value={kind}>
                {SOURCE_LABELS[kind]}
              </option>
            ))}
          </select>
          {sourceKind === "clone" ? (
            <>
              <label htmlFor="launch-clone-url">Repository URL or local path</label>
              <input
                id="launch-clone-url"
                data-testid="launch-clone-url"
                name="cloneUrl"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://github.com/you/project.git"
                value={cloneUrl}
                onChange={(event) => setCloneUrl(event.target.value)}
              />
              <label htmlFor="launch-clone-branch">Branch (optional)</label>
              <input
                id="launch-clone-branch"
                data-testid="launch-clone-branch"
                name="cloneBranch"
                autoComplete="off"
                spellCheck={false}
                placeholder="main"
                value={cloneBranch}
                onChange={(event) => setCloneBranch(event.target.value)}
              />
            </>
          ) : null}
          {sourceKind === "host-path" ? (
            <>
              <label htmlFor="launch-host-path">Host path (inside an Import root)</label>
              <input
                id="launch-host-path"
                data-testid="launch-host-path"
                name="hostPath"
                autoComplete="off"
                spellCheck={false}
                placeholder="/home/me/projects/thing"
                value={hostPath}
                onChange={(event) => setHostPath(event.target.value)}
              />
            </>
          ) : null}
          {sourceKind === "archive" ? (
            <>
              <label htmlFor="launch-archive">Archive file (tar or tar.gz)</label>
              <input
                id="launch-archive"
                data-testid="launch-archive"
                name="archive"
                type="file"
                accept=".tar,.tar.gz,.tgz,application/x-tar,application/gzip"
                onChange={(event) => setArchiveFile(event.target.files?.[0] ?? null)}
              />
            </>
          ) : null}
          <label htmlFor="launch-workflow">Workflow</label>
          <select
            id="launch-workflow"
            data-testid="launch-workflow"
            name="workflow"
            value={selectedWorkflow?.name ?? ""}
            onChange={(event) => setWorkflowName(event.target.value)}
          >
            {workflows.length === 0 ? <option value="">(one-shot)</option> : null}
            {workflows.map((workflow) => (
              <option key={workflow.name} value={workflow.name}>
                {workflow.name} — {workflow.title}
              </option>
            ))}
          </select>
          <label htmlFor="launch-environment">Environment</label>
          <select
            id="launch-environment"
            data-testid="launch-environment"
            name="environment"
            value={environmentId}
            onChange={(event) => setEnvironmentId(event.target.value)}
          >
            {environments.length === 0 ? <option value="default">default</option> : null}
            {environments.map((environment) => (
              <option key={environment.id} value={environment.id}>
                {environment.name} ({environment.id})
                {environment.built ? "" : " — needs build"}
              </option>
            ))}
          </select>
          <label htmlFor="launch-provider">Provider</label>
          <select
            id="launch-provider"
            data-testid="launch-provider"
            name="provider"
            value={providerId}
            onChange={(event) => chooseProvider(event.target.value)}
          >
            {providers.length === 0 ? <option value="">(no Provider configured)</option> : null}
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name} ({provider.id})
                {provider.hasKey ? "" : " — no key"}
              </option>
            ))}
          </select>
          <label htmlFor="launch-model">Model</label>
          <input
            id="launch-model"
            data-testid="launch-model"
            name="model"
            autoComplete="off"
            spellCheck={false}
            list="launch-model-options"
            placeholder="faux/m1"
            value={model}
            onChange={(event) => chooseModel(event.target.value)}
          />
          <datalist id="launch-model-options" data-testid="launch-model-options">
            {(selectedProvider?.models ?? []).map((entry) => (
              <option key={entry.id} value={`${selectedProvider?.id ?? ""}/${entry.id}`} />
            ))}
          </datalist>
          {selectedWorkflow === null ? null : (
            <fieldset className="secret-grants" data-testid="launch-slot-bindings">
              <legend>Slot bindings</legend>
              <p className="muted">
                Each Slot requires a Role; only Agent definitions of that Role are offered. A field left empty
                falls back to the definition&apos;s default and then to the Session&apos;s.
              </p>
              {selectedWorkflow.slots.map((slot) => {
                const draft: SlotBindingDraft = slotBindings[slot.id] ?? {
                  definition: "",
                  model: "",
                  environment: "",
                  skills: [],
                  compactionStrategy: "",
                  compactionModel: "",
                  compactionOptions: {},
                };
                const options = definitions.filter((entry) => entry.role === slot.role);
                return (
                  <div
                    key={slot.id}
                    className="slot-binding"
                    data-testid={`launch-slot-${slot.id}`}
                    data-slot={slot.id}
                    data-role={slot.role}
                  >
                    <label htmlFor={`launch-slot-${slot.id}-definition`}>
                      {slot.name} ({slot.role}) — Agent definition
                    </label>
                    <select
                      id={`launch-slot-${slot.id}-definition`}
                      data-testid={`launch-slot-${slot.id}-definition`}
                      value={draft.definition}
                      onChange={(event) =>
                        setSlotBindings((current) => ({
                          ...current,
                          [slot.id]: { ...draft, definition: event.target.value },
                        }))
                      }
                    >
                      {options.length === 0 ? <option value="">(no {slot.role} definition)</option> : null}
                      {options.map((definition) => (
                        <option key={definition.id} value={definition.id}>
                          {definition.name} ({definition.id})
                        </option>
                      ))}
                    </select>
                    <label htmlFor={`launch-slot-${slot.id}-model`}>Model override ({slot.name})</label>
                    <input
                      id={`launch-slot-${slot.id}-model`}
                      data-testid={`launch-slot-${slot.id}-model`}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="the definition's or the Session's model"
                      value={draft.model}
                      onChange={(event) =>
                        setSlotBindings((current) => ({
                          ...current,
                          [slot.id]: { ...draft, model: event.target.value },
                        }))
                      }
                    />
                    <label htmlFor={`launch-slot-${slot.id}-environment`}>Environment override ({slot.name})</label>
                    <select
                      id={`launch-slot-${slot.id}-environment`}
                      data-testid={`launch-slot-${slot.id}-environment`}
                      value={draft.environment}
                      onChange={(event) =>
                        setSlotBindings((current) => ({
                          ...current,
                          [slot.id]: { ...draft, environment: event.target.value },
                        }))
                      }
                    >
                      <option value="">(the definition&apos;s or the Session&apos;s Environment)</option>
                      {environments.map((environment) => (
                        <option key={environment.id} value={environment.id}>
                          {environment.name} ({environment.id})
                        </option>
                      ))}
                    </select>
                    <label htmlFor={`launch-slot-${slot.id}-skills`}>Skills override ({slot.name})</label>
                    <select
                      id={`launch-slot-${slot.id}-skills`}
                      data-testid={`launch-slot-${slot.id}-skills`}
                      multiple
                      value={draft.skills}
                      size={Math.min(4, Math.max(2, skills.length))}
                      onChange={(event) =>
                        setSlotBindings((current) => ({
                          ...current,
                          [slot.id]: {
                            ...draft,
                            skills: Array.from(event.target.selectedOptions, (option) => option.value),
                          },
                        }))
                      }
                    >
                      {skills.map((skill) => (
                        <option key={skill.name} value={skill.name}>
                          {skill.name}
                        </option>
                      ))}
                    </select>
                    <label htmlFor={`launch-slot-${slot.id}-compaction-strategy`}>
                      Compaction strategy ({slot.name})
                    </label>
                    <select
                      id={`launch-slot-${slot.id}-compaction-strategy`}
                      data-testid={`launch-slot-${slot.id}-compaction-strategy`}
                      value={draft.compactionStrategy}
                      onChange={(event) =>
                        setSlotBindings((current) => ({
                          ...current,
                          [slot.id]: { ...draft, compactionStrategy: event.target.value },
                        }))
                      }
                    >
                      <option value="">(the default: truncation)</option>
                      {compactionStrategies.map((strategy) => (
                        <option key={strategy.name} value={strategy.name}>
                          {strategy.name}
                          {strategy.requiresModel ? " (needs a compaction model)" : ""}
                        </option>
                      ))}
                    </select>
                    <label htmlFor={`launch-slot-${slot.id}-compaction-model`}>Compaction model ({slot.name})</label>
                    <input
                      id={`launch-slot-${slot.id}-compaction-model`}
                      data-testid={`launch-slot-${slot.id}-compaction-model`}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="a model of any Provider, e.g. faux/m1 (truncation needs none)"
                      value={draft.compactionModel}
                      onChange={(event) =>
                        setSlotBindings((current) => ({
                          ...current,
                          [slot.id]: { ...draft, compactionModel: event.target.value },
                        }))
                      }
                    />
                    {(compactionStrategies.find((entry) => entry.name === draft.compactionStrategy)?.options ?? []).map(
                      (option) => (
                        <div key={option.name} className="compaction-option">
                          <label htmlFor={`launch-slot-${slot.id}-compaction-option-${option.name}`}>
                            {option.name} ({slot.name})
                          </label>
                          <input
                            id={`launch-slot-${slot.id}-compaction-option-${option.name}`}
                            data-testid={`launch-slot-${slot.id}-compaction-option-${option.name}`}
                            type="number"
                            min={option.min}
                            max={option.max}
                            step={1}
                            placeholder={`${option.default} (default, ${option.min}–${option.max})`}
                            value={draft.compactionOptions[option.name] ?? ""}
                            onChange={(event) =>
                              setSlotBindings((current) => ({
                                ...current,
                                [slot.id]: {
                                  ...draft,
                                  compactionOptions: {
                                    ...draft.compactionOptions,
                                    [option.name]: event.target.value,
                                  },
                                },
                              }))
                            }
                          />
                          <span className="muted">{option.description}</span>
                        </div>
                      ),
                    )}
                  </div>
                );
              })}
            </fieldset>
          )}
          <fieldset className="secret-grants" data-testid="launch-secrets">
            <legend>Secrets to grant</legend>
            {secrets.length === 0 ? (
              <p className="muted" data-testid="launch-secrets-empty">
                No Secrets stored yet. Add one on the Secrets page to grant it to a Session.
              </p>
            ) : (
              <>
                <p className="warning" data-testid="launch-secrets-warning" role="note">
                  <strong>Agents can read every Secret you grant.</strong> A granted Secret is an environment
                  variable in the Agents&apos; tool execs: an Agent can print it, copy it into the Sandbox or
                  send it anywhere. Its literal value is redacted from tool output, but the Agent can still use
                  it. Grant only what this Session needs, and prefer a key you can rotate and cap.
                </p>
                {secrets.map((secret) => (
                  <label key={secret.name} className="secret-grant">
                    <input
                      type="checkbox"
                      data-testid="launch-secret"
                      data-secret-name={secret.name}
                      name="secrets"
                      value={secret.name}
                      checked={granted.includes(secret.name)}
                      onChange={(event) => toggleGrant(secret.name, event.target.checked)}
                    />
                    <code>{secret.name}</code>
                  </label>
                ))}
              </>
            )}
          </fieldset>
          <label htmlFor="launch-skills">Skills installed into /skills</label>
          {skills.length === 0 ? (
            <p className="muted" data-testid="launch-skills-empty">
              No skills in the library yet. Add one on the Skills page to launch with it.
            </p>
          ) : (
            <select
              id="launch-skills"
              data-testid="launch-skills"
              name="skills"
              multiple
              value={chosenSkills}
              size={Math.min(6, Math.max(2, skills.length))}
              onChange={(event) =>
                setChosenSkills(Array.from(event.target.selectedOptions, (option) => option.value))
              }
            >
              {skills.map((skill) => (
                <option key={skill.name} value={skill.name}>
                  {skill.name} — {skill.description}
                </option>
              ))}
            </select>
          )}
          <label htmlFor="launch-recipients">Email recipients (optional)</label>
          <p className="muted">
            One address per line. Final approval, blocked and finished or failed emails for this Session go to exactly
            these addresses; leave it empty for{" "}
            <span data-testid="launch-recipients-default">
              {operatorEmail === "" ? "the Operator's address (not configured yet)" : operatorEmail}
            </span>
            .
          </p>
          <textarea
            id="launch-recipients"
            data-testid="launch-recipients"
            name="recipients"
            rows={2}
            spellCheck={false}
            placeholder={operatorEmail === "" ? "the Operator's address" : operatorEmail}
            value={recipients}
            onChange={(event) => setRecipients(event.target.value)}
          />
          <details className="advanced-options" data-testid="launch-advanced">
            <summary>Advanced options</summary>
            <p className="muted" data-testid="launch-advanced-hint">
              Tree limits and the token budget (ticket 22). Leave a field empty for the daemon&apos;s default, or tick
              unlimited to remove that limit entirely.
            </p>
            <div className="limit-row">
              <label htmlFor="launch-max-depth">Max Subagent depth</label>
              <input
                id="launch-max-depth"
                data-testid="launch-max-depth"
                name="maxDepth"
                type="number"
                min={1}
                max={32}
                placeholder="6"
                value={maxDepth}
                disabled={maxDepthUnlimited}
                onChange={(event) => setMaxDepth(event.target.value)}
              />
              <label className="limit-unlimited">
                <input
                  type="checkbox"
                  data-testid="launch-max-depth-unlimited"
                  checked={maxDepthUnlimited}
                  onChange={(event) => setMaxDepthUnlimited(event.target.checked)}
                />
                unlimited
              </label>
            </div>
            <div className="limit-row">
              <label htmlFor="launch-max-active">Max concurrent active Agents</label>
              <input
                id="launch-max-active"
                data-testid="launch-max-active"
                name="maxConcurrentActiveAgents"
                type="number"
                min={1}
                max={1000}
                placeholder="16"
                value={maxActive}
                disabled={maxActiveUnlimited}
                onChange={(event) => setMaxActive(event.target.value)}
              />
              <label className="limit-unlimited">
                <input
                  type="checkbox"
                  data-testid="launch-max-active-unlimited"
                  checked={maxActiveUnlimited}
                  onChange={(event) => setMaxActiveUnlimited(event.target.checked)}
                />
                unlimited
              </label>
            </div>
            <div className="limit-row">
              <label htmlFor="launch-max-total">Max Subagents spawned in total</label>
              <input
                id="launch-max-total"
                data-testid="launch-max-total"
                name="maxTotalSpawned"
                type="number"
                min={1}
                max={100000}
                placeholder="unlimited"
                value={maxTotal}
                disabled={maxTotalUnlimited}
                onChange={(event) => setMaxTotal(event.target.value)}
              />
              <label className="limit-unlimited">
                <input
                  type="checkbox"
                  data-testid="launch-max-total-unlimited"
                  checked={maxTotalUnlimited}
                  onChange={(event) => setMaxTotalUnlimited(event.target.checked)}
                />
                unlimited
              </label>
            </div>
            <div className="limit-row">
              <label htmlFor="launch-max-review">Max review rejections per run</label>
              <input
                id="launch-max-review"
                data-testid="launch-max-review"
                name="maxReviewRejections"
                type="number"
                min={1}
                max={1000}
                placeholder="unlimited"
                value={maxReview}
                disabled={maxReviewUnlimited}
                onChange={(event) => setMaxReview(event.target.value)}
              />
              <label className="limit-unlimited">
                <input
                  type="checkbox"
                  data-testid="launch-max-review-unlimited"
                  checked={maxReviewUnlimited}
                  onChange={(event) => setMaxReviewUnlimited(event.target.checked)}
                />
                unlimited
              </label>
            </div>
            <div className="limit-row">
              <label htmlFor="launch-token-budget">Token budget</label>
              <input
                id="launch-token-budget"
                data-testid="launch-token-budget"
                name="tokenBudget"
                type="number"
                min={1}
                placeholder="no budget"
                value={tokenBudget}
                onChange={(event) => setTokenBudget(event.target.value)}
              />
              <span className="muted">tokens: the Session is paused and you are asked when it reaches this total</span>
            </div>
          </details>
          <button
            type="submit"
            disabled={busy || prompt.trim() === "" || model.trim() === "" || !sourceReady || !slotsReady}
          >
            {busy ? "Launching…" : "Launch"}
          </button>
        </form>
        {launchError !== null ? (
          <p className="error" role="alert">
            {launchError}
          </p>
        ) : null}
      </section>

      <section className="panel">
        <h2>Sessions</h2>
        {storage === null ? null : (
          <p className="muted" data-testid="storage-summary">
            <span data-testid="storage-free">{formatBytes(storage.filesystem.freeBytes)} free</span> of{" "}
            <span data-testid="storage-total">{formatBytes(storage.filesystem.totalBytes)}</span>
            {" · "}
            <span data-testid="storage-factory">{formatBytes(storage.factory.totalBytes)}</span> used by the Factory
            {" · "}
            <span data-testid="storage-threshold">
              disk guard threshold {formatBytes(storage.guard.thresholdBytes)}
            </span>
          </p>
        )}
        {storage !== null && storage.guard.active ? (
          <p className="warning" role="alert" data-testid="disk-guard-banner">
            <strong>The disk guard is active.</strong> Free space ({formatBytes(storage.filesystem.freeBytes)}) is
            below the threshold of {formatBytes(storage.guard.thresholdBytes)}: every Session that was not finished
            was paused and new launches are refused. Free some space; the guard clears itself, and Sessions stay
            paused until you resume them.
          </p>
        ) : null}
        {totalUsage === null || totalUsage.requests === 0 ? null : (
          <p className="muted" data-testid="sessions-usage-total">
            <span data-testid="sessions-total-tokens">{tokensLabel(totalUsage)}</span> in{" "}
            {totalUsage.requests} {totalUsage.requests === 1 ? "request" : "requests"}
            {" · "}
            <span data-testid="sessions-total-cost">{costLabel(totalUsage).text}</span> estimated cost
            {totalUsage.unpricedRequests > 0
              ? ` (${totalUsage.unpricedRequests} unpriced ${
                  totalUsage.unpricedRequests === 1 ? "request" : "requests"
                } not included)`
              : ""}
          </p>
        )}
        {error !== null ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        {sessions === null ? (
          <p className="status">Loading…</p>
        ) : sessions.length === 0 ? (
          <p className="status">No Sessions yet. Launch one above.</p>
        ) : (
          <ul className="session-list">
            {sessions.map((session) => (
              <li key={session.id} data-testid="session" data-session-id={session.id} className="session-row">
                <div className="session-row-head">
                  <button
                    type="button"
                    className="link"
                    data-testid="open-session"
                    onClick={() => onOpen(session)}
                  >
                    <span className="session-prompt">{session.prompt}</span>
                  </button>
                  <span className={`badge status-${session.status}`} data-testid="session-status">
                    {statusLabel(session.status)}
                  </span>
                  {session.paused ? (
                    <span className="badge status-paused" data-testid="session-paused">
                      paused
                    </span>
                  ) : null}
                  {session.archived ? (
                    <span
                      className="badge status-archived"
                      data-testid="session-archived"
                      title="Archived: its Layers, caches and scratch are gone; transcripts, Plans and statistics stay"
                    >
                      archived
                    </span>
                  ) : null}
                </div>
                <dl className="session-row-facts">
                  <dt>Progress</dt>
                  <dd data-testid="session-progress">{progressLabel(session)}</dd>
                  <dt>Active Agents</dt>
                  <dd data-testid="session-active-agents">{activeAgentsLabel(session)}</dd>
                  <dt>Cost</dt>
                  <dd>
                    <span
                      data-testid="session-cost"
                      title="Estimated from the token usage and the model's price"
                    >
                      {costLabel(session.usage).text}
                    </span>{" "}
                    <span className="muted" data-testid="session-tokens">
                      {tokensLabel(session.usage)}
                    </span>
                    {costLabel(session.usage).note === null ? null : (
                      <>
                        {" "}
                        <span className="muted" data-testid="session-cost-note">
                          {costLabel(session.usage).note}
                        </span>
                      </>
                    )}
                  </dd>
                  <dt>Disk</dt>
                  <dd>
                    <span
                      data-testid="session-disk"
                      data-bytes={storageOf(session.id) === null ? "" : String(storageOf(session.id)?.totalBytes ?? 0)}
                      title="What this Session's directory uses on the data filesystem"
                    >
                      {storage === null ? "…" : formatBytes(storageOf(session.id)?.totalBytes ?? 0)}
                    </span>{" "}
                    <span className="muted" data-testid="session-layers-count">
                      {(() => {
                        const layers = storageOf(session.id)?.layers.length ?? 0;
                        return layers === 0 ? "no Layers" : `${layers} Layer${layers === 1 ? "" : "s"}`;
                      })()}
                    </span>
                  </dd>
                  <dt>Launched</dt>
                  <dd className="muted">
                    {session.id} · {session.model} · {timeLabel(session.createdAt)}
                  </dd>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>

      {tombstones === null || tombstones.length === 0 ? null : (
        <section className="panel" data-testid="tombstones">
          <h2>Tombstones</h2>
          <p className="muted">
            What a deleted Session left behind: its title, its dates, how it ended and what it used. Its transcripts
            and Plans are gone, and its usage records stay — the Usage page still counts them.
          </p>
          <ul className="tombstone-list">
            {tombstones.map((tombstone) => (
              <li key={tombstone.sessionId} data-testid="tombstone" data-session-id={tombstone.sessionId}>
                <span data-testid="tombstone-title">{tombstone.title}</span>{" "}
                <span className={`badge status-${tombstone.outcome.status}`} data-testid="tombstone-outcome">
                  {statusLabel(tombstone.outcome.status)}
                </span>
                <dl className="session-row-facts">
                  <dt>Deleted</dt>
                  <dd className="muted" data-testid="tombstone-deleted">
                    {tombstone.deletedAt}
                  </dd>
                  <dt>Cost</dt>
                  <dd>
                    <span data-testid="tombstone-cost">{costLabel(tombstone.usage).text}</span>{" "}
                    <span className="muted" data-testid="tombstone-tokens">
                      {tokensLabel(tombstone.usage)}
                    </span>
                  </dd>
                  <dt>Session</dt>
                  <dd className="muted">
                    {tombstone.sessionId} · {tombstone.model}
                    {tombstone.project === null ? "" : ` · ${tombstone.project}`}
                  </dd>
                </dl>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
