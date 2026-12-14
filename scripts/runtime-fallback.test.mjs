import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import knexFactory from "knex";

const migrationDirectory = path.resolve("db/migrations");
register("./test-alias-loader.mjs", import.meta.url);

function scripted(input, events) {
  return {
    resumed: false,
    runnerStatus: "running",
    contextProfile: null,
    capabilitySnapshot: null,
    events: (async function* () {
      let id = 0;
      for (const [type, data] of events) {
        id += 1;
        yield {
          id,
          type,
          runId: input.runId,
          timestamp: new Date().toISOString(),
          data,
        };
      }
    })(),
  };
}

const usageLimit = [
  "run.failed",
  {
    error: {
      code: "RUNTIME_USAGE_LIMIT_EXCEEDED",
      message: "The runtime account has reached its usage limit.",
    },
  },
];

test("a provider failure moves the run to the next fallback runtime", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "slab-fallback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, "workspace.db");
  const migrations = knexFactory({
    client: "better-sqlite3",
    connection: { filename },
    useNullAsDefault: true,
    migrations: { directory: migrationDirectory, loadExtensions: [".cjs"] },
  });
  await migrations.migrate.latest();
  await migrations.destroy();

  process.env.SLAB_WORKSPACE_DB = filename;
  const [
    { agentRepository },
    { conversationRepository },
    { runRepository },
    { createRunExecution, executeRun },
    runtimeConfig,
    { setSetting },
  ] = await Promise.all([
    import("../lib/repositories/agent-repository.ts"),
    import("../lib/repositories/conversation-repository.ts"),
    import("../lib/repositories/run-repository.ts"),
    import("../lib/run-service.ts"),
    import("../lib/runtime-config.ts"),
    import("../lib/settings.ts"),
  ]);

  runtimeConfig.saveRuntimeConfiguration({
    runtimeId: "claude",
    apiKey: "sk-ant-fallback-test-key-0000000000",
    enabled: true,
  });
  // OpenRouter is listed first but disabled, so it is skipped.
  setSetting("runtime_fallback_order", "openrouter,codex,claude");

  const agent = agentRepository.createAgent({
    name: "Fallback Agent",
    slug: "fallback-agent",
    role: "Support",
    instructions: "Answer customers.",
    model: "gpt-5",
    enabled: true,
    fullAccess: false,
  });

  // 1. Codex hits its usage limit before any tool: the run continues on Claude.
  const thread = conversationRepository.createThread(agent.id, "Fallback");
  const run = createRunExecution({
    agentId: agent.id,
    threadId: thread.id,
    trigger: "chat",
    mode: "chat",
    prompt: "Hola",
  });
  const starts = [];
  const startRunner = async (input) => {
    starts.push(input);
    if (starts.length === 1) return scripted(input, [usageLimit]);
    return scripted(input, [
      ["assistant.completed", { message: "Respondido por Claude." }],
      ["run.completed", { runtimeThreadId: "claude-thread" }],
    ]);
  };
  const browser = [];
  for await (const event of executeRun({ runId: run.id }, { startRunner })) {
    browser.push(event);
  }
  assert.equal(starts.length, 2);
  assert.equal(starts[0].agent.runtime, "codex");
  assert.equal(starts[1].agent.runtime, "claude");
  assert.equal(starts[1].agent.model, "default");
  assert.equal(starts[1].agent.reasoningEffort, "default");
  assert.equal(starts[1].thread.runtimeThreadId, null);
  assert.equal(starts[1].runId, `${run.id}-fallback-1`);
  const finished = runRepository.getRun(run.id);
  assert.equal(finished.status, "completed");
  assert.equal(finished.runtime, "claude");
  const fallbackEvents = runRepository
    .listRunEvents(run.id)
    .filter(({ type }) => type === "runtime_fallback");
  assert.equal(fallbackEvents.length, 1);
  assert.equal(fallbackEvents[0].payload.fromRuntime, "codex");
  assert.equal(fallbackEvents[0].payload.toRuntime, "claude");
  assert.equal(
    fallbackEvents[0].payload.failureCode,
    "RUNTIME_USAGE_LIMIT_EXCEEDED",
  );
  assert.ok(browser.some(({ type }) => type === "runtime_fallback"));

  // 2. A failure after the agent used a tool never falls back.
  const toolThread = conversationRepository.createThread(agent.id, "Tools");
  const toolRun = createRunExecution({
    agentId: agent.id,
    threadId: toolThread.id,
    trigger: "chat",
    mode: "chat",
    prompt: "Send the reply",
  });
  const toolStarts = [];
  for await (const event of executeRun(
    { runId: toolRun.id },
    {
      startRunner: async (input) => {
        toolStarts.push(input);
        return scripted(input, [
          ["tool.started", { server: "whatsapp", tool: "send_message" }],
          usageLimit,
        ]);
      },
    },
  )) {
    void event;
  }
  assert.equal(toolStarts.length, 1);
  assert.equal(runRepository.getRun(toolRun.id).status, "failed");
  assert.equal(runRepository.getRun(toolRun.id).runtime, "codex");

  // 3. Every fallback runtime failing ends the run once the order is exhausted.
  const exhaustedThread = conversationRepository.createThread(agent.id, "All");
  const exhaustedRun = createRunExecution({
    agentId: agent.id,
    threadId: exhaustedThread.id,
    trigger: "chat",
    mode: "chat",
    prompt: "Hola",
  });
  const exhaustedStarts = [];
  for await (const event of executeRun(
    { runId: exhaustedRun.id },
    {
      startRunner: async (input) => {
        exhaustedStarts.push(input);
        return scripted(input, [usageLimit]);
      },
    },
  )) {
    void event;
  }
  assert.deepEqual(
    exhaustedStarts.map(({ agent }) => agent.runtime),
    ["codex", "claude"],
  );
  assert.equal(runRepository.getRun(exhaustedRun.id).status, "failed");

  // 4. A non-provider failure (the run itself) does not fall back.
  const badThread = conversationRepository.createThread(agent.id, "Bad");
  const badRun = createRunExecution({
    agentId: agent.id,
    threadId: badThread.id,
    trigger: "chat",
    mode: "chat",
    prompt: "Hola",
  });
  const badStarts = [];
  for await (const event of executeRun(
    { runId: badRun.id },
    {
      startRunner: async (input) => {
        badStarts.push(input);
        return scripted(input, [
          [
            "run.failed",
            { error: { code: "RUN_TIME_LIMIT", message: "Too long." } },
          ],
        ]);
      },
    },
  )) {
    void event;
  }
  assert.equal(badStarts.length, 1);
  assert.equal(runRepository.getRun(badRun.id).status, "failed");
});
