import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  canonicalJson,
  countScopedRows,
  selectRowsByIds,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { Message, MessageExternalParticipant } from '@open-mercato/core/modules/messages/data/entities'
import { buildThreadBundle } from './generator'
import {
  ENCRYPTION_ENTITY_BY_TABLE,
  MESSAGE_SEED_TABLES,
  type GeneratorContext,
  type ManifestCounts,
  type MessageSeedTable,
} from './types'

export type VerifyResult = {
  ok: boolean
  failures: string[]
  checked: {
    counts: number
    rows: number
  }
}

export type CountComparison = {
  table: MessageSeedTable
  expected: number
  actual: number
}

export const VERIFY_SAMPLE_SIZE = 50
const VERIFY_STRATIFICATION_CYCLE = 240

export function sampleThreadIndices(
  threadCount: number,
  size: number = VERIFY_SAMPLE_SIZE,
): number[] {
  if (threadCount <= 0 || size <= 0) return []
  const total = Math.min(size, threadCount)
  if (total === threadCount) {
    return Array.from({ length: threadCount }, (_, index) => index)
  }
  const indices = new Set<number>()
  for (let position = 0; position < total; position += 1) {
    const bucketStart = Math.floor((position * threadCount) / total)
    const bucketEnd = Math.max(bucketStart + 1, Math.floor(((position + 1) * threadCount) / total))
    const bucketWidth = bucketEnd - bucketStart
    const effectiveCycle =
      bucketWidth >= VERIFY_STRATIFICATION_CYCLE
        ? VERIFY_STRATIFICATION_CYCLE
        : bucketWidth >= 40
          ? 40
          : bucketWidth
    const desiredResidue = position % effectiveCycle
    const delta = (desiredResidue - (bucketStart % effectiveCycle) + effectiveCycle) % effectiveCycle
    const candidate =
      delta < bucketWidth
        ? bucketStart + delta
        : bucketStart + (position % bucketWidth)
    indices.add(candidate)
  }
  return Array.from(indices).sort((left, right) => left - right)
}

export function compareCounts(
  expected: ManifestCounts,
  baseline: ManifestCounts,
  current: ManifestCounts,
): CountComparison[] {
  return MESSAGE_SEED_TABLES.map((table) => ({
    table,
    expected: expected[table],
    actual: current[table] - baseline[table],
  }))
}

async function countTableRows(
  db: PerfSeedDb,
  table: MessageSeedTable,
  scope: SeedScope,
  schema?: TableSchemaInfo | null,
): Promise<number> {
  switch (table) {
    case 'messages':
      return countScopedRows(db, 'messages', scope, { scopeMode: 'org', schema })
    case 'message_recipients':
      return countScopedRows(db, 'message_recipients', scope, {
        predicate: {
          from: sql`message_recipients mr inner join messages m on m.id = mr.message_id`,
          where: sql`m.tenant_id = ${scope.tenantId} and m.organization_id = ${scope.organizationId} and m.deleted_at is null`,
        },
      })
    case 'message_channel_inbox_states':
      return countScopedRows(db, 'message_channel_inbox_states', scope, {
        scopeMode: 'org',
        schema,
        includeDeleted: true,
      })
    case 'message_objects':
      return countScopedRows(db, 'message_objects', scope, {
        predicate: {
          from: sql`message_objects mo inner join messages m on m.id = mo.message_id`,
          where: sql`m.tenant_id = ${scope.tenantId} and m.organization_id = ${scope.organizationId} and m.deleted_at is null`,
        },
      })
    case 'message_access_tokens':
      return countScopedRows(db, 'message_access_tokens', scope, {
        predicate: {
          from: sql`message_access_tokens mat inner join messages m on m.id = mat.message_id`,
          where: sql`m.tenant_id = ${scope.tenantId} and m.organization_id = ${scope.organizationId} and m.deleted_at is null`,
        },
      })
    case 'message_confirmations':
      return countScopedRows(db, 'message_confirmations', scope, { scopeMode: 'org', schema })
    case 'message_external_participants':
      return countScopedRows(db, 'message_external_participants', scope, { scopeMode: 'org', schema })
    case 'message_external_recipient_days':
      return countScopedRows(db, 'message_external_recipient_days', scope, {
        scopeMode: 'tenant',
        schema,
      })
    case 'message_external_email_windows':
      return countScopedRows(db, 'message_external_email_windows', scope, {
        scopeMode: 'tenant',
        schema,
      })
  }
}

export async function captureTableCounts(
  db: PerfSeedDb,
  scope: SeedScope,
  schema?: TableSchemaInfo | null,
): Promise<ManifestCounts> {
  const counts = {} as ManifestCounts
  for (const table of MESSAGE_SEED_TABLES) {
    counts[table] = await countTableRows(db, table, scope, schema)
  }
  return counts
}

function normalizeComparable(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}'))
      || (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return canonicalJson(JSON.parse(trimmed))
      } catch {
        return value
      }
    }
    return value
  }
  if (typeof value === 'object') {
    return canonicalJson(value)
  }
  return String(value)
}

