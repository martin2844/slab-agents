import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import knexFactory from "knex";
register("./test-alias-loader.mjs", import.meta.url);

const png = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

test("WhatsApp agents attach only owner reference images", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "slab-whatsapp-images-"));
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
  const [
    { agentRepository },
    { runRepository },
    { automationRepository },
    { whatsappAutomationRepository: turns },
    whatsapp,
    { whatsappAutomationSchema },
    images,
    service,
    { handleWhatsAppMcpRequest },
    { assertWhatsAppSendApproved },
    { presentApproval },
    { approvalRepository },
    { db },
  ] = await Promise.all([
    import("../lib/repositories/agent-repository.ts"),
    import("../lib/repositories/run-repository.ts"),
    import("../lib/repositories/automation-repository.ts"),
    import("../lib/repositories/whatsapp-automation-repository.ts"),
    import("../lib/integrations/whatsapp.ts"),
    import("../lib/whatsapp-automation.ts"),
    import("../lib/whatsapp-reference-images.ts"),
    import("../lib/integrations/service.ts"),
    import("../lib/integrations/whatsapp-mcp.ts"),
    import("../lib/whatsapp-reply-policy.ts"),
    import("../lib/approval-presentation.ts"),
    import("../lib/repositories/approval-repository.ts"),
    import("../lib/db/database.ts"),
  ]);
  const account = "34600000000@c.us",
    chatId = "34611111111@c.us";
  const agent = agentRepository.createAgent({
    name: "Image assistant",
    slug: "image-assistant",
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
  const makeAutomation = (name, chatIds) =>
    automationRepository.updateAutomation(
      automationRepository.createAutomation({
        name,
        agentId: agent.id,
        triggerType: "whatsapp",
        cronExpression: null,
        emailAccountId: null,
        prompt: "Answer customers.",
        mode: "task",
        enabled: false,
        lifecycleStatus: "draft",
        whatsapp: whatsappAutomationSchema.parse({ account, chatIds }),
      }).id,
      { enabled: true },
    );
  const automation = makeAutomation("Replies", [chatId]);
  const other = makeAutomation("Other replies", ["34622222222@c.us"]);

  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    if (route === "/api/support/whatsapp") {
      const payload = JSON.parse(init.body);
      assert.deepEqual(Object.keys(payload).sort(), ["chat", "plate"]);
      assert.equal(payload.plate, "AB123CD");
      assert.match(payload.chat, /^[a-f0-9]{64}$/);
      return Response.json({
        status: "found",
        purchasedAt: "2026-12-01",
        report: "available",
        domain: "not_included",
      });
    }
    if (route === "/api/sessions/default")
      return Response.json({ status: "WORKING", me: { id: account } });
    if (route === "/api/sendImage" || route === "/api/sendText") {
      sent.push({ route, body: JSON.parse(init.body) });
      return Response.json({ id: `sent-${sent.length}` });
    }
    return Response.json([]);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  async function mcp(run, args, tool = "whatsapp_send_text") {
    const server = service.getAgentCustomIntegrationsMcp(agent.id, run.id)[0]
      .server;
    const response = await handleWhatsAppMcpRequest(
      new Request(server.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${server.credentials.bearerToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
      }),
      integration.id,
      run.id,
    );
    return (await response.json()).result;
  }
  let sequence = 0;
  function turn() {
    const at = Date.now() + 2000;
    turns.ingest(
      {
        account,
        chatId,
        id: `incoming-${++sequence}`,
        text: "¿Dónde cambio mi email?",
        timestampMs: Math.floor(at / 1000) * 1000,
        fromMe: false,
        source: "app",
      },
      new Date(at),
    );
    const [run] = turns.claimDue(
      (automation, threadId) =>
        runRepository.createRun({
          agentId: agent.id,
          threadId,
          automationId: automation.id,
          trigger: "whatsapp",
          mode: "chat",
          runInstructions: "Test",
        }),
      new Date(at + 60_000),
    );
    runRepository.updateRun(run.id, "running");
    return run;
  }
  const finish = (run) => {
    runRepository.updateRun(run.id, "completed");
    turns.reconcile();
  };

  let settingsImage, foreign;
  await t.test("uploads are validated by content, size and count", () => {
    assert.throws(
      () =>
        images.createWhatsAppReferenceImage(automation.id, {
          name: "Fake",
          whenToUse: "When someone asks how to change their email.",
          dataBase64: Buffer.from("<svg/>").toString("base64"),
        }),
      /PNG, JPEG or WebP/,
    );
    assert.throws(
      () =>
        images.createWhatsAppReferenceImage(automation.id, {
          name: "Too short",
          whenToUse: "owner",
          dataBase64: png.toString("base64"),
        }),
      /at least 10/,
    );
    settingsImage = images.createWhatsAppReferenceImage(automation.id, {
      name: "Settings page",
      whenToUse: "When someone asks how to change their email.",
      dataBase64: png.toString("base64"),
    });
    assert.equal(settingsImage.mimetype, "image/png");
    foreign = images.createWhatsAppReferenceImage(other.id, {
      name: "Other",
      whenToUse: "Only for the other automation.",
      dataBase64: png.toString("base64"),
    });
    const text = images.whatsappReferenceImageInstructions(automation.id);
    assert.match(text, new RegExp(settingsImage.id));
    assert.doesNotMatch(text, new RegExp(foreign.id));
    assert.equal(images.whatsappReferenceImageInstructions("missing"), "");
  });

  await t.test(
    "a reply with imageId goes out as one image with the text as caption",
    async () => {
      const run = turn();
      const result = await mcp(run, {
        account,
        chatId,
        text: "Lo cambiás en Ajustes > Cuenta.",
        imageId: settingsImage.id,
      });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.equal(sent.length, 1);
      assert.equal(sent[0].route, "/api/sendImage");
      assert.equal(sent[0].body.caption, "Lo cambiás en Ajustes > Cuenta.");
      assert.equal(sent[0].body.chatId, chatId);
      assert.equal(sent[0].body.file.mimetype, "image/png");
      assert.deepEqual(Buffer.from(sent[0].body.file.data, "base64"), png);
      assert.equal(
        db
          .prepare("SELECT status FROM whatsapp_reply_receipts WHERE run_id=?")
          .get(run.id).status,
        "sent",
      );
      finish(run);
    },
  );

  await t.test(
    "images from another automation or unknown ids are refused",
    async () => {
      const run = turn();
      for (const imageId of [
        foreign.id,
        "00000000-0000-4000-8000-000000000000",
      ]) {
        const result = await mcp(run, {
          account,
          chatId,
          text: "Mirá esto.",
          imageId,
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /Unknown imageId/);
      }
      assert.equal(sent.length, 1);
      finish(run);
    },
  );

  await t.test("approvals bind the attached image", () => {
    const run = turn();
    const presented = presentApproval({
      server: "whatsapp_x",
      tool: "whatsapp_send_text",
      toolArguments: {
        account,
        chatId,
        text: "Hola",
        imageId: settingsImage.id,
      },
    });
    assert.equal(presented.details.whatsappAction.imageId, settingsImage.id);
    approvalRepository.create(run.id, "runner-1", "Send", presented.details);
    db.prepare("UPDATE approvals SET status='approved' WHERE run_id=?").run(
      run.id,
    );
    assertWhatsAppSendApproved(run.id, "whatsapp_x", {
      account,
      chatId,
      text: "Hola",
      imageId: settingsImage.id,
    });
    for (const imageId of [undefined, foreign.id])
      assert.throws(
        () =>
          assertWhatsAppSendApproved(run.id, "whatsapp_x", {
            account,
            chatId,
            text: "Hola",
            imageId,
          }),
        /needs your approval/,
      );
    finish(run);
  });

  await t.test(
    "verified purchase attaches checkout image; handoff pauses this chat",
    async () => {
      process.env.CLASIFICAR_SUPPORT_AUTOMATION_ID = automation.id;
      process.env.CLASIFICAR_SUPPORT_IMAGE_ID = settingsImage.id;
      process.env.CLASIFICAR_WHATSAPP_SUPPORT_SECRET = "x".repeat(32);
      try {
        const run = turn();
        const wrong = await mcp(
          run,
          { chatId: "34622222222@c.us", purchaseSupport: { plate: "AB123CD" } },
          "whatsapp_get_messages",
        );
        assert.equal(wrong.isError, true);
        const sentBefore = sent.length;
        const obsolete = await mcp(run, {
          account,
          chatId,
          text: "Ingresá a https://clasific.ar/account/soporte",
        });
        assert.equal(obsolete.isError, true);
        assert.equal(sent.length, sentBefore);
        const lookup = await mcp(
          run,
          { chatId, purchaseSupport: { plate: "AB123CD" } },
          "whatsapp_get_messages",
        );
        assert.equal(
          JSON.parse(lookup.content[0].text).imageId,
          settingsImage.id,
        );
        const { encryptLocalSecret } = await import("../lib/secrets.ts");
        const { settingsRepository } =
          await import("../lib/repositories/settings-repository.ts");
        settingsRepository.set(
          "clasificar_whatsapp_support",
          encryptLocalSecret(
            JSON.stringify({
              automationId: automation.id,
              imageId: settingsImage.id,
              secret: process.env.CLASIFICAR_WHATSAPP_SUPPORT_SECRET,
            }),
          ),
        );
        delete process.env.CLASIFICAR_SUPPORT_AUTOMATION_ID;
        delete process.env.CLASIFICAR_SUPPORT_IMAGE_ID;
        delete process.env.CLASIFICAR_WHATSAPP_SUPPORT_SECRET;
        const reply = await mcp(run, {
          account,
          chatId,
          text: "Te muestro dónde se agrega el informe de dominio.",
        });
        assert.equal(reply.isError, undefined, JSON.stringify(reply));
        assert.equal(sent.at(-1).route, "/api/sendImage");
        finish(run);
        const next = turn();
        const offer = await mcp(next, {
          account,
          chatId,
          text: "Ahora te devolvemos el dinero.",
        });
        assert.equal(offer.isError, true);
        const { supportHandoff } =
          await import("../lib/integrations/clasificar-support.ts");
        const handoff = await mcp(next, {
          account,
          chatId,
          text: supportHandoff,
        });
        assert.equal(handoff.isError, undefined, JSON.stringify(handoff));
        assert.equal(
          db
            .prepare(
              "select paused from whatsapp_conversations where account=? and chat_id=?",
            )
            .get(account, chatId).paused,
          1,
        );
        finish(next);
      } finally {
        db.prepare(
          "DELETE FROM settings WHERE key='clasificar_whatsapp_support'",
        ).run();
        delete process.env.CLASIFICAR_SUPPORT_AUTOMATION_ID;
        delete process.env.CLASIFICAR_SUPPORT_IMAGE_ID;
        delete process.env.CLASIFICAR_WHATSAPP_SUPPORT_SECRET;
      }
    },
  );
});
