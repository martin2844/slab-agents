import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { badRequest, conflict, DomainError, notFound } from "@/lib/api";
import { db } from "@/lib/db/database";
import { withImmediateTransaction } from "@/lib/db/transaction";
import { encryptLocalSecret } from "@/lib/secrets";
import { integrationRepository } from "@/lib/repositories/integration-repository";

export type App = {
  id: string;
  name: string;
  account: string;
  per_minute: number;
  schedule: string | null;
  callback: string | null;
  secret: string | null;
  commands: string;
  created: number;
  revoked: number | null;
};
export type Job = {
  id: string;
  app: string;
  kind: "inbound" | "outbound";
  request_key: string;
  fingerprint: string;
  payload: string;
  status: string;
  expires: number;
  attempts: number;
  lid_offset: number;
};
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function currentAccount() {
  const row = integrationRepository.getIntegrationRecordByProvider("whatsapp");
  return row?.enabled ? row.config.accountEmail : null;
}
export function callbacks() {
  return (process.env.SLAB_WHATSAPP_CALLBACKS ?? "")
    .split(",")
    .filter((value) => {
      try {
        const u = new URL(value);
        return (
          u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash &&
          u.href === value
        );
      } catch {
        return false;
      }
    });
}
export function liveApp(id: string) {
  const app = db
    .prepare("SELECT * FROM whatsapp_apps WHERE id=? AND revoked IS NULL")
    .get(id) as App | undefined;
  return app && currentAccount() === app.account ? app : null;
}
export function authenticate(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const row = /^Bearer wa_[\w-]{43}$/.test(header)
    ? (db
        .prepare("SELECT id FROM whatsapp_apps WHERE key_hash=?")
        .get(digest(header.slice(7))) as { id: string } | undefined)
    : null;
  const app = row && liveApp(row.id);
  if (!app)
    throw new DomainError(
      "UNAUTHORIZED",
      "Invalid or inactive application.",
      401,
    );
  return app;
}
const scheduleSchema = z
  .object({
    zone: z
      .string()
      .min(1)
      .max(80)
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      }, "Unknown time zone"),
    start: z.number().int().min(0).max(23),
    end: z.number().int().min(1).max(24),
    weekdays: z.boolean(),
  })
  .strict()
  .refine(
    (value) => value.start < value.end,
    "End hour must follow start hour",
  );

export function withinSchedule(schedule: string | null, now: number) {
  if (!schedule) return true;
  const { zone, start, end, weekdays } = scheduleSchema.parse(
    JSON.parse(schedule),
  );
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  const day = parts.find((p) => p.type === "weekday")?.value;
  return (
    hour >= start &&
    hour < end &&
    (!weekdays || (day !== "Sun" && day !== "Sat"))
  );
}

export const appSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    perMinute: z.number().int().min(1).max(60),
    callback: z.string().default(""),
    schedule: scheduleSchema.optional(),
    commands: z
      .array(
        z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z0-9_-]{2,36}( \*)?$/),
      )
      .max(12)
      .default([]),
  })
  .strict();
export function registerApp(input: z.infer<typeof appSchema>, account: string) {
  if (!account) throw conflict("Connect WhatsApp first.");
  if (input.callback && !callbacks().includes(input.callback))
    throw badRequest("Choose a configured HTTPS callback.");
  if (!input.callback && input.commands.length)
    throw badRequest("Commands require a callback.");

  if (currentAccount() !== account) throw conflict("Linked account changed.");
  const id = randomUUID(),
    key = "wa_" + randomBytes(32).toString("base64url"),
    secret = input.callback ? randomBytes(32).toString("base64url") : null;
  return withImmediateTransaction(() => {
    const existing = db
      .prepare(
        "SELECT commands FROM whatsapp_apps WHERE account=? AND revoked IS NULL",
      )
      .all(account) as { commands: string }[];
    if (
      existing.some((row) =>
        input.commands.some((c) => row.commands.split(",").includes(c)),
      )
    )
      throw conflict("A command is already reserved by another application.");
    db.prepare(
      "INSERT INTO whatsapp_apps(id,name,account,key_hash,per_minute,schedule,callback,secret,commands,created) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run(
      id,
      input.name,
      account,
      digest(key),
      input.perMinute,
      input.schedule ? JSON.stringify(input.schedule) : null,
      input.callback || null,
      secret ? encryptLocalSecret(secret) : null,
      input.commands.join(","),
      Date.now(),
    );
    return { id, key, secret };
  });
}
export function listApps() {
  return {
    callbacks: callbacks(),
    apps: db
      .prepare(
        "SELECT id,name,account,per_minute,schedule,commands,callback FROM whatsapp_apps WHERE revoked IS NULL ORDER BY created DESC",
      )
      .all(),
    history: db
      .prepare(
        "SELECT a.name,j.kind,j.created,j.status,j.id FROM whatsapp_jobs j JOIN whatsapp_apps a ON a.id=j.app ORDER BY j.created DESC LIMIT 20",
      )
      .all(),
  };
}
export function revokeApp(id: string) {
  withImmediateTransaction(() => {
    db.prepare(
      "UPDATE whatsapp_apps SET revoked=?,secret=NULL WHERE id=? AND revoked IS NULL",
    ).run(Date.now(), id);
    db.prepare(
      "UPDATE whatsapp_jobs SET status='cancelled', payload=NULL WHERE app=? AND status IN ('queued','checking')",
    ).run(id);
  });
}
const phone = z.string().regex(/^\+[1-9]\d{6,14}$/);
export function directPhone(chatId: string): string | null {
  if (!chatId.endsWith("@c.us")) return null;
  const number = "+" + chatId.slice(0, -5);
  return phone.safeParse(number).success ? number : null;
}
export const messageSchema = z
  .object({
    to: phone,
    type: z.literal("text"),
    text: z.string().trim().min(1).max(4000),
    expiresAt: z.iso.datetime().optional(),
    requireCallback: z.boolean().optional(),
  })
  .strict();
