import type { WhatsAppAutomationConfig } from "@/lib/whatsapp-automation";

/** Lowercase and strip diacritics so "Devolución" matches "devolucion". */
export function normalizeGuardrailText(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

type Guardrails = Pick<
  WhatsAppAutomationConfig,
  "handoffMessage" | "blockedReplyPhrases"
>;

export function isWhatsAppHandoff(config: Guardrails | null, text: string) {
  const handoff = config?.handoffMessage.trim();
  return Boolean(handoff) && text.trim() === handoff;
}

/** The first owner-blocked phrase a reply contains, or null. */
export function blockedWhatsAppPhrase(
  config: Guardrails | null,
  text: string,
): string | null {
  if (!config || isWhatsAppHandoff(config, text)) return null;
  const normalized = normalizeGuardrailText(text);
  return (
    config.blockedReplyPhrases.find((phrase) =>
      normalized.includes(normalizeGuardrailText(phrase)),
    ) ?? null
  );
}

/** Tells the agent how to hand a chat to a person and what it must not send. */
export function whatsappGuardrailInstructions(config: Guardrails) {
  const parts: string[] = [];
  const handoff = config.handoffMessage.trim();
  if (handoff)
    parts.push(
      `To hand this conversation to a person, send exactly this message and nothing else: "${handoff}". Slab then pauses automatic replies in this chat until the owner resumes them.`,
    );
  if (config.blockedReplyPhrases.length > 0)
    parts.push(
      `Slab rejects replies that contain any of these phrases: ${config.blockedReplyPhrases.map((phrase) => `"${phrase}"`).join(", ")}.${handoff ? " When the customer needs one of these topics, use the handoff message." : ""}`,
    );
  return parts.join("\n");
}
