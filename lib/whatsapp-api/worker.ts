import "server-only";
import { createHmac } from "node:crypto";

import { decryptLocalSecret } from "@/lib/secrets";
import {
  getWhatsAppSession,
  wahaRequest,
  whatsappSession,
} from "@/lib/integrations/whatsapp";
import {
  callbacks,
  directPhone,
  withinSchedule,
  claimJob,
  finishJob,
  retryJob,
  reserveSend,
  liveApp,
  type App,
  type Message,
} from "@/lib/repositories/whatsapp-api-repository";

async function notify(app: App, event: Record<string, unknown>) {
  if (
    !app.callback ||
    !app.secret ||
    !callbacks().includes(app.callback) ||
    !liveApp(app.id)
  )
    throw Error("Callback unavailable");
  const timestamp = String(Date.now()),
    body = JSON.stringify(event);
  const signature = createHmac("sha256", decryptLocalSecret(app.secret))
    .update(timestamp + "." + body)
    .digest("hex");
  const response = await fetch(app.callback, {
    method: "POST",
    body,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
    headers: {
      "Content-Type": "application/json",
      "X-Slab-Timestamp": timestamp,
      "X-Slab-Signature": signature,
    },
  });
  await response.body?.cancel();
  if (response.status === 410 && event.event === "whatsapp.message.authorize")
    return false;
  if (response.status !== 204) throw Error("Callback not acknowledged");
  return true;
}
async function resolveNumber(
  chat: string,
  offset: number,
): Promise<string | number | null> {
  if (!chat.endsWith("@lid")) return directPhone(chat);
  // Read one page per lease. Resume at the next page, or restart after the
  // directory ends so that newly synced contacts can be found on a later pass.
  const limit = 1000;
  const page = await wahaRequest(
    `/api/${whatsappSession}/lids?limit=${limit}&offset=${offset}`,
  );
  if (!Array.isArray(page)) throw Error("Invalid number directory");
  const pn = page.find((row) => row?.lid === chat)?.pn;
  const number = typeof pn === "string" ? directPhone(pn) : null;
  if (number) return number;
  return page.length < limit ? 0 : offset + page.length;
}

export async function processWhatsAppJob() {
  const job = claimJob();
  if (!job) return false;
  let submitted = false;
  try {
    const app = liveApp(job.app);
    if (!app) {
      finishJob(job, "cancelled");
      return true;
    }
    const value = JSON.parse(decryptLocalSecret(job.payload));
    if (job.kind === "inbound") {
      const from = await resolveNumber(value.chatId, job.lid_offset);
      if (from === null) {
        finishJob(job, "cancelled");
        return true;
      }
      if (typeof from === "number") {
        retryJob(job, from);
        return true;
      }
      await notify(app, {
        event: "whatsapp.message.received",
        id: job.id,
        from,
        text: value.body,
        sentAt: value.sent,
      });
      finishJob(job, "forwarded");
      return true;
    }
    if (!withinSchedule(app.schedule, Date.now()))
      throw Error("Outside delivery hours");
    const message = value as Message;
    const session = await getWhatsAppSession();
    if (session?.status !== "WORKING" || session.me?.id !== app.account)
      throw Error("Not connected");
    if (
      app.callback &&
      !(await notify(app, {
        event: "whatsapp.message.authorize",
        id: job.id,
        key: job.request_key,
        to: message.to,
      }))
    ) {
      // A window can close while the receiver is checking eligibility.
      finishJob(job, Date.now() >= job.expires ? "expired" : "cancelled");
      return true;
    }
    await wahaRequest(
      "/api/sendText",
      "POST",
      {
        session: whatsappSession,
        chatId: message.to.slice(1) + "@c.us",
        text: message.text,
        linkPreview: false,
      },
      () => {
        reserveSend(app, job);
        submitted = true;
      },
    );
    finishJob(job, "sent");
  } catch {
    if (submitted) finishJob(job, "uncertain");
    else retryJob(job);
  }
  return true;
}
export function startWhatsAppWorker() {
  const state = globalThis as typeof globalThis & { waApiRunning?: boolean };
  if (state.waApiRunning) return;
  state.waApiRunning = true;
  async function tick() {
    let busy = false;
    try {
      busy = await processWhatsAppJob();
    } catch {
      console.error("WhatsApp queue unavailable");
    }
    setTimeout(tick, busy ? 100 : 2000).unref();
  }
  void tick();
}
