import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261217191324_automation_gate",
  statements: [`ALTER TABLE \`automation\` ADD \`gate\` text;`],
}

export default migration
