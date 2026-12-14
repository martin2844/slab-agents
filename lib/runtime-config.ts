import "server-only";

import { runtimeConfigRepository } from "@/lib/repositories/runtime-config-repository";
import type { RuntimeConfigRecord } from "@/lib/repositories/runtime-config-repository";

import { OperationalError } from "@/lib/operational-error";

import { decryptLocalSecret, encryptLocalSecret } from "@/lib/secrets";
import {
  codexSelectableModels,
  reasoningEffortsForModel,
  type ReasoningEffort,
} from "@/lib/runtime-reasoning";

export const runtimeIds = [
  "codex",
  "claude",
  "direct_api",
  "openrouter",
  "gemini",
  "deepseek",
] as const;
export type RuntimeId = (typeof runtimeIds)[number];

/** DeepSeek's fixed OpenAI-compatible endpoint (api-docs.deepseek.com). */
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

/** Runtimes that take a Slab-stored API key. */
const apiKeyRuntimeLabels: Partial<Record<RuntimeId, string>> = {
  claude: "an Anthropic API key",
  direct_api: "an API key",
  openrouter: "an OpenRouter API key",
  deepseek: "a DeepSeek API key",
};

export const runtimeBudgetCapabilities: Record<
  RuntimeId,
  {
    nativeTokenLimit: boolean;
    nativeCostLimit: boolean;
    incrementalTokenUsage: boolean;
    incrementalCostUsage: boolean;
  }
> = {
  codex: {
    nativeTokenLimit: false,
    nativeCostLimit: false,
    incrementalTokenUsage: true,
    incrementalCostUsage: false,
  },
  claude: {
    nativeTokenLimit: false,
    nativeCostLimit: true,
    incrementalTokenUsage: false,
    incrementalCostUsage: false,
  },
  direct_api: {
    nativeTokenLimit: false,
    nativeCostLimit: false,
    incrementalTokenUsage: true,
    incrementalCostUsage: false,
  },
  openrouter: {
    nativeTokenLimit: false,
    nativeCostLimit: false,
    incrementalTokenUsage: true,
    incrementalCostUsage: true,
  },
  gemini: {
    nativeTokenLimit: false,
    nativeCostLimit: false,
    incrementalTokenUsage: false,
    incrementalCostUsage: false,
  },
  deepseek: {
    nativeTokenLimit: false,
    nativeCostLimit: false,
    incrementalTokenUsage: true,
    incrementalCostUsage: false,
  },
};

export const runtimeDefaults: Record<
  RuntimeId,
  Pick<
    RuntimeConfigRecord,
    "runtimeId" | "enabled" | "authMode" | "defaultModel" | "models"
  >
> = {
  codex: {
    runtimeId: "codex",
    enabled: true,
    authMode: "runtime_owned",
    defaultModel: "default",
    models: [...codexSelectableModels],
  },
  claude: {
    runtimeId: "claude",
    enabled: false,
    authMode: "api_key",
    defaultModel: "default",
    models: ["default"],
  },
  direct_api: {
    runtimeId: "direct_api",
    enabled: false,
    authMode: "api_key",
    defaultModel: "gpt-5.4",
    models: ["gpt-5.4"],
  },
  openrouter: {
    runtimeId: "openrouter",
    enabled: false,
    authMode: "api_key",
    defaultModel: "openrouter/auto",
    models: ["openrouter/auto"],
  },
  gemini: {
    runtimeId: "gemini",
    enabled: false,
    authMode: "runtime_owned",
    defaultModel: "default",
    models: ["default"],
  },
  deepseek: {
    runtimeId: "deepseek",
    enabled: false,
    authMode: "api_key",
    defaultModel: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-pro"],
  },
};

const runtimeDisplayNames: Record<RuntimeId, string> = {
  codex: "Codex",
  claude: "Claude",
  direct_api: "Direct API",
  openrouter: "OpenRouter",
  gemini: "Gemini",
  deepseek: "DeepSeek",
};

export function isRuntimeId(value: string): value is RuntimeId {
  return (runtimeIds as readonly string[]).includes(value);
}

