import { Migration } from '@mikro-orm/migrations'

/**
 * Data fix: `reports_reports.type` always equals `definition_json->>'type'`.
 * Reports whose type was changed in the builder kept the type they were
 * created with (usually `flat_list`), so the list showed and filtered them
 * by the wrong type.
 */
export class Migration20261209120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`update "reports_reports" set "type" = "definition_json"->>'type' where "definition_json"->>'type' in ('flat_list', 'grouped', 'pivot', 'chart', 'summary') and "type" is distinct from "definition_json"->>'type';`)
  }

  override async down(): Promise<void> {
    // Data fix only: the previous (inconsistent) types are not restored.
  }
}