function compareFields(
  label: string,
  expectedRow: SqlRow,
  actual: Record<string, unknown> | undefined,
  mapping: Record<string, string>,
  failures: string[],
): void {
  if (!actual) {
    failures.push(`${label}: row missing`)
    return
  }
  for (const [column, property] of Object.entries(mapping)) {
    if (normalizeComparable(expectedRow[column]) !== normalizeComparable(actual[property])) {
      failures.push(`${label}: ${column} decrypted value does not match generated plaintext`)
    }
  }
}

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

async function assertCiphertextAtRest(
  db: PerfSeedDb,
  em: EntityManager,
  service: TenantDataEncryptionService | null,
  ctx: GeneratorContext,
  schema: TableSchemaInfo | null | undefined,
  table: 'messages' | 'message_external_participants',
  expectedRows: SqlRow[],
  failures: string[],
): Promise<void> {
  if (!isTenantDataEncryptionEnabled() || !expectedRows.length) return
  if (!service) {
    failures.push(`${table}: tenant data encryption is enabled but TenantDataEncryptionService is unavailable`)
    return
  }
  const entityId = ENCRYPTION_ENTITY_BY_TABLE[table]
  if (!entityId) return
  const fields = await service.getEncryptedFieldNames(
    entityId,
    ctx.scope.tenantId,
    ctx.scope.organizationId,
    { ignoreRuntimeHealth: true, em },
  )
  if (!fields.length) return
  const rawRows = await selectRowsByIds(
    db,
    table,
    ctx.scope,
    expectedRows.map((row) => String(row.id)),
    { scopeMode: 'org', schema },
  )
  const rawById = new Map(rawRows.map((row) => [String(row.id), row]))
  for (const expected of expectedRows) {
    const raw = rawById.get(String(expected.id))
    if (!raw) continue
    for (const field of fields) {
      const column = toSnakeCase(field)
      const plaintext = expected[column]
      if (plaintext === null || plaintext === undefined || plaintext === '') continue
      const stored = raw[column]
      if (typeof stored !== 'string' || stored === plaintext || !isEncryptedPayloadShape(stored)) {
        failures.push(
          `${table}.${column}: stored as plaintext or non-ciphertext for ${String(expected.id)} while encryption is enabled`,
        )
      }
    }
  }
}

export async function verifySeed(input: {
  ctx: GeneratorContext
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  schema?: TableSchemaInfo | null
  expected: ManifestCounts
  baseline: ManifestCounts
}): Promise<VerifyResult> {
  const { ctx, db, em, service, schema } = input
  const failures: string[] = []
  const current = await captureTableCounts(db, ctx.scope, schema)
  const comparisons = compareCounts(input.expected, input.baseline, current)
  for (const comparison of comparisons) {
    if (comparison.actual !== comparison.expected) {
      failures.push(
        `count ${comparison.table}: expected ${comparison.expected}, found ${comparison.actual}`,
      )
    }
  }

  const bundles = sampleThreadIndices(ctx.threadCount).map((index) => buildThreadBundle(ctx, index))
  const decryptionScope = {
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    encryptionService: service,
  }
  const baseWhere = {
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
  }

  const messageRows = bundles.flatMap((bundle) => bundle.rows.messages)
  const participantRows = bundles.flatMap((bundle) => bundle.rows.message_external_participants)

  const messages = messageRows.length
    ? await findWithDecryption(
        em,
        Message,
        { ...baseWhere, id: { $in: messageRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const messageById = new Map(
    messages.map((message) => [message.id, message as unknown as Record<string, unknown>]),
  )
  for (const row of messageRows) {
    compareFields(
      `messages ${String(row.id)}`,
      row,
      messageById.get(String(row.id)),
      {
        type: 'type',
        status: 'status',
        priority: 'priority',
        subject: 'subject',
        body: 'body',
        external_email: 'externalEmail',
        external_name: 'externalName',
        action_data: 'actionData',
        action_result: 'actionResult',
      },
      failures,
    )
  }

  const participants = participantRows.length
    ? await findWithDecryption(
        em,
        MessageExternalParticipant,
        { ...baseWhere, id: { $in: participantRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const participantById = new Map(
    participants.map((participant) => [
      participant.id,
      participant as unknown as Record<string, unknown>,
    ]),
  )
  for (const row of participantRows) {
    compareFields(
      `message_external_participants ${String(row.id)}`,
      row,
      participantById.get(String(row.id)),
      {
        role: 'role',
        email: 'email',
        name: 'name',
        delivery_status: 'deliveryStatus',
      },
      failures,
    )
  }

  await assertCiphertextAtRest(db, em, service, ctx, schema, 'messages', messageRows, failures)
  await assertCiphertextAtRest(
    db,
    em,
    service,
    ctx,
    schema,
    'message_external_participants',
    participantRows,
    failures,
  )

  return {
    ok: failures.length === 0,
    failures,
    checked: {
      counts: comparisons.length,
      rows: messageRows.length + participantRows.length,
    },
  }
}
