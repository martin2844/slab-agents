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
    { handleCustomHttpMcpRequest },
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
    import("../lib/integrations/mcp-server.ts"),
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
  const lookups = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    if (
      new URL(url).hostname === "support.example.test" &&
      init.method !== "HEAD"
    ) {
      lookups.push({
        method: init.method,
        route,
        body: init.body && JSON.parse(init.body),
        auth: init.headers?.Authorization,
      });
      return Response.json({ status: "found" });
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
    "blocked phrases are rejected and the handoff message pauses this chat",
    async () => {
      const stored = JSON.parse(
        db
          .prepare("select whatsapp_config_json from automations where id=?")
          .get(automation.id).whatsapp_config_json,
      );
      const handoffMessage = "Paso tu caso a una persona del equipo.";
      db.prepare(
        "update automations set whatsapp_config_json=? where id=?",
      ).run(
        JSON.stringify({
          ...stored,
          handoffMessage,
          blockedReplyPhrases: ["devoluci", "reembols"],
        }),
        automation.id,
      );
      try {
        const run = turn();
        const sentBefore = sent.length;
        const offer = await mcp(run, {
          account,
          chatId,
          text: "Ahora te hacemos la DEVOLUCIÓN del dinero.",
        });
        assert.equal(offer.isError, true);
        assert.match(
          offer.content[0].text,
          /blocked replies containing \\?"devoluci/,
        );
        assert.equal(sent.length, sentBefore);
        const handoff = await mcp(run, {
          account,
          chatId,
          text: handoffMessage,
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
        finish(run);
      } finally {
        db.prepare(
          "update automations set whatsapp_config_json=? where id=?",
        ).run(JSON.stringify(stored), automation.id);
        turns.setPaused(automation.id, chatId, false);
      }
    },
  );
  await t.test(
    "custom HTTP POST lookups receive a Slab-bound conversation reference",
    async () => {
      const secret = "support-lookup-secret-0123456789";
      const lookup = await service.saveCustomHttpIntegration({
        name: "Support lookup",
        baseUrl: "https://support.example.test",
        authType: "bearer",
        secret,
        permissions: { [agent.id]: ["support_lookup__find_order"] },
        operations: [
          {
            key: "find_order",
            name: "Find order",
            method: "POST",
            readOnly: true,
            path: "/lookup",
            parameters: [
              {
                name: "chat",
                location: "body",
                type: "string",
                required: true,
                source: "conversation_ref",
              },
              {
                name: "email",
                location: "body",
                type: "string",
                required: false,
              },
            ],
          },
        ],
      });
      assert.equal(lookup.tools[0].readOnly, true);
      await assert.rejects(
        service.saveCustomHttpIntegration({
          name: "Broken",
          baseUrl: "https://support.example.test",
          authType: "none",
          permissions: {},
          operations: [
            {
              key: "x",
              name: "X",
              method: "GET",
              path: "/x",
              parameters: [{ name: "b", location: "body", type: "string" }],
            },
          ],
        }),
        /POST/,
      );
      const run = turn();
      const server = service
        .getAgentCustomIntegrationsMcp(agent.id, run.id)
        .find(({ server }) => server.url.includes(lookup.id))?.server;
      assert.ok(server, JSON.stringify(lookup));
      const call = async (args) =>
        (
          await (
            await handleCustomHttpMcpRequest(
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
                  params: {
                    name: "support_lookup__find_order",
                    arguments: args,
                  },
                }),
              }),
              lookup.id,
              run.id,
            )
          ).json()
        ).result;
      // The model cannot choose another conversation's reference.
      const result = await call({ email: "a@example.com", chat: "forged" });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.equal(lookups.length, 1);
      const { createHmac } = await import("node:crypto");
      assert.deepEqual(lookups[0], {
        method: "POST",
        route: "/lookup",
        body: {
          email: "a@example.com",
          chat: createHmac("sha256", secret)
            .update(JSON.stringify([automation.id, account, chatId]))
            .digest("hex"),
        },
        auth: `Bearer ${secret}`,
      });
      finish(run);
    },
  );
});
