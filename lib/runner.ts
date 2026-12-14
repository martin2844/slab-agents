import { docsEditingPlan } from "@/lib/docs-editing-policy";
import { agentRepository } from "@/lib/repositories/agent-repository";
import { emailAccessRepository } from "@/lib/repositories/email-access-repository";
import { integrationRepository } from "@/lib/repositories/integration-repository";
import { agentToolPolicyRepository } from "@/lib/repositories/agent-tool-policy-repository";
import "server-only";

import { randomUUID } from "node:crypto";

import { getSetting } from "@/lib/settings";
import type { Agent, Message, Thread } from "@/lib/types";
import {
  EMAIL_AGENT_PROMPT,
  CALENDAR_AGENT_PROMPT,
  GOOGLE_DATA_AGENT_PROMPT,
  LEMONSQUEEZY_AGENT_PROMPT,
  POSTHOG_AGENT_PROMPT,
} from "@/lib/integrations/catalog";
import { getAgentEmailMcp } from "@/lib/integrations/email-service";
import { clasificarEmailSupportContext } from "@/lib/integrations/clasificar-email-support";
import { clasificarSupportChannels } from "@/lib/integrations/clasificar-support";
import { runRepository } from "@/lib/repositories/run-repository";
import { getAgentCalendarIntegrationsMcp } from "@/lib/integrations/calendar-service";
import { getAgentGoogleDataIntegrationsMcp } from "@/lib/integrations/google-data-service";
import {
  getAgentCustomIntegrationsMcp,
  getAgentLemonSqueezyMcp,
  getAgentPostHogMcp,
} from "@/lib/integrations/service";
import { inspectMcpDefinitions } from "@/lib/mcp/client";
import {
  RunnerBudgetCompatibilityError,
  RunnerRequestError,
} from "@/lib/runner-errors";
import { OperationalError } from "@/lib/operational-error";
import { readSecret } from "@/lib/server-config";
import type { RunExecution } from "@/lib/run-execution";
import type { RuntimeBudget } from "@/lib/budget-control";
import {
  getRuntimeAuthentication,
  getRuntimeConfig,
  isRuntimeId,
  runtimeBudgetCapabilities,
} from "@/lib/runtime-config";
import {
  attachRunnerTransport,
  createRunnerTransport,
} from "@/lib/runner-transport";
import {
  measureJson,
  measureText,
  type ContextComponent,
  type ControlPlaneContextProfile,
} from "@/lib/run-context-profile";
import { createWorkCoordinationContext } from "@/lib/agent-directory";
import type { MemoryRecall } from "@/lib/memory/service";
import {
  filterExposedToolsByPolicy,
  snapshotAgentToolPolicies,
  type McpToolPolicy,
  type PolicyAwareMcpServer,
} from "@/lib/agent-tool-policy";
import {
  buildAgentToolCatalog,
  coreToolDefinitions,
  integrationServerName,
} from "@/lib/agent-tool-catalog";
import type {
  CodexAuthStatus,
  CodexDeviceLogin,
  CodexLoginStatus,
} from "@/lib/codex-auth-contract";
import { codexLoginIdPattern } from "@/lib/codex-auth-contract";
import { issueDocsRunAccess } from "@/lib/docs-access";
import { registerDocsRunAccess } from "@/lib/docs-run-changes";
import { codeRunnerHeaders, codeRunnerUrl } from "@/lib/coding/code-runner";
import { allows, autonomyLimits } from "@/lib/autonomy/service";
import {
  AUTONOMY_AGENT_INSTRUCTIONS,
  CONTROL_SERVER_NAME,
  issueControlServer,
} from "@/lib/autonomy/control-mcp";
import { codingRepository } from "@/lib/repositories/coding-repository";
import {
  emailReplyConstraintHeaders,
  type EmailReplyToolConstraint,
} from "@/lib/email-workflow-tool-constraints";

export type { RunnerEvent } from "@/lib/runner-transport";

type RunnerRuntimeDependencies = {
  fetcher?: typeof fetch;
  retryDelay?: (attempt: number) => Promise<void>;
};

const runnerUrl = () => getSetting("runner_url").replace(/\/$/, "");

/** "agent" is the default Slab Runner; "code" is slab-runner-code (coding stage runs). */
export type RunnerTarget = "agent" | "code";

/**
 * Runtimes whose runner adapter keeps no conversation between turns: every
 * chat turn must carry the recent product conversation.
 */
const statelessRuntimes = new Set(["direct_api", "openrouter", "deepseek"]);

function targetUrl(target: RunnerTarget) {
  return target === "code" ? codeRunnerUrl() : runnerUrl();
}

function targetHeaders(
  target: RunnerTarget,
  headers: Record<string, string> = {},
) {
  return target === "code" ? codeRunnerHeaders(headers) : runnerHeaders(headers);
}

