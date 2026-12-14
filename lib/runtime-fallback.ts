import "server-only";

import {
  getRuntimeConfig,
  isRuntimeId,
  type RuntimeId,
} from "@/lib/runtime-config";
import { getSetting } from "@/lib/settings";

/**
 * Runner failure codes that mean "this provider cannot serve the run right
 * now" (quota, credentials, outage), as opposed to a problem with the run
 * itself. Only these move a run to the next runtime in the fallback order.
 */
const fallbackFailureCodes = new Set([
  "RUNTIME_USAGE_LIMIT_EXCEEDED",
  "RUNTIME_AUTHENTICATION_REQUIRED",
  "RUNTIME_UNAVAILABLE",
  "RUNTIME_CRASHED",
  "RUNTIME_MODEL_UNSUPPORTED",
  "UNKNOWN_RUNTIME_ERROR",
]);

export function isFallbackFailure(code: string) {
  return fallbackFailureCodes.has(code);
}

export function parseRuntimeFallbackOrder(value: string): RuntimeId[] {
  const order: RuntimeId[] = [];
  for (const item of value.split(",")) {
    const id = item.trim();
    if (isRuntimeId(id) && !order.includes(id)) order.push(id);
  }
  return order;
}

export function getRuntimeFallbackOrder(): RuntimeId[] {
  return parseRuntimeFallbackOrder(getSetting("runtime_fallback_order"));
}

export function serializeRuntimeFallbackOrder(order: readonly string[]) {
  return parseRuntimeFallbackOrder(order.join(",")).join(",");
}

function runtimeUsable(runtimeId: RuntimeId) {
  const config = getRuntimeConfig(runtimeId);
  if (!config.enabled) return null;
  if (config.authMode === "api_key" && !config.credentialCiphertext)
    return null;
  return config;
}

/**
 * The next runtime to try after `tried` all failed, or null when the fallback
 * order is exhausted. The fallback runs on that runtime's workspace default
 * model with the provider's default reasoning effort.
 */
export function nextFallbackRuntime(
  tried: readonly string[],
  order: readonly RuntimeId[] = getRuntimeFallbackOrder(),
): { runtime: RuntimeId; model: string } | null {
  for (const runtimeId of order) {
    if (tried.includes(runtimeId)) continue;
    const config = runtimeUsable(runtimeId);
    if (!config) continue;
    return { runtime: runtimeId, model: config.defaultModel };
  }
  return null;
}
