import "server-only";
import { z } from "zod";
import { badRequest, conflict, notFound } from "@/lib/api";
import { automationRepository } from "@/lib/repositories/automation-repository";
import { whatsappReferenceImageRepository } from "@/lib/repositories/whatsapp-reference-image-repository";

export const WHATSAPP_REFERENCE_IMAGE_MAX_BYTES = 3_000_000;
export const WHATSAPP_REFERENCE_IMAGE_LIMIT = 10;

const detailsSchema = z.object({
  name: z.string().trim().min(1, "Give the image a name.").max(80),
  whenToUse: z
    .string()
    .trim()
    .min(10, "Describe when the agent should send it (at least 10 characters).")
    .max(1000),
});
const uploadSchema = detailsSchema.extend({
  dataBase64: z.string().min(1).max(5_000_000),
});

/** Detect the real image type; the declared mimetype is not trusted. */
export function sniffImageType(data: Buffer) {
  if (
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    return "image/jpeg";
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  return null;
}

function whatsappAutomation(automationId: string) {
  const automation = automationRepository.getAutomation(automationId);
  if (!automation?.whatsapp) throw notFound("WhatsApp automation not found.");
  return automation;
}

export function listWhatsAppReferenceImages(automationId: string) {
  whatsappAutomation(automationId);
  return whatsappReferenceImageRepository.list(automationId);
}

export function createWhatsAppReferenceImage(
  automationId: string,
  input: unknown,
) {
  whatsappAutomation(automationId);
  const parsed = uploadSchema.parse(input);
  const data = Buffer.from(parsed.dataBase64, "base64");
  if (data.length > WHATSAPP_REFERENCE_IMAGE_MAX_BYTES)
    throw badRequest("Use an image of at most 3 MB.");
  const mimetype = sniffImageType(data);
  if (!mimetype) throw badRequest("Use a PNG, JPEG or WebP image.");
  if (
    whatsappReferenceImageRepository.count(automationId) >=
    WHATSAPP_REFERENCE_IMAGE_LIMIT
  )
    throw conflict(
      `An automation can have at most ${WHATSAPP_REFERENCE_IMAGE_LIMIT} reference images.`,
    );
  return whatsappReferenceImageRepository.create({
    automationId,
    name: parsed.name,
    whenToUse: parsed.whenToUse,
    mimetype,
    data,
  });
}

export function updateWhatsAppReferenceImage(id: string, input: unknown) {
  if (!whatsappReferenceImageRepository.get(id))
    throw notFound("Reference image not found.");
  return whatsappReferenceImageRepository.update(
    id,
    detailsSchema.parse(input),
  )!;
}

export function deleteWhatsAppReferenceImage(id: string) {
  if (!whatsappReferenceImageRepository.delete(id))
    throw notFound("Reference image not found.");
}

/** Owner-facing text for the agent: which images exist and when to use them. */
export function whatsappReferenceImageInstructions(automationId: string) {
  const images = whatsappReferenceImageRepository.list(automationId);
  if (!images.length) return "";
  return `Reference images uploaded by the owner. To include one, pass its imageId to whatsapp_send_text; your text becomes the image caption and both go out as one message. Attach an image only when its "when to use" clearly applies, at most one per reply, and still answer in the text itself:\n${images
    .map(
      (image) =>
        `- imageId ${image.id} — ${image.name}. When to use: ${image.whenToUse}`,
    )
    .join("\n")}`;
}