export function getRuntimeConfig(runtimeId: RuntimeId): RuntimeConfigRecord {
  const stored = runtimeConfigRepository.getRuntimeConfig(runtimeId);
  if (stored) return stored;
  const defaults = runtimeDefaults[runtimeId];
  const timestamp = new Date().toISOString();
  return {
    ...defaults,
    credentialCiphertext: null,
    baseUrl:
      runtimeId === "direct_api"
        ? "https://api.openai.com/v1"
        : runtimeId === "deepseek"
          ? DEEPSEEK_BASE_URL
          : null,
    apiFormat:
      runtimeId === "direct_api"
        ? "responses"
        : runtimeId === "deepseek"
          ? "chat_completions"
          : null,
    openrouterRequireParameters: true,
    openrouterDataCollection: "deny",
    openrouterZdr: true,
    configVersion: 0,
    lastVerificationStatus: null,
    lastVerificationDetail: null,
    lastVerifiedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function saveRuntimeConfiguration(input: {
  runtimeId: RuntimeId;
  enabled?: boolean;
  apiKey?: string;
  defaultModel?: string;
  baseUrl?: string;
  apiFormat?: "responses" | "chat_completions";
  requireParameters?: boolean;
  dataCollection?: "allow" | "deny";
  zdr?: boolean;
}) {
  const current = getRuntimeConfig(input.runtimeId);
  const apiKey = input.apiKey?.trim();
  if (current.authMode === "runtime_owned" && apiKey) {
    throw new OperationalError(
      `${input.runtimeId} authentication is owned by slab-runner.`,
    );
  }
  const credentialCiphertext = apiKey
    ? encryptLocalSecret(apiKey)
    : current.credentialCiphertext;
  const enabled = input.enabled ?? current.enabled;
  const keyLabel = apiKeyRuntimeLabels[input.runtimeId];
  if (keyLabel && enabled && !credentialCiphertext) {
    throw new OperationalError(
      `Configure ${keyLabel} before enabling ${runtimeDisplayNames[input.runtimeId]}.`,
    );
  }
  const baseUrl =
    input.runtimeId === "direct_api"
      ? normalizeDirectApiUrl(input.baseUrl ?? current.baseUrl ?? "")
      : current.baseUrl;
  const apiFormat =
    input.runtimeId === "direct_api"
      ? (input.apiFormat ?? current.apiFormat ?? "responses")
      : current.apiFormat;
  const connectionChanged =
    Boolean(apiKey) ||
    (input.runtimeId === "direct_api" &&
      (baseUrl !== current.baseUrl || apiFormat !== current.apiFormat)) ||
    (input.runtimeId === "openrouter" &&
      ((input.requireParameters ?? current.openrouterRequireParameters) !==
        current.openrouterRequireParameters ||
        (input.dataCollection ?? current.openrouterDataCollection) !==
          current.openrouterDataCollection ||
        (input.zdr ?? current.openrouterZdr) !== current.openrouterZdr));
  const defaultModel = input.defaultModel?.trim() || current.defaultModel;
  if (
    input.runtimeId !== "codex" &&
    input.runtimeId !== "direct_api" &&
    !current.models.includes(defaultModel) &&
    defaultModel !== "default"
  ) {
    throw new OperationalError(
      "Choose a model reported by the configured runtime.",
    );
  }
  return runtimeConfigRepository.saveRuntimeConfig({
    runtimeId: input.runtimeId,
    enabled,
    authMode: current.authMode,
    credentialCiphertext,
    baseUrl,
    apiFormat,
    openrouterRequireParameters:
      input.runtimeId === "openrouter"
        ? (input.requireParameters ?? current.openrouterRequireParameters)
        : current.openrouterRequireParameters,
    openrouterDataCollection:
      input.runtimeId === "openrouter"
        ? (input.dataCollection ?? current.openrouterDataCollection)
        : current.openrouterDataCollection,
    openrouterZdr:
      input.runtimeId === "openrouter"
        ? (input.zdr ?? current.openrouterZdr)
        : current.openrouterZdr,
    defaultModel,
    models: current.models,
    ...(connectionChanged
      ? {
          lastVerificationStatus: null,
          lastVerificationDetail: null,
          lastVerifiedAt: null,
        }
      : {}),
  });
}

export function assertRuntimeSelectable(runtimeId: string, model: string) {
  if (!isRuntimeId(runtimeId))
    throw new OperationalError("Unsupported agent runtime.");
  const config = getRuntimeConfig(runtimeId);
  if (!config.enabled)
    throw new OperationalError(`${runtimeId} runtime is disabled.`);
  // Codex app-server does not currently advertise or validate a model
  // catalog. Preserve existing explicit model values and let the runtime own
  // that validation until its adapter declares support for it.
  if (
    runtimeId !== "codex" &&
    model !== "default" &&
    !config.models.includes(model)
  ) {
    throw new OperationalError(
      "The selected model is not available for this runtime.",
    );
  }
}

export function assertReasoningEffortSelectable(
  runtimeId: string,
  model: string,
  effort: ReasoningEffort,
) {
  if (effort === "default") return;
  if (runtimeId !== "codex") {
    throw new OperationalError(
      "Reasoning effort is currently configurable only for Codex.",
    );
  }
  if (!reasoningEffortsForModel(model).includes(effort)) {
    throw new OperationalError(
      `${effort} reasoning effort is not available for ${model}.`,
    );
  }
}

export function resolveRuntimeModel(runtimeId: string, model: string) {
  if (!isRuntimeId(runtimeId))
    throw new OperationalError("Unsupported agent runtime.");
  const selected =
    model === "default" ? getRuntimeConfig(runtimeId).defaultModel : model;
  assertRuntimeSelectable(runtimeId, selected);
  return selected;
}

export function getRuntimeAuthentication(runtimeId: string) {
  if (!isRuntimeId(runtimeId) || !apiKeyRuntimeLabels[runtimeId]) return null;
  const config = getRuntimeConfig(runtimeId);
  if (!config.enabled || !config.credentialCiphertext) {
    throw new OperationalError(
      `${runtimeId} is disabled or missing an API key.`,
    );
  }
  return {
    mode: "api_key" as const,
    credential: decryptLocalSecret(config.credentialCiphertext),
    ...(runtimeId === "direct_api"
      ? {
          baseUrl: normalizeDirectApiUrl(config.baseUrl ?? ""),
          apiFormat: config.apiFormat ?? "responses",
        }
      : runtimeId === "openrouter"
        ? {
            providerRouting: {
              requireParameters: config.openrouterRequireParameters,
              dataCollection: config.openrouterDataCollection,
              zdr: config.openrouterZdr,
            },
          }
        : {}),
  };
}

function normalizeDirectApiUrl(value: string): string {
  const parsed = new URL(value.trim());
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new OperationalError("Direct API URL must use HTTP or HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new OperationalError(
      "Direct API credentials must not be embedded in the URL.",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new OperationalError(
      "Direct API URL cannot include a query string or fragment.",
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}
