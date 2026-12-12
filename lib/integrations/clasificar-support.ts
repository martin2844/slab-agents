import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { settingsRepository } from "@/lib/repositories/settings-repository";
import { decryptLocalSecret } from "@/lib/secrets";

const configSchema = z.object({
  automationId: z.string().uuid(),
  imageId: z.string().uuid(),
  secret: z.string().min(32),
  emailAutomationIds: z.array(z.string().uuid()).default([]),
});

function supportConfig() {
  if (process.env.CLASIFICAR_SUPPORT_AUTOMATION_ID) {
    return configSchema.safeParse({
      automationId: process.env.CLASIFICAR_SUPPORT_AUTOMATION_ID,
      imageId: process.env.CLASIFICAR_SUPPORT_IMAGE_ID,
      secret: process.env.CLASIFICAR_WHATSAPP_SUPPORT_SECRET,
      emailAutomationIds:
        process.env.CLASIFICAR_SUPPORT_EMAIL_AUTOMATION_IDS?.split(",")
          .map((id) => id.trim())
          .filter(Boolean),
    }).data;
  }
  const stored = settingsRepository.get("clasificar_whatsapp_support");
  if (!stored) return undefined;
  try {
    return configSchema.safeParse(JSON.parse(decryptLocalSecret(stored))).data;
  } catch {
    return undefined;
  }
}

export const supportHandoff =
  "Voy a pasar tu caso al equipo de Clasificar para que lo revise una persona.";
export const supportImageEvent = "whatsapp.clasificar_checkout_image_required";
const endpoint = "https://clasific.ar/api/support/whatsapp";
const statusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not_found") }),
  z.object({ status: z.literal("multiple_matches") }),
  z.object({ status: z.literal("human_review") }),
  z.object({
    status: z.literal("found"),
    purchasedAt: z.string(),
    report: z.enum(["available", "processing"]),
    domain: z.enum(["available", "pending", "not_included"]),
  }),
]);

export function clasificarSupportEnabled(automationId?: string | null) {
  return Boolean(
    automationId && automationId === supportConfig()?.automationId,
  );
}

export function clasificarSupportImageId() {
  return supportConfig()?.imageId;
}

export function supportInstructions(automationId: string) {
  if (!clasificarSupportEnabled(automationId)) return "";
  return `Para preguntas generales, como si un informe se actualiza, respondé directamente. Para consultar una compra usá whatsapp_get_messages con purchaseSupport={email, plate}. Usá el email de compra o la patente que el cliente escribió en este chat. Si dio ambos, incluí ambos. Si falta todo, pedí uno. No inventes datos. Con multiple_matches o not_found, pedí el otro dato o que confirme lo escrito y repetí la consulta. Si sigue sin resolverse, derivá al equipo.
Con found usá exclusivamente el estado de la respuesta actual. available significa disponible, no recibido. Si domain=not_included explicá con firmeza qué compró y que la titularidad registral se consulta con el Informe de Dominio opcional. Enviá junto con la explicación la captura del checkout usando el imageId de la consulta. Si dice "completo", reconocé la interpretación y sostené el detalle de la compra. Si domain=pending ya incluyó el trámite y debe esperar; si available orientá a la sección de titularidad. Nunca afirmes que el documento individual contiene un nombre. Evitá sugerir otra compra cuando ya incluyó dominio.
Si el cliente insiste después de la aclaración, pide una devolución, atención humana, no puede verificar el pedido o la herramienta falla/devuelve human_review, enviá exactamente: "${supportHandoff}" y el chat quedará pausado para el equipo. Las decisiones comerciales corresponden al equipo humano. Nunca ofrezcas, prometas ni rechaces devoluciones. Si el dueño ya tomó la conversación, respetá la pausa.`;
}

export async function consultClasificar(
  automationId: string,
  account: string,
  chatId: string,
  lookup: { email?: string; plate?: string },
) {
  const secret = supportConfig()?.secret;
  if (!clasificarSupportEnabled(automationId) || !secret || secret.length < 32)
    throw new Error("Clasificar support unavailable; request human attention.");
  return requestPurchaseStatus(secret, [automationId, account, chatId], lookup);
}

export function clasificarEmailSupportEnabled(automationId?: string | null) {
  return Boolean(
    automationId && supportConfig()?.emailAutomationIds.includes(automationId),
  );
}

export function clasificarSupportChannels(
  trigger: string,
  automationId?: string | null,
) {
  return {
    email: !(trigger === "whatsapp" && clasificarSupportEnabled(automationId)),
    whatsapp: !(
      trigger === "email" && clasificarEmailSupportEnabled(automationId)
    ),
  };
}

/** Email lookups always use the source message's sender, never an address from its body. */
export async function consultClasificarEmail(
  automationId: string,
  accountId: string,
  messageId: string,
  senderAddress: string,
) {
  const config = supportConfig();
  if (!config?.emailAutomationIds.includes(automationId))
    throw new Error("Clasificar email support unavailable.");
  const email = z
    .string()
    .trim()
    .toLowerCase()
    .email()
    .max(254)
    .parse(senderAddress);
  return requestPurchaseStatus(
    config.secret,
    ["email", automationId, accountId, messageId],
    { email },
  );
}

async function requestPurchaseStatus(
  secret: string,
  scope: string[],
  lookup: { email?: string; plate?: string },
) {
  const chat = createHmac("sha256", secret)
    .update(JSON.stringify(scope))
    .digest("hex");
  const response = await fetch(endpoint, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(6000),
    headers: {
      authorization: "Bearer " + secret,
      "content-type": "application/json",
    },
    body: JSON.stringify({ chat, ...lookup }),
  });
  if (!response.ok)
    throw new Error("Clasificar support unavailable; request human attention.");
  return statusSchema.parse(await response.json());
}
