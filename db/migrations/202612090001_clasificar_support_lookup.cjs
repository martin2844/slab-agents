const previous =
  "For purchase or report problems, use the private Clasificar purchase lookup bound to the current WhatsApp conversation. Guide the customer through selecting their purchase in their verified Clasificar account using the code returned by the tool. Use the resulting product and availability states to answer. The current WhatsApp support instructions specify the lookup arguments and safe handoff. If the customer provides a plate, email or amount, continue with account verification without asking for those details again.";
const current =
  "For purchase or report problems, look up the purchase privately using the email or license plate the customer provided in this WhatsApp conversation. If neither was provided, ask for one. Follow the tool's instructions for ambiguous results and human handoff.";

exports.up = async function up(knex) {
  await knex("automations")
    .where("trigger_type", "whatsapp")
    .whereRaw("instr(prompt, ?) > 0", [previous])
    .update({
      prompt: knex.raw("replace(prompt, ?, ?)", [previous, current]),
      workflow_version: knex.raw("workflow_version + 1"),
      updated_at: new Date().toISOString(),
    });
};

// Keep the operator's current instructions on rollback.
exports.down = async function down() {};
