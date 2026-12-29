import type { DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { resolvePersistedScheduleDatabaseContext } from './lib/databaseContext.js'

export const database: DatabaseModuleDeclarations = {
  jobProviders: [{
    matches: (input) => input.queue === 'scheduler-execution',
    resolve: (input) => resolvePersistedScheduleDatabaseContext(input.payload),
  }],
  tables: [
    {
      table: 'scheduled_jobs',
      classification: 'mixed',
      tenantNullable: true,
      reason: 'Module-owned system schedules require global maintenance discovery; tenant schedules execute under their persisted tenant scope.',
    },
    {
      table: 'scheduled_job_occurrences',
      classification: 'mixed',
      tenantNullable: true,
      reason: 'Durable trigger occurrences inherit persisted schedule scope (null tenant for system schedules); controllers reserve and publish under maintenance while workers claim under tenant scope.',
    },
    {
      table: 'scheduled_job_executions',
      classification: 'mixed',
      tenantNullable: true,
      reason: 'Execution history inherits the schedule scope, including explicitly module-owned system runs.',
    },
    {
      table: 'scheduler_trigger_heartbeats',
      classification: 'global',
      reason: 'Deployment-scoped sanitized controller health projection read by superadmin status endpoints without cross-tenant reads or maintenance credentials.',
    },
  ],
}

export default database

export const databaseDeclarations = database