export type Message = z.infer<typeof messageSchema>;
function receipt(job: Job) {
  return { id: job.id, status: job.status };
}
export function getMessage(app: App, id: string) {
  const job = db
    .prepare(
      "SELECT id,status FROM whatsapp_jobs WHERE id=? AND app=? AND kind='outbound'",
    )
    .get(id, app.id) as Job | undefined;
  if (!job) throw notFound("Message not found.");
  return receipt(job);
}
function enqueue(
  app: App,
  kind: Job["kind"],
  key: string,
  body: unknown,
  expires: number,
) {
  const payload = JSON.stringify(body),
    hash = digest(payload),
    now = Date.now();
  return withImmediateTransaction(() => {
    const prior = db
      .prepare(
        "SELECT id,status,fingerprint FROM whatsapp_jobs WHERE app=? AND kind=? AND request_key=?",
      )
      .get(app.id, kind, key) as Job | undefined;
    if (prior) {
      if (prior.fingerprint !== hash && kind === "outbound")
        throw new DomainError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key already used with different content.",
          409,
          { receiptId: prior.id },
        );
      return receipt(prior);
    }
    if (!liveApp(app.id)) throw conflict("Application disconnected.");
    if (kind === "outbound") {
      if (expires <= now)
        throw badRequest("Delivery window closed.", "EXPIRED");
      if (expires > now + 86400000)
        throw badRequest("Expiry must be within the next day.");
      const recent = db
        .prepare(
          "SELECT count(*) n FROM whatsapp_jobs WHERE app=? AND kind='outbound' AND created>?",
        )
        .get(app.id, now - 60000) as { n: number };
      if (recent.n >= app.per_minute)
        throw new DomainError(
          "RATE_LIMITED",
          "Application limit reached.",
          429,
        );
    }
    const id = randomUUID();
    db.prepare(
      "INSERT INTO whatsapp_jobs(id,app,kind,request_key,fingerprint,payload,status,created,due,expires) VALUES (?,?,?,?,?,?,'queued',?,?,?)",
    ).run(
      id,
      app.id,
      kind,
      key,
      hash,
      encryptLocalSecret(payload),
      now,
      now,
      expires,
    );
    return { id, status: "queued" };
  });
}
export function queueMessage(app: App, key: string, message: Message) {
  if (message.requireCallback && !app.callback)
    throw badRequest("An authorization callback is required.");
  if (!/^[a-zA-Z0-9:_.-]{8,160}$/.test(key))
    throw badRequest("Invalid Idempotency-Key.");
  return enqueue(
    app,
    "outbound",
    key,
    message,
    message.expiresAt ? Date.parse(message.expiresAt) : Date.now() + 3600000,
  );
}
// Only explicitly reserved commands leave the workspace. A wildcard matches
// a single opaque argument, never the rest of a private conversation.
export function routeCommand(
  account: string,
  chatId: string,
  message: { id: string; body?: string | null; timestamp: number },
) {
  const body = message.body?.trim() ?? "";
  if (
    !body ||
    !chatId ||
    body.length > 200 ||
    account !== currentAccount() ||
    chatId === account
  )
    return false;
  const now = Date.now(),
    sent = message.timestamp * 1000;
  // A delayed command still belongs to the app that was live when it was sent.
  if (sent > now + 60000) return false;
  const match = /^([a-z0-9_-]{2,36})(?:[ \t]+([a-z0-9_-]{6,128}))?$/i.exec(
    body,
  );
  if (!match) return false;
  const command = match[1]!.toUpperCase() + (match[2] ? " *" : "");
  const apps = db
    .prepare(
      "SELECT * FROM whatsapp_apps WHERE account=? AND revoked IS NULL AND created<=? AND commands<>''",
    )
    .all(account, sent + 999) as App[];
  const app = apps.find((a) => a.commands.split(",").includes(command));
  if (!app) return false;
  // Consume reserved commands even when the sender cannot be a supported phone.
  // Never send verification codes to an unrelated conversation automation.
  if (!chatId.endsWith("@lid") && !directPhone(chatId)) return true;
  enqueue(
    app,
    "inbound",
    digest(message.id),
    { chatId, body, sent },
    0, // Inbound commands must be acknowledged or explicitly revoked.
  );
  return true;
}

