exports.up = async function (knex) {
  await knex.schema.createTable("whatsapp_apps", (t) => {
    t.text("id").primary();
    t.text("name").notNullable();
    t.text("account").notNullable();
    t.text("key_hash").notNullable().unique();
    t.integer("per_minute").notNullable();
    t.text("schedule");
    t.text("callback");
    t.text("secret");
    t.text("commands").notNullable();
    t.integer("created").notNullable();
    t.integer("revoked");
  });
  await knex.schema.createTable("whatsapp_jobs", (t) => {
    t.text("id").primary();
    t.text("app").notNullable().references("id").inTable("whatsapp_apps");
    t.text("kind").notNullable();
    t.text("request_key").notNullable();
    t.text("fingerprint").notNullable();
    t.text("payload");
    t.text("status").notNullable();
    t.integer("created").notNullable();
    t.integer("due").notNullable();
    t.integer("expires").notNullable();
    t.integer("attempts").notNullable().defaultTo(0);
    t.integer("attempted");
    t.unique(["app", "kind", "request_key"]);
    t.index(["status", "due"]);
    t.index(["app", "created"]);
    t.index(["app", "attempted"]);
  });
};
exports.down = async function (knex) {
  await knex.schema.dropTable("whatsapp_jobs");
  await knex.schema.dropTable("whatsapp_apps");
};
