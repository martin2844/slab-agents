// Voice notes and images received over WhatsApp are downloaded from WAHA and
// turned into text (transcription / description) before the agent sees them.
// media_status: NULL (plain text), 'pending', 'done' or 'failed'.
exports.up = async function up(knex) {
  await knex.schema.alterTable("whatsapp_messages", (table) => {
    table.text("media_status");
    table.integer("media_attempts").notNullable().defaultTo(0);
    table.index(["media_status"]);
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable("whatsapp_messages", (table) => {
    table.dropIndex(["media_status"]);
    table.dropColumn("media_attempts");
    table.dropColumn("media_status");
  });
};
