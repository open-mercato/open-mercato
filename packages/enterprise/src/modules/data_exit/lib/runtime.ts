import type { Readable } from 'node:stream'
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
  type DataExitProfile,
  type DataExitScope,
} from '@open-mercato/shared/modules/data-exit'
import {
  createAttachmentFileReader,
  createExternalObjectFileReader,
  isSafeAttachmentId,
  type AttachmentFileReader,
  type ExternalObjectReader,
  type ExternalObjectReaderInput,
} from './fileStreamer'
import { buildTableInventory, getCachedPhysicalSchema, listUnmappedTenantTables, reconcileWithPhysicalSchema } from './inventory'
import { buildDataExitPlan, type DataExitPlan, type PlannedItem } from './planner'
import { createEmSqlExecutor } from './sql'
import { DataExitError, readTableBatch, type RowDecryptor, type SqlExecutor, type TableExportPlan } from './tableJsonExporter'
import { DATA_EXIT_BATCH_SIZE } from './constants'
import { createCustomFieldDecryptor } from './customFieldDecryptor'

const AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY = 'agentArtifactDataExitService'
const AGENT_ARTIFACT_SOURCE_ID = 'agent_orchestrator.run_artifacts'

type AgentArtifactDataExitServiceLike = {
  openArtifactStream(
    scope: DataExitScope,
    artifactId: string,
  ): Promise<{
    id: string
    fileName: string
    mimeType: string
    fileSize: number
    stream: Readable
  }>
}

function isAgentArtifactExternalObject(input: ExternalObjectReaderInput): boolean {
  return (
    input.sourceId === AGENT_ARTIFACT_SOURCE_ID ||
    (input.moduleId === 'agent_orchestrator' && input.kind === 'artifact')
  )
}

type EncryptionMapDescription = {
  entityId: string
  organizationId: string | null
  keyScope: string
  fields: string[]
}

export type DataExitRuntime = {
  em: EntityManager
  exec: SqlExecutor
  plan: DataExitPlan
  encryptionMaps: ReturnType<typeof describeEncryptionMaps>
}

function addHashFields(result: Record<string, string[]>, entityId: string, fields: readonly { hashField?: string | null }[]) {
  const columns = fields.flatMap(({ hashField }) => hashField ? [toSnakeCase(hashField)] : [])
  if (columns.length) result[entityId] = [...new Set([...(result[entityId] ?? []), ...columns])]
}

async function resolveScopedEncryptionMaps(
  container: AwilixContainer,
  em: EntityManager,
  scope: DataExitScope,
  entityIds: readonly string[],
) {
  const defaults = getDefaultEncryptionMaps(getModules())
  const defaultsByEntity = new Map(defaults.map((map) => [map.entityId, map]))
  const hashFieldsByEntity: Record<string, string[]> = Object.create(null)
  for (const map of defaults) addHashFields(hashFieldsByEntity, map.entityId, map.fields)

  const service = tryResolve<TenantDataEncryptionService>(container, 'tenantEncryptionService')
  const rows = await em.execute<Array<{ entityId: string; organizationId: string | null }>>(
    `select distinct entity_id as "entityId", organization_id as "organizationId"
       from encryption_maps
      where is_active = true and deleted_at is null
        and ((tenant_id is null and organization_id is null)
             or (tenant_id = ? and (cast(? as uuid) is null or organization_id is null or organization_id = ?)))
      order by 1, 2`,
    [scope.tenantId, scope.organizationId, scope.organizationId],
  )
  const mappedEntities = new Set(entityIds)
  const scopesByEntity = new Map<string, Set<string | null>>()
  for (const { entityId, organizationId } of rows) {
    if (!mappedEntities.has(entityId)) continue
    const scopes = scopesByEntity.get(entityId) ?? new Set([scope.organizationId])
    if (scope.organizationId === null) scopes.add(organizationId)
    scopesByEntity.set(entityId, scopes)
  }
  const maps: EncryptionMapDescription[] = defaults
    .filter(({ entityId }) => mappedEntities.has(entityId) && !scopesByEntity.has(entityId))
    .map((map) => ({
      entityId: map.entityId,
      organizationId: scope.organizationId,
      keyScope: map.keyScope ?? 'tenant',
      fields: map.fields.map(({ field }) => field),
    }))
  if (!service) {
    if (scopesByEntity.size) throw new Error('[internal] Data Exit requires encryption policy resolution for persisted maps')
    return { hashFieldsByEntity, encryptionMaps: describeEncryptionMaps(scope, maps) }
  }
  for (const [entityId, organizations] of scopesByEntity) {
    const declared = defaultsByEntity.get(entityId)
    for (const organizationId of organizations) {
      const fields = await service.describeFieldPolicy(entityId, scope.tenantId, organizationId, em)
      addHashFields(hashFieldsByEntity, entityId, fields)
      if (fields.length) maps.push({
        entityId,
        organizationId,
        keyScope: declared?.keyScope ?? 'tenant',
        fields: fields.map(({ field }) => field),
      })
    }
  }
  return { hashFieldsByEntity, encryptionMaps: describeEncryptionMaps(scope, maps) }
}

function toSnakeCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

export async function loadDataExitPlan(
  container: AwilixContainer,
  input: {
    scope: DataExitScope
    profile?: DataExitProfile
    mode?: 'encrypted' | 'plain'
    includeFiles?: boolean
    moduleIds?: readonly string[] | null
  },
): Promise<DataExitRuntime> {
  const em = container.resolve<EntityManager>('em')
  const exec = createEmSqlExecutor(em)
  const declared = buildTableInventory(em)
  const schema = await getCachedPhysicalSchema(em.getConnection(), JSON.stringify(declared), exec)
  const mapped = reconcileWithPhysicalSchema(declared, schema)
  const unmapped = listUnmappedTenantTables(schema, new Set(declared.map((table) => table.tableName)))
  const { hashFieldsByEntity, encryptionMaps } = await resolveScopedEncryptionMaps(
    container, em, input.scope, declared.flatMap(({ entityId }) => entityId ? [entityId] : []),
  )
  const plan = buildDataExitPlan({
    tables: [...mapped, ...unmapped],
    declarations: getDataExitDeclarations(getModules()),
    scope: input.scope,
    profile: input.profile ?? 'standard',
    mode: input.mode,
    includeFiles: input.includeFiles ?? true,
    moduleIds: input.moduleIds ?? null,
    hashFieldsByEntity,
  })
  return { em, exec, plan, encryptionMaps }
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

export function createExternalObjectReader(container: AwilixContainer): ExternalObjectReader | undefined {
  const factory = tryResolve<Parameters<typeof createExternalObjectFileReader>[0]>(container, 'storageDriverFactory')
  const agentArtifactService = tryResolve<AgentArtifactDataExitServiceLike>(container, AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY)
  if (!factory && !agentArtifactService) return undefined
  const storageReader = factory ? createExternalObjectFileReader(factory) : null
  return async (input) => {
    if (isAgentArtifactExternalObject(input)) {
      if (!agentArtifactService || typeof agentArtifactService.openArtifactStream !== 'function') {
        throw new DataExitError('storage_unavailable', '[internal] Agent artifact data exit service unavailable')
      }
      if (!input.objectId || !isSafeAttachmentId(input.objectId)) {
        throw new DataExitError('invalid_object_id', '[internal] Invalid agent artifact object id')
      }
      const opened = await agentArtifactService.openArtifactStream(input.scope, input.objectId)
      if (!opened?.stream) {
        throw new DataExitError('unreadable', '[internal] Agent artifact stream unavailable')
      }
      return opened.stream
    }
    if (!storageReader) {
      throw new DataExitError('storage_unavailable', '[internal] External object storage driver unavailable')
    }
    return storageReader(input)
  }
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
        em: input.em,
      })
      return { rows: batch.rows, cursor: batch.done ? null : batch.cursor }
    },
  })
}

function describeEncryptionMaps(
  scope: DataExitScope,
  maps: EncryptionMapDescription[],
) {
  return {
    note: 'Encrypted fields per entity and policy scope. Values are exported exactly as stored. No key material is included.',
    tenantId: scope.tenantId,
    maps,
  }
}
