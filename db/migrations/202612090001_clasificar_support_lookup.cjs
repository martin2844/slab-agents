// Superseded: this migration once rewrote instance-specific automation prompts.
// Instance content now lives in each installation's own configuration. The file
// stays so databases that already applied it keep a valid migration history.
exports.up = async function up() {};

exports.down = async function down() {};
