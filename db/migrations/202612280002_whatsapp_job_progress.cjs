exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn("whatsapp_jobs", "lid_offset"))) {
    await knex.schema.alterTable("whatsapp_jobs", (table) => {
      table.integer("lid_offset").notNullable().defaultTo(0);
    });
  }
  await knex.raw("CREATE INDEX IF NOT EXISTS whatsapp_jobs_created_index ON whatsapp_jobs(created)");
  await knex.raw(
    "CREATE INDEX IF NOT EXISTS whatsapp_jobs_app_kind_status_index ON whatsapp_jobs(app,kind,status)",
  );
};

exports.down = async function (knex) {
  await knex.raw("DROP INDEX whatsapp_jobs_app_kind_status_index");
  await knex.raw("DROP INDEX whatsapp_jobs_created_index");
  await knex.raw("ALTER TABLE whatsapp_jobs DROP COLUMN lid_offset");
};
