// Custom HTTP operations may use POST. A POST operation is a write unless the
// operator declares it a read-only lookup.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn("custom_http_operations", "read_only"))) {
    await knex.schema.alterTable("custom_http_operations", (table) => {
      table.boolean("read_only").notNullable().defaultTo(true);
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn("custom_http_operations", "read_only")) {
    await knex.schema.alterTable("custom_http_operations", (table) => {
      table.dropColumn("read_only");
    });
  }
};
