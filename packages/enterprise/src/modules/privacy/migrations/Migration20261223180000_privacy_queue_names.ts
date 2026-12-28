import { Migration } from '@mikro-orm/migrations'
import {
  PRIVACY_DISPATCH_QUEUE,
  PRIVACY_DISPATCH_SCHEDULE_ID,
  PRIVACY_RETENTION_QUEUE,
  PRIVACY_RETENTION_SCHEDULE_ID,
} from '../lib/constants'

const LEGACY_PRIVACY_DISPATCH_QUEUE = 'privacy:dispatch-request-actions'
const LEGACY_PRIVACY_RETENTION_QUEUE = 'privacy:retention-sweep'

/**
 * Repairs `scheduled_jobs.target_queue` rows created before #14213, when the
 * Enterprise `privacy` dispatch and retention-sweep queues contained `:` (which
 * BullMQ rejects with `Queue name cannot contain :`).
 *
 * Guarded with `to_regclass('scheduled_jobs')` because `scheduled_jobs` belongs
 * to the optional `scheduler` module and `db:migrate` runs modules alphabetically
 * (`privacy` before `scheduler` on fresh databases). Only rows matching both the
 * exact module schedule UUID and the legacy colon queue name are updated, so the
 * migration is idempotent and preserves any operator-customized target.
 *
 * Hand-written data repair with no DDL change, so `.snapshot-open-mercato.json`
 * is intentionally unchanged.
 *
 * @public Exported for testing
 */
export function buildRepairPrivacyScheduleQueueNamesSql(): string {
  return `do $$
begin
  if to_regclass('scheduled_jobs') is null then
    return;
  end if;

  update "scheduled_jobs"
     set "target_queue" = case "id"
           when '${PRIVACY_DISPATCH_SCHEDULE_ID}'::uuid then '${PRIVACY_DISPATCH_QUEUE}'
           when '${PRIVACY_RETENTION_SCHEDULE_ID}'::uuid then '${PRIVACY_RETENTION_QUEUE}'
         end,
         "updated_at" = now()
   where ("id" = '${PRIVACY_DISPATCH_SCHEDULE_ID}'::uuid and "target_queue" = '${LEGACY_PRIVACY_DISPATCH_QUEUE}')
      or ("id" = '${PRIVACY_RETENTION_SCHEDULE_ID}'::uuid and "target_queue" = '${LEGACY_PRIVACY_RETENTION_QUEUE}');
end
$$;`
}

export class Migration20261223180000_privacy_queue_names extends Migration {
  override name = 'Migration20261223180000'

  override async up(): Promise<void> {
    this.addSql(buildRepairPrivacyScheduleQueueNamesSql())
  }

  override async down(): Promise<void> {
    // Forward-only: restoring colon-containing queue names would reintroduce
    // the BullMQ worker startup crash-loop.
  }
}