export function claimJob() {
  return withImmediateTransaction(() => {
    const now = Date.now();
    // A crashed process may have handed the request to the provider.
    db.prepare(
      "UPDATE whatsapp_jobs SET status='uncertain',payload=NULL WHERE status='sending' AND attempted<?",
    ).run(now - 90000);
    db.prepare(
      "UPDATE whatsapp_jobs SET status='expired',payload=NULL WHERE kind='outbound' AND status IN ('queued','checking') AND expires<=?",
    ).run(now);
    db.prepare(
      "DELETE FROM whatsapp_jobs WHERE created<? AND status NOT IN ('queued','checking','sending')",
    ).run(now - 30 * 86400000);
    const job = db
      .prepare(
        `SELECT * FROM whatsapp_jobs j WHERE status IN ('queued','checking') AND due<=?
 AND (kind='inbound' OR NOT EXISTS (SELECT 1 FROM whatsapp_jobs i WHERE i.app=j.app AND i.kind='inbound' AND i.status IN ('queued','checking')))
 ORDER BY due,kind,created LIMIT 1`,
      )
      .get(now) as Job | undefined;
    if (!job) return;
    db.prepare(
      "UPDATE whatsapp_jobs SET status='checking',attempts=attempts+1,due=? WHERE id=?",
    ).run(now + 90000, job.id);
    job.attempts++;
    return job;
  });
}

export function reserveSend(app: App, job: Job) {
  withImmediateTransaction(() => {
    const now = Date.now();
    if (
      !liveApp(app.id) ||
      now >= job.expires ||
      !withinSchedule(app.schedule, now)
    )
      throw Error("Expired or revoked");
    const count = db
      .prepare(
        "SELECT count(*) n FROM whatsapp_jobs WHERE app=? AND attempted>?",
      )
      .get(app.id, now - 60000) as { n: number };
    if (count.n >= app.per_minute) throw Error("Wait for rate limit");
    const reserved = db
      .prepare(
        `UPDATE whatsapp_jobs SET status='sending',attempted=?,payload=NULL
 WHERE id=? AND status='checking' AND attempts=? AND NOT EXISTS
 (SELECT 1 FROM whatsapp_jobs WHERE app=? AND kind='inbound' AND status IN ('queued','checking'))`,
      )
      .run(now, job.id, job.attempts, job.app);
    if (!reserved.changes) throw Error("Lost reservation");
  });
}

export function finishJob(
  job: Job,
  status: "sent" | "uncertain" | "cancelled" | "forwarded" | "expired",
) {
  db.prepare(
    "UPDATE whatsapp_jobs SET status=?,payload=NULL WHERE id=? AND attempts=? AND status IN ('checking','sending')",
  ).run(status, job.id, job.attempts);
}

export function retryJob(job: Job, offset = job.lid_offset) {
  db.prepare(
    "UPDATE whatsapp_jobs SET status='queued',due=?,lid_offset=? WHERE id=? AND attempts=? AND status='checking'",
  ).run(
    Date.now() +
      (offset > job.lid_offset
        ? 0
        : Math.min(60000, 1000 * 2 ** Math.min(job.attempts, 6))),
    offset,
    job.id,
    job.attempts,
  );
}

export function revokeAccountApps(account: string) {
  const rows = db
    .prepare("SELECT id FROM whatsapp_apps WHERE account=? AND revoked IS NULL")
    .all(account) as { id: string }[];
  for (const row of rows) revokeApp(row.id);
}
