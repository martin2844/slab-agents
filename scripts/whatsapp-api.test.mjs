import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import knex from "knex";
register("./test-alias-loader.mjs", import.meta.url);

test("Application messaging separates keys, reserves commands and never repeats uncertain sends", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wa-api-"));
  const filename = (process.env.SLAB_WORKSPACE_DB = path.join(
    directory,
    "test.db",
  ));
  const migration = knex({
    client: "better-sqlite3",
    connection: { filename },
    useNullAsDefault: true,
    migrations: {
      directory: path.resolve("db/migrations"),
      loadExtensions: [".cjs"],
    },
  });
  await migration.migrate.latest();
  await migration.destroy();
  process.env.SLAB_WAHA_API_KEY_FILE = path.join(directory, "provider");
  await writeFile(process.env.SLAB_WAHA_API_KEY_FILE, "test-only");
  const callback = (process.env.SLAB_WHATSAPP_CALLBACKS =
    "https://example.org/hook");
  const wa = await import("../lib/integrations/whatsapp.ts");
  const { db } = await import("../lib/db/database.ts");
  const store = await import("../lib/repositories/whatsapp-api-repository.ts");
  const { createApp } = await import("../lib/whatsapp-api/create-app.ts");
  const { POST } = await import("../app/api/v1/whatsapp/messages/route.ts");
  const { processWhatsAppJob: tick } =
    await import("../lib/whatsapp-api/worker.ts");
  const { receiveWhatsAppWebhook } = await import("../lib/whatsapp-webhook.ts");
  const account = "12345678@c.us",
    session = { status: "WORKING", me: { id: account } };
  wa.syncWhatsAppAccount(session);
  let response = 204,
    fail = false,
    attempts = 0;
  const events = [];
  const offsets = [];
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    db.close();
    await rm(directory, { force: true, recursive: true });
  });
  globalThis.fetch = async (url, options) => {
    if (String(url) === callback) {
      assert.equal(
        options.headers["X-Slab-Signature"],
        createHmac("sha256", created.secret)
          .update(options.headers["X-Slab-Timestamp"] + "." + options.body)
          .digest("hex"),
      );
      events.push(JSON.parse(options.body));
      return new Response(null, { status: response });
    }
    if (new URL(url).pathname.endsWith("/lids")) {
      const offset = Number(new URL(url).searchParams.get("offset"));
      offsets.push(offset);
      return Response.json(
        offset < 10000
          ? Array(1000).fill({ lid: "987654321@lid", pn: "898989898@c.us" })
          : [{ lid: "111111111@lid", pn: "123456789@c.us" }],
      );
    }
    if (new URL(url).pathname === "/api/sendText") {
      attempts++;
      if (fail) throw Error("lost");
      return Response.json({ id: "test" });
    }
    return Response.json(session);
  };
  const hours = JSON.stringify({
    zone: "UTC",
    start: 10,
    end: 18,
    weekdays: true,
  });
  assert.equal(
    store.withinSchedule(hours, Date.parse("2026-12-18T17:59Z")),
    true,
  );
  assert.equal(
    store.withinSchedule(hours, Date.parse("2026-12-18T18:00Z")),
    false,
  );
  assert.equal(
    store.withinSchedule(hours, Date.parse("2026-12-19T13:00Z")),
    false,
  );
  const created = await createApp({
    name: "test",
    callback,
    commands: ["JOIN *", "STOP"],
    perMinute: 5,
  });
  const app = store.liveApp(created.id);
  const other = store.liveApp(
    (
      await createApp({
        name: "other",
        commands: [],
        callback: "",
        perMinute: 1,
      })
    ).id,
  );
  const data = { type: "text", to: "+123456789", text: "test" };
  const send = (key, token = created.key, text = "test") => {
    const body = JSON.stringify({ ...data, text });
    return POST(
      new Request("https://test/api/v1/whatsapp/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "Content-Length": String(body.length),
          "Idempotency-Key": key,
        },
        body,
      }),
    );
  };
  assert.equal((await send("message1", "wrong")).status, 401);
  const first = await (await send("message1")).json();
  assert.equal(first.status, "queued");
  assert.deepEqual(await (await send("message1")).json(), first);
  const collision = await send("message1", created.key, "different");
  assert.equal(collision.status, 409);
  const conflict = (await collision.json()).error;
  assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.details.receiptId, first.id);
  assert.throws(() => store.getMessage(other, first.id));
  assert.equal(
    store.routeCommand(account, "123456789@c.us", {
      id: "0",
      body: "private chat",
      timestamp: Date.now() / 1000,
    }),
    false,
  );
  assert.equal(
    store.routeCommand(account, "123456789@c.us", {
      id: "literal",
      body: "JOIN *",
      timestamp: Date.now() / 1000,
    }),
    false,
  );
  await t.test(
    "unsupported direct senders cannot block delivery or leak a reserved code into an automation",
    () => {
      for (const chat of [
        "12345@c.us",
        "0123456789@c.us",
        "1234567890123456@c.us",
      ]) {
        assert.equal(
          store.routeCommand(account, chat, {
            id: chat,
            body: "JOIN abc123",
            timestamp: Date.now() / 1000,
          }),
          true,
        );
      }
      assert.equal(
        db
          .prepare("SELECT count(*) n FROM whatsapp_jobs WHERE kind='inbound'")
          .get().n,
        0,
      );
    },
  );
  const incoming = JSON.stringify({
    event: "message.any",
    session: "default",
    engine: "GOWS",
    me: session.me,
    payload: {
      id: "01",
      from: "123456789@c.us",
      timestamp: Math.floor(Date.now() / 1000),
      body: "JOIN abc123",
      fromMe: false,
    },
  });
  for (let n = 0; n < 2; n++) {
    const request = new Request("https://test/events", {
      method: "POST",
      headers: {
        "X-Webhook-Hmac-Algorithm": "sha512",
        "X-Webhook-Hmac": createHmac("sha512", await wa.whatsappWebhookKey())
          .update(incoming)
          .digest("hex"),
      },
      body: incoming,
    });
    assert.equal((await receiveWhatsAppWebhook(request)).accepted, true);
  }
  await tick();
  assert.equal(events[0].from, data.to);
  assert.equal(attempts, 0);
  await tick();
  assert.equal(store.getMessage(app, first.id).status, "sent");
  assert.equal(attempts, 1);
  await t.test(
    "delayed commands resolve past page ten before sending, and require inbound acknowledgement",
    async () => {
      const sent = Math.floor(Date.now() / 1000) - 25 * 3600;
      const message = { id: "delayed", body: "stop", timestamp: sent };
      assert.equal(
        store.routeCommand(account, "111111111@lid", message),
        false,
      );
      db.prepare("UPDATE whatsapp_apps SET created=? WHERE id=?").run(
        (sent - 1) * 1000,
        app.id,
      );
      assert.equal(store.routeCommand(account, "111111111@lid", message), true);
      const held = await (await send("message-held")).json();
      response = 410;
      for (let i = 0; i < 11; i++) await tick();
      assert.deepEqual(
        offsets,
        Array.from({ length: 11 }, (_, i) => i * 1000),
      );
      const received = events.at(-1);
      assert.equal(received.from, data.to);
      assert.equal(received.text, "stop");
      assert.equal(received.sentAt, sent * 1000);
      assert.equal(store.getMessage(app, held.id).status, "queued");
      assert.equal(await tick(), false);
      db.prepare("UPDATE whatsapp_jobs SET due=0 WHERE id=?").run(received.id);
      response = 204;
      await tick();
      assert.deepEqual(events.at(-1), received);
      response = 410;
      await tick();
      assert.equal(store.getMessage(app, held.id).status, "cancelled");
      assert.equal(attempts, 1);
    },
  );
  await t.test(
    "generic deletion cannot bypass WhatsApp unlink and key revocation",
    async () => {
      const { DELETE } = await import("../app/api/integrations/[id]/route.ts");
      const { integrationRepository } =
        await import("../lib/repositories/integration-repository.ts");
      const linked = integrationRepository.getIntegration("whatsapp");
      const result = await DELETE(
        new Request("https://test/api/integrations/" + linked.id, {
          method: "DELETE",
          body: JSON.stringify({ expectedVersion: linked.version }),
        }),
        { params: Promise.resolve({ id: linked.id }) },
      );
      assert.equal(result.status, 400);
      assert.match((await result.json()).error.message, /Unlink/);
      assert.equal(
        integrationRepository.getIntegration("whatsapp").id,
        linked.id,
      );
    },
  );
  await t.test(
    "pending commands survive expiry and do not starve unrelated applications",
    async () => {
      const realClock = Date.now;
      let now = realClock() + 120000;
      Date.now = () => now;
      try {
        const queuedElsewhere = store.queueMessage(other, "unrelated", data);
        now += 10;
        const incoming = {
          id: "long-outage",
          body: "STOP",
          timestamp: Math.floor(now / 1000),
        };
        assert.equal(
          store.routeCommand(account, "123456789@c.us", incoming),
          true,
        );
        const fair = store.claimJob();
        assert.equal(fair.id, queuedElsewhere.id);
        store.finishJob(fair, "cancelled");
        response = 503;
        await tick();
        const received = events.at(-1);
        const start = now;
        for (const days of [8, 31]) {
          now = start + days * 86400000;
          const held = await (await send("held-outage-" + days)).json();
          await tick();
          assert.equal(events.at(-1).id, received.id);
          assert.equal(store.getMessage(app, held.id).status, "queued");
          assert.equal(await tick(), false);
        }
        response = 204;
        now += 61000;
        await tick();
        assert.equal(events.at(-1).id, received.id);
        response = 410;
        await tick();
        assert.equal(attempts, 1);
      } finally {
        Date.now = realClock;
      }
    },
  );
  response = 410;
  const cancel = await (await send("message2")).json();
  await tick();
  assert.equal(store.getMessage(app, cancel.id).status, "cancelled");
  assert.equal(attempts, 1);
  response = 204;
  fail = true;
  const uncertain = await (await send("message3")).json();
  await tick();
  await tick();
  assert.equal(store.getMessage(app, uncertain.id).status, "uncertain");
  assert.equal(attempts, 2);
  const queued = await (await send("message4")).json();
  store.revokeApp(created.id);
  await tick();
  assert.equal(store.getMessage(app, queued.id).status, "cancelled");
  assert.equal((await send("message5")).status, 401);
  store.queueMessage(other, "message6", data);
  assert.throws(() => store.queueMessage(other, "message7", data), /limit/);
  wa.syncWhatsAppAccount({ status: "WORKING", me: { id: "99887766@c.us" } });
  await tick();
  assert.equal(attempts, 2);
});
