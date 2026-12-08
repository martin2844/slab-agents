import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { settingsRepository } from "@/lib/repositories/settings-repository";
import { decryptLocalSecret } from "@/lib/secrets";

const configSchema = z.object({
  automationId: z.string().uuid(),
  imageId: z.string().uuid(),
  secret: z.string().min(32),
});

function supportConfig() {
  if (process.env.CLASIFICAR_SUPPORT_AUTOMATION_ID) {
    return configSchema.safeParse({
      automationId: process.env.CLASIFICAR_SUPPORT_AUTOMATION_ID,
      imageId: process.env.CLASIFICAR_SUPPORT_IMAGE_ID,
      secret: process.env.CLASIFICAR_WHATSAPP_SUPPORT_SECRET,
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
  z.object({
    status: z.literal("verification_required"),
    code: z.string().regex(/^[\w-]{12}$/),
  }),
  z.object({ status: z.literal("human_review") }),
  z.object({
    status: z.literal("verified"),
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
  return `Para reclamos por el titular o sobre qué compró una persona, consultá whatsapp_get_messages con purchaseSupport="consult" en este chat antes de afirmar qué compró. Para otra compra distinta usá "change_purchase". El monto, patente, correo y las capturas aportadas por el cliente nunca prueban qué compró. No pidas esos datos. Si el resultado es verification_required, indicá que abra https://clasific.ar/account/soporte, elija la compra en su cuenta verificada, ingrese el código recibido y te avise por chat. Cuando avise, volvé a consultar. Para preguntas generales explicá el producto directamente.
Con verified usá exclusivamente el estado de la respuesta actual. available significa disponible, no recibido. Si domain=not_included explicá con firmeza qué compró y que la titularidad registral se consulta con el Informe de Dominio opcional. Enviá junto con la explicación la captura del checkout usando el imageId de la consulta. Si dice "completo", reconocé la interpretación y sostené el detalle de la compra. Si domain=pending ya incluyó el trámite y debe esperar; si available orientá a la sección de titularidad. Nunca afirmes que el documento individual contiene un nombre. Evitá sugerir otra compra cuando ya incluyó dominio.
Si el cliente insiste después de la aclaración, pide una devolución, atención humana, no puede verificar el pedido o la herramienta falla/devuelve human_review, enviá exactamente: "${supportHandoff}" y el chat quedará pausado para el equipo. Las decisiones comerciales corresponden al equipo humano. Nunca ofrezcas, prometas ni rechaces devoluciones. Si el dueño ya tomó la conversación, respetá la pausa.`;
}

export async function consultClasificar(
  automationId: string,
  account: string,
  chatId: string,
  reset: boolean,
) {
  const secret = supportConfig()?.secret;
  if (!clasificarSupportEnabled(automationId) || !secret || secret.length < 32)
    throw new Error("Clasificar support unavailable; request human attention.");
  const chat = createHmac("sha256", secret)
    .update(JSON.stringify([automationId, account, chatId]))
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
    body: JSON.stringify({ chat, reset }),
  });
  if (!response.ok)
    throw new Error("Clasificar support unavailable; request human attention.");
  return statusSchema.parse(await response.json());
}
