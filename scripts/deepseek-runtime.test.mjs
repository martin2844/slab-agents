import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import knexFactory from "knex";

const migrationDirectory = path.resolve("db/migrations");
register("./test-alias-loader.mjs", import.meta.url);

test("DeepSeek is a configurable API-key runtime with fixed endpoint discovery", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "slab-deepseek-"));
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
  const [runtimeConfig, runtimeService, pricing, fallback, { setSetting }] =
    await Promise.all([
      import("../lib/runtime-config.ts"),
      import("../lib/runtime-service.ts"),
      import("../lib/default-model-pricing.ts"),
      import("../lib/runtime-fallback.ts"),
      import("../lib/settings.ts"),
    ]);

  assert.ok(runtimeConfig.runtimeIds.includes("deepseek"));
  const initial = runtimeConfig.getRuntimeConfig("deepseek");
  assert.equal(initial.enabled, false);
  assert.equal(initial.authMode, "api_key");
  assert.equal(initial.defaultModel, "deepseek-flash");
  assert.equal(initial.baseUrl, "https://api.deepseek.com");

  assert.throws(
    () =>
      runtimeConfig.saveRuntimeConfiguration({
        runtimeId: "deepseek",
        enabled: true,
      }),
    /Configure a DeepSeek API key before enabling DeepSeek\./,
  );

  const rawKey = "sk-deepseek-test-key-should-never-leak";
  runtimeConfig.saveRuntimeConfiguration({
    runtimeId: "deepseek",
    apiKey: rawKey,
    enabled: true,
  });

  const requests = [];
  await runtimeService.testRuntime("deepseek", {
    fetcher: async (url, init) => {
      requests.push({ url: String(url), init });
      return Response.json({
        object: "list",
        data: [
          { id: "deepseek-flash", object: "model" },
          { id: "deepseek-v4-pro", object: "model" },
        ],
      });
    },
    testRuntimeOwned: async () => {
      throw new Error("DeepSeek must not be tested through slab-runner");
    },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://api.deepseek.com/models");
  assert.equal(requests[0].init.headers.Authorization, `Bearer ${rawKey}`);
  const verified = runtimeConfig.getRuntimeConfig("deepseek");
  assert.equal(verified.lastVerificationStatus, "connected");
  assert.deepEqual(verified.models, ["deepseek-flash", "deepseek-v4-pro"]);
  assert.equal(verified.defaultModel, "deepseek-flash");

  const authentication = runtimeConfig.getRuntimeAuthentication("deepseek");
  assert.equal(authentication.mode, "api_key");
  assert.equal(authentication.credential, rawKey);
  assert.equal(
    runtimeConfig.resolveRuntimeModel("deepseek", "default"),
    "deepseek-flash",
  );

  assert.ok(pricing.findDefaultModelPrice("deepseek", "deepseek-flash"));
  assert.ok(pricing.findDefaultModelPrice("deepseek", "deepseek-v4-pro"));

  setSetting("runtime_fallback_order", "claude,deepseek");
  assert.deepEqual(fallback.nextFallbackRuntime(["codex"]), {
    runtime: "deepseek",
    model: "deepseek-flash",
  });
});