/** Coding stage runs execute on the code runner; every other run on the default Runner. */
export function runnerTargetForRun(runId: string): RunnerTarget {
  try {
    return codingRepository.stageForRun(runId) ? "code" : "agent";
  } catch {
    return "agent";
  }
}

async function assertRunnerBudgetSupport(
  runtimeId: string,
  budget: RuntimeBudget | null | undefined,
  fetcher: typeof fetch,
  target: RunnerTarget = "agent",
) {
  if (!budget || (budget.maxTokens === null && budget.maxCostUsd === null)) {
    return;
  }
  if (!isRuntimeId(runtimeId)) {
    throw new RunnerBudgetCompatibilityError(
      `Runtime ${runtimeId} cannot prove budget enforcement.`,
    );
  }
  const local = runtimeBudgetCapabilities[runtimeId];
  const requiresIncrementalToken =
    budget.maxTokens !== null && local.incrementalTokenUsage;
  const requiresNativeToken =
    budget.maxTokens !== null && !local.incrementalTokenUsage;
  const requiresIncrementalCost =
    budget.maxCostUsd !== null &&
    ((Boolean(budget.pricing) && local.incrementalTokenUsage) ||
      local.incrementalCostUsage);
  const requiresNativeCost =
    budget.maxCostUsd !== null &&
    !(
      (budget.pricing && local.incrementalTokenUsage) ||
      local.incrementalCostUsage
    );

  let runtimes: RunnerRuntimeSummary[];
  try {
    runtimes = await listRunnerRuntimes(fetcher, target);
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : "Runtime catalog unavailable.";
    throw new RunnerBudgetCompatibilityError(
      `Runner budget capabilities could not be verified: ${detail}`,
    );
  }
  const runtime = runtimes.find(({ id }) => id === runtimeId);
  const supportsIncremental =
    runtime?.capabilities.budgetIncrementalUsage === true;
  const supportsToken = runtime?.capabilities.budgetNativeTokenLimit === true;
  const supportsCost = runtime?.capabilities.budgetNativeCostLimit === true;
  if (
    !runtime ||
    ((requiresIncrementalToken || requiresIncrementalCost) &&
      !supportsIncremental) ||
    (requiresNativeToken && !supportsToken) ||
    (requiresNativeCost && !supportsCost)
  ) {
    throw new RunnerBudgetCompatibilityError(
      `The connected Runner does not advertise the budget enforcement required by ${runtimeId}. Upgrade Runner before starting this limited run.`,
    );
  }
}

export type RunnerRuntimeSummary = {
  id: string;
  displayName: string;
  stability: "stable" | "experimental";
  authModes: string[];
  capabilities: Record<string, boolean>;
  available: boolean;
  status: "available" | "authentication_required" | "unavailable";
  reasonCode: string;
  authentication: { status: string; mode: string | null };
  checkedAt: string;
};

function runnerHeaders(headers: Record<string, string> = {}) {
  const token = readSecret("RUNNER_TOKEN", "RUNNER_TOKEN_FILE");
  return {
    ...headers,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function runnerError(response: Response) {
  const body = await readRunnerJson(response).catch(() => null);
  const message =
    body &&
    typeof body === "object" &&
    "error" in body &&
    body.error &&
    typeof body.error === "object" &&
    "message" in body.error
      ? String(body.error.message)
      : `Runner returned ${response.status}`;
  return new RunnerRequestError(message, response.status);
}

async function readRunnerJson(
  response: Response,
  maximumBytes = 65_536,
): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel();
        throw new RunnerRequestError("Runner response was too large.", 502);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(
      Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"),
    );
  } catch {
    throw new RunnerRequestError("Runner returned an invalid response.", 502);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseOptionalString(
  value: unknown,
  maximumLength: number,
): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximumLength
    ? value
    : null;
}

const codexLoginStatuses = new Set<CodexLoginStatus>([
  "pending",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);

function parseCodexDeviceLogin(value: unknown): CodexDeviceLogin {
  if (!isRecord(value)) {
    throw new RunnerRequestError(
      "Runner returned an invalid Codex authentication response.",
      502,
    );
  }
  const { loginId, verificationUrl, userCode, status, expiresAt } = value;
  let url: URL;
  try {
    url = new URL(String(verificationUrl));
  } catch {
    throw new RunnerRequestError(
      "Runner returned an invalid Codex authentication response.",
      502,
    );
  }
  if (
    typeof loginId !== "string" ||
    !codexLoginIdPattern.test(loginId) ||
    typeof userCode !== "string" ||
    userCode.length === 0 ||
    userCode.length > 64 ||
    [...userCode].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    }) ||
    typeof status !== "string" ||
    !codexLoginStatuses.has(status as CodexLoginStatus) ||
    typeof expiresAt !== "string" ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    url.protocol !== "https:" ||
    Boolean(url.username || url.password) ||
    (url.hostname !== "openai.com" && !url.hostname.endsWith(".openai.com"))
  ) {
    throw new RunnerRequestError(
      "Runner returned an invalid Codex authentication response.",
      502,
    );
  }
  return {
    loginId,
    verificationUrl: url.toString(),
    userCode,
    status: status as CodexLoginStatus,
    expiresAt,
  };
}

