// Images the owner uploads to a WhatsApp automation (e.g. a screenshot
// of a settings page). The agent can attach one to a reply by id; it never sends
// arbitrary files.
exports.up = async function up(knex) {
  await knex.schema.createTable("whatsapp_reference_images", (table) => {
    table.text("id").primary();
    table
      .text("automation_id")
      .notNullable()
      .references("id")
      .inTable("automations")
      .onDelete("CASCADE");
    table.text("name").notNullable();
    table.text("when_to_use").notNullable();
    table.text("mimetype").notNullable();
    table.binary("data").notNullable();
    table.integer("size").notNullable();
    table.text("created_at").notNullable();
    table.text("updated_at").notNullable();
    table.index(["automation_id"]);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists("whatsapp_reference_images");
};
