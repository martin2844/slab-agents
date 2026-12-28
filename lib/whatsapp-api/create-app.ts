import "server-only";
import { conflict } from "@/lib/api";
import { ensureWhatsAppWebhook } from "@/lib/integrations/whatsapp";
import {
  currentAccount,
  registerApp,
} from "@/lib/repositories/whatsapp-api-repository";

export async function createApp(input: Parameters<typeof registerApp>[0]) {
  const account = currentAccount();
  if (!account) throw conflict("Connect WhatsApp first.");
  if (input.commands.length) await ensureWhatsAppWebhook(account);
  return registerApp(input, account);
}