function parseCodexAuthStatus(value: unknown): CodexAuthStatus {
  if (!isRecord(value)) {
    throw new RunnerRequestError(
      "Runner returned an invalid Codex authentication response.",
      502,
    );
  }
  const status = value.status;
  const authMode = value.authMode;
  if (
    !new Set(["authenticated", "not_authenticated", "unavailable"]).has(
      String(status),
    ) ||
    !new Set([null, "chatgpt", "api_key", "cloud_provider", "unknown"]).has(
      authMode as string | null,
    )
  ) {
    throw new RunnerRequestError(
      "Runner returned an invalid Codex authentication response.",
      502,
    );
  }
  return {
    status: status as CodexAuthStatus["status"],
    authMode: authMode as CodexAuthStatus["authMode"],
    email: parseOptionalString(value.email, 320),
    planType: parseOptionalString(value.planType, 100),
    login: value.login === null ? null : parseCodexDeviceLogin(value.login),
  };
}

async function codexAuthRequest<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "DELETE";
    fetcher?: typeof fetch;
    target?: RunnerTarget;
    parse: (value: unknown) => T;
  },
): Promise<T> {
  const target = options.target ?? "agent";
  const response = await (options.fetcher ?? fetch)(`${targetUrl(target)}${path}`, {
    method: options.method ?? "GET",
    headers: targetHeaders(target, { Accept: "application/json" }),
    signal: AbortSignal.timeout(options.method === "GET" ? 5_000 : 15_000),
    cache: "no-store",
  });
  if (!response.ok) throw await runnerError(response);
  const payload = await readRunnerJson(response);
  if (!isRecord(payload) || !("data" in payload)) {
    throw new RunnerRequestError(
      "Runner returned an invalid Codex authentication response.",
      502,
    );
  }
  return options.parse(payload.data);
}

export function getCodexAuthStatus(
  fetcher: typeof fetch = fetch,
  target: RunnerTarget = "agent",
) {
  return codexAuthRequest("/auth/codex", {
    fetcher,
    target,
    parse: parseCodexAuthStatus,
  });
}

export function startCodexDeviceLogin(
  fetcher: typeof fetch = fetch,
  target: RunnerTarget = "agent",
) {
  return codexAuthRequest("/auth/codex/device-login", {
    method: "POST",
    fetcher,
    target,
    parse: parseCodexDeviceLogin,
  });
}

export function cancelCodexDeviceLogin(
  loginId: string,
  fetcher: typeof fetch = fetch,
  target: RunnerTarget = "agent",
) {
  if (!codexLoginIdPattern.test(loginId)) {
    throw new RunnerRequestError("Invalid Codex authentication login ID.", 400);
  }
  return codexAuthRequest(
    `/auth/codex/device-login/${encodeURIComponent(loginId)}`,
    {
      method: "DELETE",
      fetcher,
      target,
      parse: parseCodexDeviceLogin,
    },
  );
}

export function logoutCodex(
  fetcher: typeof fetch = fetch,
  target: RunnerTarget = "agent",
) {
  return codexAuthRequest("/auth/codex/logout", {
    method: "POST",
    fetcher,
    target,
    parse: parseCodexAuthStatus,
  });
}

