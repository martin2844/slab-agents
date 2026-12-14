import type { RuntimeModelPrice } from "@/lib/types";

const DEFAULT_PRICING_VERSION = 2_026_083_101;

export const defaultPricingCatalog = {
  id: "codeburn-litellm-snapshot",
  name: "CodeBurn / LiteLLM",
  version: DEFAULT_PRICING_VERSION,
  snapshotDate: "2026-08-30",
  snapshotCommit: "6a3fa2d0ceb965baa842354dfcf8dae3eac55a1c",
  sourceUrl:
    "https://github.com/getagentseal/codeburn/blob/6a3fa2d0ceb965baa842354dfcf8dae3eac55a1c/src/data/litellm-snapshot.json",
} as const;

type CatalogPrice = Omit<RuntimeModelPrice, "version">;

// Runtime-owned subscriptions do not report a per-run invoice. Codex prices
// are therefore API-equivalent estimates, replaced with the exact resolved
// model as soon as the runtime reports it. Unknown or private models remain
// unpriced until the operator adds an override.
const defaultPrices: CatalogPrice[] = [
  codex("default", 4, 0.4, 20),
  codex("gpt-5.6-sol", 4, 0.4, 20),
  codex("gpt-5.6-terra", 2, 0.2, 12),
  codex("gpt-5.6-luna", 0.2, 0.02, 1.2),
  codex("gpt-5.5", 5, 0.5, 30),
  codex("gpt-5.4", 2.5, 0.25, 15),
  directApi("gpt-5.5", 5, 0.5, 30),
  directApi("gpt-5.4", 2.5, 0.25, 15),
  directApi("gpt-5.4-mini", 0.75, 0.075, 4.5),
  directApi("gpt-5.4-nano", 0.2, 0.02, 1.25),
  directApi("gpt-5", 1.25, 0.125, 10),
  directApi("gpt-5-mini", 0.25, 0.025, 2),
  directApi("gpt-5-nano", 0.05, 0.005, 0.4),
  claude("claude-opus-4-6", 5, 0.5, 25),
  claude("claude-sonnet-4-6", 3, 0.3, 15),
  claude("claude-haiku-4-5", 1, 0.1, 5),
  claude("claude-opus-4-5", 5, 0.5, 25),
  claude("claude-sonnet-4-5", 3, 0.3, 15),
  claude("claude-sonnet-4-20250514", 3, 0.3, 15),
  // DeepSeek bills half price off-peak; budgets reserve at the peak rate.
  deepseek("deepseek-flash", 0.3, 0.006, 1.2),
  deepseek("deepseek-v4-pro", 1.32, 0.044, 3.96),
];

function deepseek(
  model: string,
  inputUsdPerMillion: number,
  cachedInputUsdPerMillion: number,
  outputUsdPerMillion: number,
): CatalogPrice {
  return {
    runtimeId: "deepseek",
    model,
    inputUsdPerMillion,
    cachedInputUsdPerMillion,
    outputUsdPerMillion,
  };
}

function codex(
  model: string,
  inputUsdPerMillion: number,
  cachedInputUsdPerMillion: number,
  outputUsdPerMillion: number,
): CatalogPrice {
  return {
    runtimeId: "codex",
    model,
    inputUsdPerMillion,
    cachedInputUsdPerMillion,
    outputUsdPerMillion,
  };
}

function directApi(
  model: string,
  inputUsdPerMillion: number,
  cachedInputUsdPerMillion: number,
  outputUsdPerMillion: number,
): CatalogPrice {
  return {
    runtimeId: "direct_api",
    model,
    inputUsdPerMillion,
    cachedInputUsdPerMillion,
    outputUsdPerMillion,
  };
}

function claude(
  model: string,
  inputUsdPerMillion: number,
  cachedInputUsdPerMillion: number,
  outputUsdPerMillion: number,
): CatalogPrice {
  return {
    runtimeId: "claude",
    model,
    inputUsdPerMillion,
    cachedInputUsdPerMillion,
    outputUsdPerMillion,
  };
}

export function listDefaultModelPrices(): RuntimeModelPrice[] {
  return defaultPrices.map((price) => ({
    ...price,
    version: defaultPricingCatalog.version,
  }));
}

export function findDefaultModelPrice(
  runtimeId: string,
  model: string,
): RuntimeModelPrice | null {
  const price = defaultPrices.find(
    (candidate) =>
      candidate.runtimeId === runtimeId && candidate.model === model,
  );
  return price ? { ...price, version: defaultPricingCatalog.version } : null;
}
