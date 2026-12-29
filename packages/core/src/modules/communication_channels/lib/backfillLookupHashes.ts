import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import { hashForLookup, isEncryptedPayloadShape, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { normalizeColumnName } from '@open-mercato/shared/lib/query/ciphertext-search-warning'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const BATCH_SIZE = 500
const TARGET = {
  entityId: 'communication_channels:external_message',
  table: 'external_messages',
  field: 'sender_identifier',
  hashField: 'sender_identifier_hash',
} as const

type Scope = { tenantId: string; organizationId: string | null }
type BackfillOptions = { tenantId?: string; organizationId?: string; dryRun: boolean }
type OrganizationRow = { id: string; tenant_id: string }
type BackfillDatabase = { organizations: OrganizationRow }
type Encryption = Pick<TenantDataEncryptionService, 'getEncryptedFieldNames' | 'getLookupHashRules' | 'decryptEntityPayload'>

export type CommunicationChannelsLookupHashBackfillReport = Scope & { field: typeof TARGET['field'] } & (
  | { status: 'unprotected-field' | 'unreconciled-map' | 'no-pepper' }
  | { status: 'processed'; changed: number; undecryptable: number; concurrentChanges: number }
)

function isCiphertext(value: string): boolean {
  return looksLikeEncryptedPayload(value) || isEncryptedPayloadShape(value)
}

async function backfillScope(
  em: EntityManager,
  db: Kysely<BackfillDatabase>,
  encryption: Encryption,
  scope: Scope,
  dryRun: boolean,
  hasPepper: boolean,
): Promise<CommunicationChannelsLookupHashBackfillReport> {
  const report = { ...scope, field: TARGET.field }
  const encryptedFields = await encryption.getEncryptedFieldNames(
    TARGET.entityId,
    scope.tenantId,
    scope.organizationId,
    { ignoreRuntimeHealth: true, em },
  )
  if (!encryptedFields.some((field) => normalizeColumnName(field) === TARGET.field)) {
    return { ...report, status: 'unprotected-field' }
  }

  const rules = await encryption.getLookupHashRules(TARGET.entityId, scope.tenantId, scope.organizationId, { em })
  if (
    !rules.some(
      ({ field, hashField }) =>
        normalizeColumnName(field) === TARGET.field && normalizeColumnName(hashField) === TARGET.hashField,
    )
  ) {
    return { ...report, status: 'unreconciled-map' }
  }
  if (!hasPepper) return { ...report, status: 'no-pepper' }

  const table = sql.table(TARGET.table)
  const sourceColumn = sql.ref(TARGET.field)
  const hashColumn = sql.ref(TARGET.hashField)
  const orgFilter = scope.organizationId === null
    ? sql`and organization_id is null`
    : sql`and organization_id = ${scope.organizationId}`

  let afterId: string | undefined
  let changed = 0
  let undecryptable = 0
  let concurrentChanges = 0

  while (true) {
    const afterFilter = afterId ? sql`and id > ${afterId}` : sql``
    const { rows } = await sql<{ id: string; source: string }>`
      select id, ${sourceColumn} as source from ${table}
      where tenant_id = ${scope.tenantId} ${orgFilter}
        and ${sourceColumn} is not null and ${hashColumn} is null ${afterFilter}
      order by id limit ${BATCH_SIZE}`
      .execute(db)

    for (const row of rows) {
      let plaintext: unknown = row.source
      if (isCiphertext(row.source)) {
        const payload = await encryption.decryptEntityPayload(
          TARGET.entityId,
          { [TARGET.field]: row.source },
          scope.tenantId,
          scope.organizationId,
          { em },
        )
        plaintext = payload[TARGET.field]
      }
      if (typeof plaintext !== 'string' || isCiphertext(plaintext)) {
        undecryptable += 1
        continue
      }

      if (!dryRun) {
        const hash = hashForLookup(plaintext)
        const updated = await sql<{ id: string }>`
          update ${table} set ${hashColumn} = ${hash}
          where id = ${row.id} and tenant_id = ${scope.tenantId} ${orgFilter}
            and ${sourceColumn} = ${row.source} and ${hashColumn} is null
          returning id`
          .execute(db)
          .catch(() => {
            const error = new Error(
              '[internal] Communication channels lookup hash update failed. Check the database connection and permissions before retrying.',
            )
            reportTelemetryError(error, {
              module: 'communication_channels',
              code: 'communication_channels.lookup_hash_backfill_write_failed',
              attributes: {
                tenantId: report.tenantId,
                organizationId: report.organizationId ?? undefined,
                field: report.field,
              },
            })
            throw error
          })
        if (updated.rows.length === 0) {
          concurrentChanges += 1
          continue
        }
      }
      changed += 1
    }

    if (rows.length < BATCH_SIZE) break
    afterId = rows.at(-1)?.id
  }

  return { ...report, status: 'processed', changed, undecryptable, concurrentChanges }
}

function recordScopeResult(
  report: CommunicationChannelsLookupHashBackfillReport,
  onReport: (report: CommunicationChannelsLookupHashBackfillReport) => void,
): boolean {
  onReport(report)
  if (report.status === 'unprotected-field') return true
  return report.status === 'processed' && report.undecryptable === 0 && report.concurrentChanges === 0
}

export async function backfillCommunicationChannelsLookupHashes(
  em: EntityManager,
  encryption: Encryption,
  options: BackfillOptions,
  onReport: (report: CommunicationChannelsLookupHashBackfillReport) => void,
): Promise<boolean> {
  const hasPepper = hashForLookup('communication-channels-lookup-backfill-pepper-check').startsWith('v2:')
  const db = em.getKysely<BackfillDatabase>()

  let complete = true

  let orgQuery = db.selectFrom('organizations').select(['id', 'tenant_id']).orderBy('id').limit(BATCH_SIZE)
  if (options.tenantId) orgQuery = orgQuery.where('tenant_id', '=', options.tenantId)
  if (options.organizationId) orgQuery = orgQuery.where('id', '=', options.organizationId)

  let afterOrgId: string | undefined
  while (true) {
    const organizations: OrganizationRow[] = await (afterOrgId ? orgQuery.where('id', '>', afterOrgId) : orgQuery).execute()
    for (const organization of organizations) {
      const report = await backfillScope(
        em,
        db,
        encryption,
        { tenantId: organization.tenant_id, organizationId: organization.id },
        options.dryRun,
        hasPepper,
      )
      if (!recordScopeResult(report, onReport)) complete = false
    }
    if (organizations.length < BATCH_SIZE) break
    afterOrgId = organizations.at(-1)?.id
  }

  // `external_messages.organization_id` is nullable for tenant-wide channels. When not filtering
  // to a specific organization, also backfill any tenant that has unhashed `organization_id IS NULL` rows.
  if (!options.organizationId) {
    const table = sql.table(TARGET.table)
    const sourceColumn = sql.ref(TARGET.field)
    const hashColumn = sql.ref(TARGET.hashField)
    const tenantFilter = options.tenantId ? sql`and tenant_id = ${options.tenantId}` : sql``
    let afterTenantId: string | undefined
    while (true) {
      const afterFilter = afterTenantId ? sql`and tenant_id > ${afterTenantId}` : sql``
      const { rows } = await sql<{ tenant_id: string }>`
        select distinct tenant_id from ${table}
        where organization_id is null
          and ${sourceColumn} is not null and ${hashColumn} is null
          ${tenantFilter} ${afterFilter}
        order by tenant_id limit ${BATCH_SIZE}`
        .execute(db)

      for (const row of rows) {
        const report = await backfillScope(
          em,
          db,
          encryption,
          { tenantId: row.tenant_id, organizationId: null },
          options.dryRun,
          hasPepper,
        )
        if (!recordScopeResult(report, onReport)) complete = false
      }

      if (rows.length < BATCH_SIZE) break
      afterTenantId = rows.at(-1)?.tenant_id
    }
  }

  return complete
}