export async function startRunnerRun(
  input: {
    runId: string;
    controlPlaneRunId?: string;
    agent: Agent;
    thread: Thread;
    messages: Message[];
    prompt: string;
    execution: RunExecution;
    memory?: MemoryRecall | null;
    budget?: RuntimeBudget | null;
    attachOnly?: boolean;
    runnerEventCursor?: number;
    toolPolicyOverrides?: Record<string, McpToolPolicy>;
    emailReplyToolConstraint?: EmailReplyToolConstraint | null;
  },
  dependencies: RunnerRuntimeDependencies = {},
) {
  const target: RunnerTarget =
    input.execution.mode === "code_stage" ? "code" : "agent";
  const codeStage =
    target === "code"
      ? codingRepository.stageForRun(input.controlPlaneRunId ?? input.runId)
      : null;
  const codeRun = codeStage ? codingRepository.getRun(codeStage.codeRunId) : null;
  if (target === "code" && !codeRun) {
    throw new RunnerRequestError(
      "This coding stage run is not linked to a coding run.",
      409,
    );
  }
  const baseUrl = targetUrl(target);
  const transportHeaders = targetHeaders(target, {
    "Content-Type": "application/json",
    Accept: "application/json",
  });
  const attached = await attachRunnerTransport({
    baseUrl,
    runId: input.runId,
    headers: transportHeaders,
    afterEventId: input.runnerEventCursor,
    fetcher: dependencies.fetcher,
    errorFromResponse: runnerError,
    retryDelay: dependencies.retryDelay,
  });
  if (attached) {
    return {
      events: attached.events,
      resumed: true,
      runnerStatus: attached.runnerStatus,
      contextProfile: null,
      capabilitySnapshot: null,
    };
  }
  if (input.attachOnly) {
    throw new RunnerRequestError(
      "Budget-exceeded Runner execution is no longer available.",
      410,
    );
  }
  await assertRunnerBudgetSupport(
    input.agent.runtime,
    input.budget,
    dependencies.fetcher ?? fetch,
    target,
  );

  const contextMessages =
    input.messages.at(-1)?.role === "user" &&
    input.messages.at(-1)?.body === input.prompt
      ? input.messages.slice(0, -1)
      : input.messages;
  const workApiKey = getSetting("work_api_key");
  const docsApiKey = getSetting("docs_api_key");
  const docsMcpUrl = getSetting("docs_mcp_url");
  const configuredIntegrations = integrationRepository.listIntegrations();
  const configuredEmailAccess = emailAccessRepository.getAgentEmailAccess(
    input.agent.id,
  );
  const posthogMcp = getAgentPostHogMcp(input.agent.id);
  const lemonSqueezyMcp = getAgentLemonSqueezyMcp(input.agent.id);
  const supportChannels = clasificarSupportChannels(
    input.execution.trigger,
    runRepository.getRun(input.controlPlaneRunId ?? input.runId)?.automationId,
  );
  const emailMcp = supportChannels.email ? getAgentEmailMcp(input.agent.id) : null;
  const customIntegrations = getAgentCustomIntegrationsMcp(
    input.agent.id,
    input.controlPlaneRunId ?? input.runId,
  ).filter(
    ({ snapshot }) => supportChannels.whatsapp || snapshot.provider !== "whatsapp",
  );
  const customMcpServers = customIntegrations.map(({ server }) => server);
  const calendarIntegrations = getAgentCalendarIntegrationsMcp(
    input.agent.id,
    input.controlPlaneRunId ?? input.runId,
  );
  const calendarMcpServers = calendarIntegrations.map(({ server }) => server);
  const googleDataIntegrations = getAgentGoogleDataIntegrationsMcp(
    input.agent.id,
    input.controlPlaneRunId ?? input.runId,
  );
  const googleDataMcpServers = googleDataIntegrations.map(
    ({ server }) => server,
  );
  const toolCatalog = buildAgentToolCatalog({
    agent: input.agent,
    integrations: configuredIntegrations,
    emailAccess: configuredEmailAccess,
  });
  const exposedToolsByServer = new Map(
    toolCatalog.map((server) => {
      if (!server.integrationId) {
        return [
          server.serverName,
          server.tools.map(({ name }) => name),
        ] as const;
      }
      const integration = configuredIntegrations.find(
        ({ id }) => id === server.integrationId,
      );
      const assigned = new Set(integration?.permissions[input.agent.id] ?? []);
      return [
        server.serverName,
        server.tools
          .map(({ name }) => name)
          .filter((tool) => assigned.has(tool)),
      ] as const;
    }),
  );
  for (const { server, snapshot } of [
    ...calendarIntegrations,
    ...customIntegrations,
    ...googleDataIntegrations,
  ]) {
    exposedToolsByServer.set(server.name, snapshot.tools);
  }
  const emailServer: PolicyAwareMcpServer | null = emailMcp
    ? {
        ...emailMcp,
        approval: {
          defaultMode: emailMcp.approval.defaultMode,
          tools: { ...emailMcp.approval.tools } as Record<
            string,
            McpToolPolicy["defaultMode"]
          >,
        },
        ...(input.emailReplyToolConstraint
          ? {
              credentials: {
                ...emailMcp.credentials,
                headers: emailReplyConstraintHeaders(
                  input.emailReplyToolConstraint,
                ),
              },
            }
          : {}),
      }
    : null;
  // Autonomy tools (ask the human, follow-ups, delegation, self-management): only when
  // the autonomy level turns one of them on for this agent. Never in coding stages.
  // Email- and WhatsApp-triggered runs read messages from outside the company: they
  // never get control tools, so injected text cannot delegate, schedule, or self-manage.
  const controlServer =
    target === "code" || ["email", "whatsapp"].includes(input.execution.trigger)
      ? null
      : issueControlServer(input.controlPlaneRunId ?? input.runId, input.agent.id);
  if (controlServer) exposedToolsByServer.set(CONTROL_SERVER_NAME, controlServer.tools);
  const liveMcpServers: PolicyAwareMcpServer[] = [
    {
      name: "work" as const,
      url: getSetting("work_mcp_url"),
      ...(workApiKey ? { credentials: { bearerToken: workApiKey } } : {}),
    },
    {
      name: "docs" as const,
      url: docsMcpUrl,
    },
    // Coding stages run without a sandbox on untrusted repository and PR content:
    // they only get Work and Docs, never email, calendar, Google or custom integrations.
    ...(target === "code"
      ? []
      : [
          ...(posthogMcp ? [posthogMcp] : []),
          ...(lemonSqueezyMcp ? [lemonSqueezyMcp] : []),
          ...(emailServer ? [emailServer] : []),
          ...calendarMcpServers,
          ...googleDataMcpServers,
          ...customMcpServers,
          ...(controlServer ? [controlServer.server] : []),
        ]),
  ];
  const policyRunId = input.controlPlaneRunId ?? input.runId;
  const { servers: mcpServers, snapshot: toolPolicySnapshot } =
    snapshotAgentToolPolicies({
      runId: policyRunId,
      agent: input.agent,
      servers: liveMcpServers,
      catalog: toolCatalog,
      overrides: input.toolPolicyOverrides,
    });
  const docsPlan = docsEditingPlan(toolPolicySnapshot.policies.docs);
  const docsAccess = docsApiKey
    ? await issueDocsRunAccess({
        runId: input.controlPlaneRunId ?? input.runId,
        agentId: input.agent.id,
        docsMcpUrl,
        editingMode: docsPlan.editingMode,
        author: input.agent.name,
        adminApiKey: docsApiKey,
        fetcher: dependencies.fetcher,
      })
    : null;
  if (docsAccess?.snapshot.runChanges)
    registerDocsRunAccess(input.controlPlaneRunId ?? input.runId, docsMcpUrl);
  const docsServer = mcpServers.find(({ name }) => name === "docs");
  if (docsServer && docsAccess) {
    docsServer.credentials = { bearerToken: docsAccess.token };
    if (docsAccess.snapshot.draftChanges)
      docsServer.approval = docsPlan.stagedPolicy;
    else if (docsAccess.snapshot.runChanges) docsServer.docsRunApproval = true;
  }
  const effectiveToolsByServer = new Map(
    mcpServers.map(({ name }) => [
      name,
      filterExposedToolsByPolicy(
        toolPolicySnapshot.policies[name],
        exposedToolsByServer.get(name) ?? [],
      ),
    ]),
  );
  const availableServerNames = new Set(
    mcpServers
      .filter(({ name }) => (effectiveToolsByServer.get(name)?.length ?? 0) > 0)
      .map(({ name }) => name),
  );
  const currentPolicies = agentToolPolicyRepository.listAll();
  const directoryPolicies = [
    ...currentPolicies.filter(({ agentId }) => agentId !== input.agent.id),
    ...Object.entries(toolPolicySnapshot.policies).map(
      ([serverName, policy]) => ({
        agentId: input.agent.id,
        serverName,
        ...policy,
      }),
    ),
  ];
  const workCoordination = createWorkCoordinationContext({
    agents: agentRepository.listAgents(),
    integrations: configuredIntegrations.map((integration) => ({
      ...integration,
      serverName: integrationServerName(integration),
    })),
    emailAccess: emailAccessRepository.listAgentEmailAccess(),
    toolPolicies: directoryPolicies,
    coreTools: coreToolDefinitions(),
    currentAgentId: input.agent.id,
    currentRunToolsByServer: Object.fromEntries(effectiveToolsByServer),
    currentRunWorkTools: effectiveToolsByServer.get("work") ?? [],
    emailConnected:
      emailAccessRepository.getEmailIntegrationRecord()?.status === "connected",
  });
  const workInstructions = workCoordination.instructions;
  const integrationInstructions = [
    ...(posthogMcp && availableServerNames.has(posthogMcp.name)
      ? [POSTHOG_AGENT_PROMPT]
      : []),
    ...(lemonSqueezyMcp && availableServerNames.has(lemonSqueezyMcp.name)
      ? [LEMONSQUEEZY_AGENT_PROMPT]
      : []),
    ...(emailMcp && availableServerNames.has(emailMcp.name)
      ? [EMAIL_AGENT_PROMPT]
      : []),
    ...(calendarMcpServers.some(({ name }) => availableServerNames.has(name))
      ? [CALENDAR_AGENT_PROMPT]
      : []),
    ...(googleDataMcpServers.some(({ name }) => availableServerNames.has(name))
      ? [GOOGLE_DATA_AGENT_PROMPT]
      : []),
  ].join("\n\n");
  const emailSupportContext =
    input.execution.trigger === "email" &&
    emailMcp &&
    availableServerNames.has(emailMcp.name)
      ? await clasificarEmailSupportContext(policyRunId, input.agent.id)
      : "";
  const instructionParts = [
    input.agent.instructions,
    workInstructions,
    ...(docsAccess?.snapshot.draftChanges
      ? [
          `Docs edits are private drafts for this run. You may finish all permitted document edits without asking for per-tool approval. ${docsPlan.editingMode === "auto" ? "After a successful run, all changes publish together as one commit." : "After the run finishes, the owner reviews one complete diff and chooses Approve & merge in Docs or the run Docs changes tab. Do not wait for approval or claim the changes are published."} When updating an existing document, pass its last read version as expected_version to avoid overwriting a newer edit. Use list_doc_commits and get_doc_commit to inspect history; revert_doc_commit stages a safe reversal when requested. Never claim a draft is published before publication is confirmed.`,
        ]
      : []),
    input.execution.policy,
    ...(input.memory?.context ? [input.memory.context] : []),
    ...(integrationInstructions ? [integrationInstructions] : []),
    ...(emailSupportContext ? [emailSupportContext] : []),
    ...(controlServer ? [AUTONOMY_AGENT_INSTRUCTIONS] : []),
  ];
  const combinedInstructions = instructionParts.join("\n\n");
  const shouldRehydrateConversation =
    input.execution.mode === "chat" &&
    (!input.thread.runtimeThreadId ||
      statelessRuntimes.has(input.agent.runtime));
  const context = shouldRehydrateConversation
    ? contextMessages
        .filter(({ role }) => role === "user" || role === "assistant")
        .slice(-12)
        .map(({ role, body }) => ({ role, body }))
    : [];
  const components: ContextComponent[] = [
    {
      key: "agent_instructions",
      label: "Agent instructions",
      ...measureText(input.agent.instructions),
    },
    {
      key: "agent_directory",
      label: `Enabled agent directory (${workCoordination.directory.entries.length} agents)`,
      ...measureText(workCoordination.directoryInstructions),
    },
    {
      key: "work_coordination_instructions",
      label: "Control-plane Work coordination instructions",
      ...measureText(workCoordination.coordinationInstructions),
    },
    {
      key: "run_policy",
      label: `${input.execution.mode} run policy`,
      ...measureText(input.execution.policy),
    },
    {
      key: "execution_metadata",
      label: "Execution trigger, mode, and scope",
      ...measureJson({
        trigger: input.execution.trigger,
        mode: input.execution.mode,
        issueKey: input.execution.issueKey,
      }),
    },
    {
      key: "long_term_memory",
      label: `Long-term memory (${input.memory?.provider ?? "disabled"}: ${input.memory?.status ?? "disabled"})`,
      ...measureText(input.memory?.context ?? ""),
    },
    {
      key: "integration_instructions",
      label: "Integration instructions",
      ...measureText(
        [integrationInstructions, emailSupportContext].filter(Boolean).join("\n\n"),
      ),
    },
    {
      key: "initial_user_input",
      label: "Initial user / task input",
      ...measureText(input.prompt),
    },
    {
      key: "rehydrated_conversation_context",
      label: `Rehydrated product conversation (${context.length} messages)`,
      ...measureText(
        context
          .map(({ role, body }) => `${role.toUpperCase()}: ${body}`)
          .join("\n\n"),
      ),
    },
    {
      key: "mcp_server_configuration",
      label: "MCP server configuration",
      ...measureJson(mcpServers),
    },
  ];
  const contextProfile = Promise.all(
    mcpServers.map((server) => {
      const token = server.credentials?.bearerToken;
      return inspectMcpDefinitions(server.name, {
        url: server.url,
        headers: token
          ? {
              Authorization: `Bearer ${token}`,
              "X-API-Key": token,
            }
          : {},
      });
    }),
  ).then((mcpDefinitions): ControlPlaneContextProfile => ({
    estimator: "characters_divided_by_4",
    capturedAt: new Date().toISOString(),
    instructionBundle: measureText(combinedInstructions),
    components,
    mcpServers: mcpDefinitions,
  }));
  const transport = await createRunnerTransport({
    baseUrl,
    runId: input.runId,
    headers: transportHeaders,
    body: JSON.stringify({
      runId: input.runId,
      agent: {
        id: input.agent.id,
        name: input.agent.name,
        role: input.agent.role,
        instructions: combinedInstructions,
        permissionMode: input.agent.permissionMode,
        fullAccess: input.agent.fullAccess,
      },
      runtime: {
        type: input.agent.runtime,
        model: input.agent.model === "default" ? null : input.agent.model,
        effort:
          input.agent.reasoningEffort === "default"
            ? null
            : input.agent.reasoningEffort,
        authentication: getRuntimeAuthentication(input.agent.runtime),
      },
      budget: input.budget ?? null,
      thread: { runtimeThreadId: input.thread.runtimeThreadId },
      message: input.prompt,
      context,
      mcpServers,
      cwd: null,
      ...(codeRun
        ? {
            workspace: { id: codeRun.workspaceId },
            limits: { wallClockSeconds: 3600 },
          }
        : allows("guards", input.agent.id)
          ? { limits: { wallClockSeconds: autonomyLimits().runTimeLimitMinutes * 60 } }
          : {}),
    }),
    afterEventId: input.runnerEventCursor,
    fetcher: dependencies.fetcher,
    errorFromResponse: runnerError,
    retryDelay: dependencies.retryDelay,
  });
  return {
    events: transport.events,
    resumed: transport.resumed,
    runnerStatus: transport.runnerStatus,
    contextProfile,
    capabilitySnapshot: {
      capturedAt: new Date().toISOString(),
      semantics: "snapshot_at_run_start",
      serverCount: mcpServers.length,
      servers: mcpServers.map((server) => server.name),
      customIntegrations: customIntegrations.map(({ snapshot }) => snapshot),
      calendarIntegrations: calendarIntegrations.map(
        ({ snapshot }) => snapshot,
      ),
      googleDataIntegrations: googleDataIntegrations.map(
        ({ snapshot }) => snapshot,
      ),
      docsAccess: docsAccess?.snapshot ?? null,
      toolPolicies: {
        snapshotId: toolPolicySnapshot.runId,
        capturedAt: toolPolicySnapshot.capturedAt,
        policies: toolPolicySnapshot.policies,
      },
      agentDirectory: workCoordination.directory,
      memory: {
        provider: input.memory?.provider ?? "disabled",
        status: input.memory?.status ?? "disabled",
        approxTokens: input.memory?.approxTokens ?? 0,
        truncated: input.memory?.truncated ?? false,
      },
      changesApplyTo: "next_run",
      runtime: {
        id: input.agent.runtime,
        model: input.agent.model,
        reasoningEffort: input.agent.reasoningEffort,
        permissionMode: input.agent.permissionMode,
        configVersion: isRuntimeId(input.agent.runtime)
          ? getRuntimeConfig(input.agent.runtime).configVersion
          : null,
      },
    },
  };
}

