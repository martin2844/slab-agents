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
  assert.equal((await send("message1", created.key, "different")).status, 409);
  assert.throws(() => store.getMessage(other, first.id));
  assert.equal(
    store.routeCommand(account, "123456789@c.us", {
      id: "0",
      body: "private chat",
      timestamp: Date.now() / 1000,
    }),
    false,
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
