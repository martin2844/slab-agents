import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import { createHmac } from "node:crypto";
import knexFactory from "knex";
register("./test-alias-loader.mjs", import.meta.url);

test("received voice notes and images reach the agent as text", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "slab-whatsapp-media-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, "workspace.db");
  const migrations = knexFactory({
    client: "better-sqlite3",
    connection: { filename },
    useNullAsDefault: true,
    migrations: {
      directory: path.resolve("db/migrations"),
      loadExtensions: [".cjs"],
    },
  });
  await migrations.migrate.latest();
  await migrations.destroy();
  process.env.SLAB_WORKSPACE_DB = filename;
  process.env.SLAB_WAHA_API_KEY_FILE = path.join(directory, "waha-key");
  await writeFile(process.env.SLAB_WAHA_API_KEY_FILE, "private-waha-key");
  process.env.SLAB_OPENAI_API_KEY_FILE = path.join(directory, "openai-key");
  await writeFile(process.env.SLAB_OPENAI_API_KEY_FILE, "sk-test\n");
  const [
    { agentRepository },
    { runRepository },
    { automationRepository },
    { whatsappAutomationRepository: turns },
    whatsapp,
    webhook,
    { whatsappAutomationSchema },
    media,
    { db },
  ] = await Promise.all([
    import("../lib/repositories/agent-repository.ts"),
    import("../lib/repositories/run-repository.ts"),
    import("../lib/repositories/automation-repository.ts"),
    import("../lib/repositories/whatsapp-automation-repository.ts"),
    import("../lib/integrations/whatsapp.ts"),
    import("../lib/whatsapp-webhook.ts"),
    import("../lib/whatsapp-automation.ts"),
    import("../lib/whatsapp-media.ts"),
    import("../lib/db/database.ts"),
  ]);
  const account = "34600000000@c.us",
    chatId = "34611111111@c.us";
  const agent = agentRepository.createAgent({
    name: "Media assistant",
    slug: "media-assistant",
    role: "Assistant",
    instructions: "Answer customers.",
    runtime: "codex",
    model: "default",
    enabled: true,
    fullAccess: false,
  });
  let integration = whatsapp.syncWhatsAppAccount({
    status: "WORKING",
    me: { id: account },
  });
  integration = whatsapp.setWhatsAppAccess({
    agentId: agent.id,
    read: true,
    write: "approval_required",
    expectedVersion: integration.version,
  });
  let automation = automationRepository.createAutomation({
    name: "WhatsApp replies",
    agentId: agent.id,
    triggerType: "whatsapp",
    cronExpression: null,
    emailAccountId: null,
    prompt: "Answer customers.",
    mode: "task",
    enabled: false,
    lifecycleStatus: "draft",
    whatsapp: whatsappAutomationSchema.parse({ account, chatIds: [chatId] }),
  });
  automation = automationRepository.updateAutomation(automation.id, {
    enabled: true,
  });

  const wahaMessages = new Map();
  const openaiCalls = [];
  let failTranscription = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(url);
    if (target.hostname === "api.openai.com") {
      assert.equal(init.headers.Authorization, "Bearer sk-test");
      openaiCalls.push(target.pathname);
      if (target.pathname === "/v1/audio/transcriptions") {
        if (failTranscription) return Response.json({}, { status: 500 });
        assert.equal(init.body.get("file").type, "audio/ogg");
        return Response.json({ text: "Quiero el plan anual." });
      }
      const body = JSON.parse(init.body);
      assert.match(
        body.input[0].content[0].image_url,
        /^data:image\/jpeg;base64,/,
      );
      return Response.json({
        output: [
          { type: "reasoning" },
          {
            type: "message",
            content: [
              { type: "output_text", text: "Bank transfer receipt for $120." },
            ],
          },
        ],
      });
    }
    assert.equal(init.headers["X-Api-Key"], "private-waha-key");
    if (target.pathname.startsWith("/api/files/default/"))
      return new Response(Buffer.from("binary-media"));
    const id = decodeURIComponent(target.pathname.split("/").at(-1));
    assert.equal(target.searchParams.get("downloadMedia"), "true");
    return Response.json(wahaMessages.get(id));
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });

  const key = await whatsapp.whatsappWebhookKey();
  let sequence = 0;
  const receive = (payload) => {
    const body = JSON.stringify({
      event: "message.any",
      engine: "GOWS",
      session: "default",
      me: { id: account },
      payload: {
        id: `media-${++sequence}`,
        from: chatId,
        to: null,
        fromMe: false,
        source: "app",
        timestamp: Math.floor((Date.now() + 1000) / 1000),
        ...payload,
      },
    });
    return webhook.receiveWhatsAppWebhook(
      new Request("http://slab.test/events", {
        method: "POST",
        headers: {
          "x-webhook-hmac-algorithm": "sha512",
          "x-webhook-hmac": createHmac("sha512", key)
            .update(body)
            .digest("hex"),
        },
        body,
      }),
    );
  };
  const claimed = [];
  const create = (automation, threadId, messages) => {
    claimed.push(messages);
    return runRepository.createRun({
      agentId: agent.id,
      threadId,
      automationId: automation.id,
      trigger: "whatsapp",
      mode: "chat",
      runInstructions: "Test",
    });
  };
  const later = (ms) => new Date(Date.now() + ms);

  await t.test(
    "voice note and captioned image are transcribed/described before the turn",
    async () => {
      wahaMessages.set("media-1", {
        hasMedia: true,
        body: null,
        media: {
          url: "http://localhost:3000/api/files/default/AAA.oga",
          mimetype: "audio/ogg; codecs=opus",
        },
      });
      wahaMessages.set("media-2", {
        hasMedia: true,
        body: "este es el comprobante",
        media: {
          url: "http://localhost:3000/api/files/default/BBB.jpeg",
          mimetype: "image/jpeg",
        },
      });
      assert.deepEqual(await receive({ hasMedia: true }), { accepted: true });
      assert.deepEqual(
        await receive({ hasMedia: true, body: "este es el comprobante" }),
        { accepted: true },
      );
      // Quiet time has passed, but the turn waits for pending media.
      assert.equal(turns.claimDue(create, later(20_000)).length, 0);
      await media.processPendingWhatsAppMedia();
      // Both APIs must be called; attachment processing order is not guaranteed.
      assert.deepEqual([...openaiCalls].sort(), [
        "/v1/audio/transcriptions",
        "/v1/responses",
      ]);
      const [run] = turns.claimDue(create, later(20_000));
      assert.ok(run);
      const [voice, image] = claimed.at(-1);
      assert.match(
        voice.body,
        /Voice note .*transcribed.*: Quiero el plan anual\./,
      );
      assert.match(
        image.body,
        /Image from the contact.*: Bank transfer receipt for \$120\./,
      );
      assert.match(
        image.body,
        /Caption written by the contact: este es el comprobante/,
      );
      assert.deepEqual(
        turns.storedMessages(account, chatId).map((item) => item.hasMedia),
        [true, true],
      );
      runRepository.updateRun(run.id, "completed");
      turns.reconcile();
    },
  );

  await t.test(
    "failed media falls back to the placeholder after retries; turns never wait forever",
    async () => {
      failTranscription = true;
      wahaMessages.set("media-3", {
        hasMedia: true,
        media: {
          url: "http://localhost:3000/api/files/default/CCC.oga",
          mimetype: "audio/ogg",
        },
      });
      await receive({ hasMedia: true });
      // The bounded wait lets the turn run even while media is pending.
      assert.equal(turns.claimDue(create, later(20_000)).length, 0);
      let clock = Date.now();
      for (let attempt = 0; attempt < 3; attempt++) {
        await media.processPendingWhatsAppMedia(() => clock);
        clock += 60_000;
      }
      assert.equal(turns.pendingMedia().length, 0);
      const [run] = turns.claimDue(create, later(20_000));
      assert.ok(run);
      assert.match(claimed.at(-1)[0].body, /contents are unavailable/);
      runRepository.updateRun(run.id, "completed");
      turns.reconcile();
      failTranscription = false;
    },
  );

  await t.test(
    "pending media does not block the turn past the wait limit",
    async () => {
      wahaMessages.set("media-4", { hasMedia: true, media: null });
      await receive({ hasMedia: true });
      assert.equal(turns.claimDue(create, later(20_000)).length, 0);
      const [run] = turns.claimDue(create, later(200_000));
      assert.ok(run);
      runRepository.updateRun(run.id, "completed");
      turns.reconcile();
    },
  );

  await t.test("media URLs outside WAHA's file store are refused", async () => {
    await assert.rejects(
      whatsapp.wahaDownload("http://evil.test/etc/passwd", 100),
      /Unexpected media URL/,
    );
  });
});
