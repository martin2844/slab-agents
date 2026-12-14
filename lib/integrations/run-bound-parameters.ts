import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { automationExecutionRepository } from "@/lib/repositories/automation-execution-repository";
import { emailAccessRepository } from "@/lib/repositories/email-access-repository";
import { runRepository } from "@/lib/repositories/run-repository";
import { whatsappAutomationRepository } from "@/lib/repositories/whatsapp-automation-repository";
import type {
  IntegrationOperationParameter,
  IntegrationParameterSource,
} from "@/lib/types";

export class BoundParameterUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoundParameterUnavailableError";
  }
}

type TriggerContext =
  | {
      channel: "whatsapp";
      automationId: string;
      account: string;
      chatId: string;
    }
  | {
      channel: "email";
      automationId: string;
      accountId: string;
      messageId: string;
      senderAddress: string;
    };

/**
 * The conversation that started the run, read from Slab's own records and
 * never from tool arguments, so an agent cannot point a lookup elsewhere.
 */
function triggerContext(runId: string): TriggerContext | null {
  const run = runRepository.getRun(runId);
  if (!run?.automationId) return null;
  if (run.trigger === "whatsapp") {
    // Throws when the turn was superseded or access changed.
    const turn = whatsappAutomationRepository.assertRun(runId);
    if (!turn || turn.automation_id !== run.automationId) return null;
    return {
      channel: "whatsapp",
      automationId: turn.automation_id,
      account: turn.account,
      chatId: turn.chat_id,
    };
  }
  if (run.trigger === "email") {
    const execution = automationExecutionRepository.getForRun(runId);
    const access = emailAccessRepository.getAgentEmailAccess(run.agentId);
    if (
      !execution ||
      execution.automationId !== run.automationId ||
      !access?.readEnabled ||
      !access.accountIds.includes(execution.event.accountId)
    )
      return null;
    return {
      channel: "email",
      automationId: run.automationId,
      accountId: execution.event.accountId,
      messageId: execution.event.messageId,
      senderAddress: execution.event.from.address,
    };
  }
  return null;
}

function conversationScope(context: TriggerContext) {
  return context.channel === "whatsapp"
    ? [context.automationId, context.account, context.chatId]
    : ["email", context.automationId, context.accountId, context.messageId];
}

const unavailableMessages: Record<
  Exclude<IntegrationParameterSource, "model">,
  string
> = {
  conversation_ref:
    "This tool only works in a run started by a WhatsApp chat or an inbound email.",
  trigger_sender_email: "This tool only works in a run started by an inbound email.",
};

/**
 * Values for the operation's Slab-bound parameters. A required parameter
 * whose context is missing fails the call; an optional one is left out.
 */
export function resolveRunBoundParameters(
  parameters: IntegrationOperationParameter[],
  runId: string,
  secret: string | undefined,
): Record<string, string> {
  const bound = parameters.filter(
    (parameter) => parameter.source && parameter.source !== "model",
  );
  if (bound.length === 0) return {};
  const context = triggerContext(runId);
  const values: Record<string, string> = {};
  for (const parameter of bound) {
    const source = parameter.source as Exclude<
      IntegrationParameterSource,
      "model"
    >;
    let value: string | null = null;
    if (context && source === "conversation_ref") {
      if (!secret || secret.length < 16)
        throw new BoundParameterUnavailableError(
          "A conversation reference needs an integration secret of at least 16 characters.",
        );
      value = createHmac("sha256", secret)
        .update(JSON.stringify(conversationScope(context)))
        .digest("hex");
    }
    if (context?.channel === "email" && source === "trigger_sender_email") {
      const parsed = z
        .string()
        .trim()
        .toLowerCase()
        .email()
        .max(254)
        .safeParse(context.senderAddress);
      value = parsed.success ? parsed.data : null;
    }
    if (value !== null) values[parameter.name] = value;
    else if (parameter.required)
      throw new BoundParameterUnavailableError(unavailableMessages[source]);
  }
  return values;
}