export async function cancelRunnerRun(runId: string) {
  const target = runnerTargetForRun(runId);
  const response = await fetch(
    `${targetUrl(target)}/runs/${encodeURIComponent(runId)}`,
    {
      method: "DELETE",
      headers: targetHeaders(target),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok && response.status !== 404)
    throw await runnerError(response);
  return response.ok;
}

export async function resolveRunnerApproval(
  runId: string,
  approvalId: string,
  decision: "approve" | "deny",
) {
  const target = runnerTargetForRun(runId);
  const response = await fetch(
    `${targetUrl(target)}/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`,
    {
      method: "POST",
      headers: targetHeaders(target, { "Content-Type": "application/json" }),
      body: JSON.stringify({ decision }),
    },
  );
  if (!response.ok) throw await runnerError(response);
  return response.json().catch(() => ({ ok: true }));
}

export async function testRunner() {
  const response = await fetch(`${runnerUrl()}/health`, {
    headers: runnerHeaders(),
    signal: AbortSignal.timeout(5_000),
    cache: "no-store",
  });
  if (!response.ok) throw await runnerError(response);
  return response.json().catch(() => ({ status: "ok" }));
}

export async function listRunnerRuntimes(
  fetcher: typeof fetch = fetch,
  target: RunnerTarget = "agent",
): Promise<RunnerRuntimeSummary[]> {
  const response = await fetcher(`${targetUrl(target)}/runtimes`, {
    headers: targetHeaders(target),
    signal: AbortSignal.timeout(5_000),
    cache: "no-store",
  });
  if (!response.ok) throw await runnerError(response);
  const payload = (await response.json()) as { data?: RunnerRuntimeSummary[] };
  return Array.isArray(payload.data) ? payload.data : [];
}

export async function testRunnerRuntime(runtimeId: string) {
  const runtime = (await listRunnerRuntimes()).find(
    (candidate) => candidate.id === runtimeId,
  );
  if (!runtime)
    throw new Error(`Runner did not report the ${runtimeId} runtime.`);
  if (!runtime.available)
    throw new Error(
      runtimeId === "codex"
        ? "Codex is not authenticated or unavailable. Connect ChatGPT in Runtime settings."
        : `${runtimeId} is not authenticated or unavailable. On a self-hosted server, run sudo slabctl ${runtimeId} login.`,
    );
  return runtime;
}

export async function testCodexRuntime() {
  return testRunnerRuntime("codex");
}

export async function runStatelessConfigurationAssistant(
  input: {
    instructions: string;
    message: string;
    timeoutMs?: number;
  },
  dependencies: { fetcher?: typeof fetch } = {},
) {
  const baseUrl = runnerUrl();
  const timeoutMs = Math.min(
    Math.max(input.timeoutMs ?? 90_000, 10_000),
    120_000,
  );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const baseFetcher = dependencies.fetcher ?? fetch;
  const abortSignalAny = (
    AbortSignal as typeof AbortSignal & {
      any(signals: AbortSignal[]): AbortSignal;
    }
  ).any;
  const fetcher: typeof fetch = (resource, init = {}) =>
    baseFetcher(resource, {
      ...init,
      signal: init.signal
        ? abortSignalAny([init.signal, controller.signal])
        : controller.signal,
    });
  const runId = `configuration-assistant-${randomUUID()}`;
  const headers = runnerHeaders({
    "Content-Type": "application/json",
    Accept: "application/json",
  });
  try {
    const config = getRuntimeConfig("codex");
    const runtime = (await listRunnerRuntimes(fetcher)).find(
      ({ id }) => id === "codex",
    );
    if (!config.enabled || runtime?.status !== "available") {
      throw new OperationalError(
        "Codex must be enabled and authenticated to edit integrations with AI.",
        "AI_ASSISTANT_UNAVAILABLE",
        503,
      );
    }
    const model =
      config.defaultModel === "default" ? null : config.defaultModel;
    const transport = await createRunnerTransport({
      baseUrl,
      runId,
      headers,
      fetcher,
      errorFromResponse: runnerError,
      body: JSON.stringify({
        runId,
        agent: {
          id: "slab-configuration-assistant",
          name: "Slab configuration assistant",
          role: "Edit declarative integration manifests",
          instructions: input.instructions,
          permissionMode: "guarded",
          fullAccess: false,
        },
        runtime: {
          type: "codex",
          model,
          authentication: null,
        },
        budget: null,
        thread: { runtimeThreadId: null },
        message: input.message,
        context: [],
        mcpServers: [],
        cwd: null,
      }),
    });
    let message = "";
    let totalTokens: number | null = null;
    for await (const event of transport.events) {
      if (event.type === "assistant.delta") {
        message += String(event.data.delta ?? "");
      } else if (event.type === "assistant.completed") {
        message = String(event.data.message ?? message);
      } else if (event.type === "usage.updated") {
        const observed = Number(event.data.totalTokens);
        if (Number.isFinite(observed) && observed >= 0) {
          totalTokens = Math.max(totalTokens ?? 0, observed);
        }
      } else if (event.type === "approval.required") {
        const approvalId = String(event.data.approvalId ?? "");
        if (approvalId) {
          await fetcher(
            `${baseUrl}/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ decision: "deny" }),
              cache: "no-store",
            },
          ).catch(() => null);
        }
        throw new OperationalError(
          "The configuration assistant attempted to use a runtime tool. No changes were proposed.",
          "AI_ASSISTANT_TOOL_REQUESTED",
          502,
        );
      } else if (event.type === "tool.started") {
        throw new OperationalError(
          "The configuration assistant attempted to use a runtime tool. No changes were proposed.",
          "AI_ASSISTANT_TOOL_REQUESTED",
          502,
        );
      } else if (event.type === "run.failed") {
        throw new OperationalError(
          String(event.data.message ?? "The configuration assistant failed."),
          "AI_ASSISTANT_FAILED",
          502,
        );
      } else if (event.type === "run.cancelled") {
        throw new OperationalError(
          "The configuration assistant was cancelled.",
          "AI_ASSISTANT_CANCELLED",
          502,
        );
      }
    }
    if (!message.trim()) {
      throw new OperationalError(
        "The configuration assistant returned an empty response.",
        "AI_ASSISTANT_INVALID_RESPONSE",
        502,
      );
    }
    if (Buffer.byteLength(message, "utf8") > 200_000) {
      throw new OperationalError(
        "The configuration assistant response was too large.",
        "AI_ASSISTANT_INVALID_RESPONSE",
        502,
      );
    }
    return { message, runtime: { id: "codex", model }, usage: { totalTokens } };
  } catch (error) {
    await fetch(`${baseUrl}/runs/${encodeURIComponent(runId)}`, {
      method: "DELETE",
      headers: runnerHeaders(),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => null);
    if (controller.signal.aborted) {
      throw new OperationalError(
        "The configuration assistant timed out.",
        "AI_ASSISTANT_TIMEOUT",
        504,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
