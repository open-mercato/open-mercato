import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { getDefaultEncryptionMaps } from '@open-mercato/shared/modules/registry'
import {
  getDataExitDeclarations,
  type DataExitContext,
  type DataExitMode,
  type DataExitScope,
} from '@open-mercato/shared/modules/data-exit'
import { createAttachmentFileReader, type AttachmentFileReader } from './fileStreamer'
import { buildTableInventory, getCachedPhysicalSchema, listUnmappedTenantTables, reconcileWithPhysicalSchema } from './inventory'
import { buildDataExitPlan, type DataExitPlan, type PlannedItem } from './planner'
import { createEmSqlExecutor } from './sql'
import { readTableBatch, type RowDecryptor, type SqlExecutor, type TableExportPlan } from './tableJsonExporter'
import { DATA_EXIT_BATCH_SIZE } from './constants'
import { createCustomFieldDecryptor } from './customFieldDecryptor'

export type DataExitRuntime = {
  em: EntityManager
  exec: SqlExecutor
  plan: DataExitPlan
}

export function hashFieldsByEntity(): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const map of getDefaultEncryptionMaps(getModules())) {
    const hashFields = map.fields.map((field) => field.hashField).filter((field): field is string => Boolean(field))
    if (hashFields.length > 0) result[map.entityId] = hashFields.map(toSnakeCase)
  }
  return result
}

function toSnakeCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

export async function loadDataExitPlan(
  container: AwilixContainer,
  input: { scope: DataExitScope; moduleIds?: readonly string[] | null },
): Promise<DataExitRuntime> {
  const em = container.resolve<EntityManager>('em')
  const exec = createEmSqlExecutor(em)
  const declared = buildTableInventory(em)
  const schema = await getCachedPhysicalSchema(em.getConnection(), JSON.stringify(declared), exec)
  const mapped = reconcileWithPhysicalSchema(declared, schema)
  const unmapped = listUnmappedTenantTables(schema, new Set(declared.map((table) => table.tableName)))
  const plan = buildDataExitPlan({
    tables: [...mapped, ...unmapped],
    declarations: getDataExitDeclarations(getModules()),
    scope: input.scope,
    moduleIds: input.moduleIds ?? null,
    hashFieldsByEntity: hashFieldsByEntity(),
  })
  return { em, exec, plan }
}

export function createRowDecryptor(container: AwilixContainer, em: EntityManager): RowDecryptor {
  const service = tryResolve<TenantDataEncryptionService>(container, 'tenantEncryptionService')
  if (!service) return async (_entityId, row) => row
  const decryptCustomFields = createCustomFieldDecryptor(em, service)
  return async (entityId, row, scope) => {
    const decrypted = await service.decryptEntityPayload(entityId, row, scope.tenantId, scope.organizationId, { em })
    return decryptCustomFields(entityId, decrypted, scope)
  }
}

export function createAttachmentReader(container: AwilixContainer): AttachmentFileReader | undefined {
  const factory = tryResolve<Parameters<typeof createAttachmentFileReader>[0]>(container, 'storageDriverFactory')
  return factory ? createAttachmentFileReader(factory) : undefined
}

export function createStrategyContextFactory(input: {
  container: AwilixContainer
  em: EntityManager
  exec: SqlExecutor
  plan: DataExitPlan
  scope: DataExitScope
  mode: DataExitMode
  decrypt: RowDecryptor
}): (item: PlannedItem | null, cursor: unknown | null, signal: AbortSignal) => DataExitContext {
  const readable = new Map<string, TableExportPlan>(Object.entries(input.plan.readable ?? {}))
  for (const entry of input.plan.items) {
    if (entry.kind === 'table' && entry.entityId && !readable.has(entry.entityId)) readable.set(entry.entityId, entry.plan)
  }
  return (_item, cursor, signal) => ({
    scope: input.scope,
    mode: input.mode,
    cursor,
    em: input.em.fork(),
    container: input.container,
    signal,
    async readRows(entityId, opts) {
      const tablePlan = readable.get(entityId)
      if (!tablePlan) throw new Error(`[internal] Entity ${entityId} is not readable in this data exit`)
      const after = Array.isArray(opts?.after) ? (opts?.after as unknown[]) : opts?.after == null ? null : [opts.after]
      const batch = await readTableBatch({
        exec: input.exec,
        plan: tablePlan,
        scope: input.scope,
        mode: input.mode,
        after,
        limit: Math.min(opts?.limit ?? DATA_EXIT_BATCH_SIZE, DATA_EXIT_BATCH_SIZE),
        decrypt: input.decrypt,
      })
      return { rows: batch.rows, cursor: batch.done ? null : batch.cursor }
    },
  })
}

export function describeEncryptionMaps(scope: DataExitScope): unknown {
  return {
    note: 'Encrypted fields per entity. Values are exported exactly as stored. No key material is included.',
    tenantId: scope.tenantId,
    maps: getDefaultEncryptionMaps(getModules()).map((map) => ({
      entityId: map.entityId,
      keyScope: map.keyScope ?? 'tenant',
      fields: map.fields.map((field) => field.field),
    })),
  }
}
