import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import type { EntityMetadata, EventArgs, EventSubscriber, FlushEventArgs, TransactionEventArgs } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DriverException, ReferenceKind } from '@mikro-orm/core'
import { isEncryptedPayloadShape, TenantDataEncryptionError, TenantDataEncryptionErrorCode } from './aes'
import { resolveEntityIdFromMetadata } from './entityIds'
import {
  TenantDataEncryptionService,
  hasMatchingProcessSealReceipt,
  parseDecryptedFieldValue,
  resolveEncryptionKeyId,
  resetPlaintextWriteWarningsForTests,
  runWithSealedReadsKept,
  type WriteDecision,
} from './tenantDataEncryptionService'
import { forgetEncryptionPolicyMemo, forgetUnitOfWorkEncryptionPolicyMemo } from './policyMemo'
import { isTenantDataEncryptionEnabled } from './toggles'
import { isEncryptionDebugEnabled } from './toggles'
import { isEncryptedReadEnabled } from './readGate'
import { isEncryptionUnavailableError } from './encryptionUnavailableError'
import { resolveTenantEncryptionService } from './customFieldValues'
import { requireServiceWriteDek, resolveDeclaredEncryptionKeyScope } from './serviceKeys'
import { createLogger } from '../logger'
import { DECRYPT_REFUSAL_LOG_MESSAGE, DecryptRefusalTally, resolveDecryptScope } from './decryptScope'
import { listEntityMetadataFromRegistry } from '../db/entityMetadata'

const logger = createLogger('shared').child({ component: 'encryption' })

type Scoped = {
  tenantId?: string | null
  tenant_id?: string | null
  tenant?: { id?: string | null } | null
  organizationId?: string | null
  organization_id?: string | null
  organization?: { id?: string | null } | null
}

type Scope = { tenantId: string | null; organizationId: string | null; bindsTenant?: boolean }

type CallerDecryptContext = { scope: Scope; refusalTallies: Map<string, DecryptRefusalTally> }

const callerDecryptContext = new AsyncLocalStorage<CallerDecryptContext>()

function toCallerScope(tenantId?: string | null, organizationId?: string | null): Scope | undefined {
  if (!tenantId && !organizationId) return undefined
  return { tenantId: tenantId ?? null, organizationId: organizationId ?? null }
}

/**
 * Runs an ORM read so that the `onLoad` / `afterFind` hooks it triggers decrypt under the caller's
 * scope instead of the loaded row's own tenant. Without it, hydration would decrypt a foreign-tenant
 * entity with that tenant's DEK before `find*WithDecryption` gets to apply the tenant binding.
 * Refusals raised during hydration are collected in `refusalTallies` so the caller reports them once.
 */
export async function runWithCallerDecryptScope<T>(
  scope: { tenantId?: string | null; organizationId?: string | null },
  refusalTallies: Map<string, DecryptRefusalTally>,
  read: () => Promise<T>,
): Promise<T> {
  const callerScope = toCallerScope(scope.tenantId, scope.organizationId)
  if (!callerScope) return callerDecryptContext.exit(read)
  return callerDecryptContext.run({ scope: callerScope, refusalTallies }, read)
}

function readCallerDecryptContext(): { fallbackScope?: Scope; refusalTallies?: Map<string, DecryptRefusalTally> } {
  const context = callerDecryptContext.getStore()
  if (!context) return {}
  return { fallbackScope: context.scope, refusalTallies: context.refusalTallies }
}

function resolveScope(entity: Scoped): Scope {
  const tenantId = entity.tenantId ?? entity.tenant_id ?? entity.tenant?.id ?? null
  const organizationId = entity.organizationId ?? entity.organization_id ?? entity.organization?.id ?? null
  return {
    tenantId: tenantId ? String(tenantId) : null,
    organizationId: organizationId ? String(organizationId) : null,
  }
}

function debug(event: string, payload: Record<string, unknown>) {
  if (!isEncryptionDebugEnabled()) return
  try {
    logger.debug(event, payload)
  } catch {
    // ignore
  }
}

function isJsonColumnProperty(prop: unknown): boolean {
  if (!prop || typeof prop !== 'object') return false
  const candidate = prop as Record<string, unknown>
  const type = typeof candidate.type === 'string' ? candidate.type.toLowerCase() : ''
  if (type === 'json' || type === 'jsonb') return true
  const columnTypes = Array.isArray(candidate.columnTypes) ? candidate.columnTypes : []
  if (columnTypes.some((value) => typeof value === 'string' && value.toLowerCase().includes('json'))) return true
  const customTypeName = (candidate.customType as { constructor?: { name?: string } } | undefined)?.constructor?.name
  return typeof customTypeName === 'string' && customTypeName.toLowerCase().includes('json')
}

/**
 * @deprecated The subscriber no longer writes plaintext on its own; a write without a key follows
 * `OM_ENCRYPTION_UNAVAILABLE_POLICY` inside `TenantDataEncryptionService.requireWriteDek`, which owns
 * the throttled warning. Kept for import compatibility; resets that throttle.
 * earliest-removal=0.13.0
 */
export function resetEncryptionPausedWarnThrottle(): void {
  resetPlaintextWriteWarningsForTests()
}

type LegacyWriteDecision = WriteDecision & { preChecked: boolean }

type DecidedWrite =
  | { entityId: string; scope: Scope; decision: WriteDecision; meta: EntityMetadata<any> | undefined; legacy: false }
  | { entityId: string; scope: Scope; decision: LegacyWriteDecision; meta: EntityMetadata<any> | undefined; legacy: true }

function mayWrite(decided: DecidedWrite): boolean {
  if (decided.legacy && !decided.decision.preChecked) return true
  return decided.decision.writeDek !== null
}

const registeredEventManagers = new WeakSet<object>()

const subscribersByService = new WeakMap<TenantDataEncryptionService, TenantEncryptionSubscriber>()

function getSubscriberForService(service: TenantDataEncryptionService): TenantEncryptionSubscriber {
  const existing = subscribersByService.get(service)
  if (existing) return existing
  const subscriber = new TenantEncryptionSubscriber(service)
  subscribersByService.set(service, subscriber)
  return subscriber
}

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

function isDatabaseError(err: unknown): boolean {
  if (err instanceof DriverException) return true
  if (!err || typeof err !== 'object') return false
  const candidate = err as { code?: unknown; severity?: unknown; sqlState?: unknown }
  if (typeof candidate.sqlState === 'string') return true
  return typeof candidate.code === 'string' && typeof candidate.severity === 'string'
}

function isInTransaction(em: unknown): boolean {
  if (!em || typeof em !== 'object') return false
  const candidate = em as { isInTransaction?: () => boolean; getTransactionContext?: () => unknown }
  try {
    if (typeof candidate.isInTransaction === 'function') return candidate.isInTransaction()
    if (typeof candidate.getTransactionContext === 'function') return candidate.getTransactionContext() != null
  } catch {
    return false
  }
  return false
}

const ENCRYPTION_MAP_TABLE = 'encryption_maps'
const flushedExplicitTransactions = new WeakSet<object>()

type FlushedChangeSet = { meta?: { tableName?: string; collection?: string } }

/**
 * Whether a flush wrote an encryption map, the only write that can change an encryption policy.
 * Every other flush keeps the policies already read in this bounded request, instead of reading them
 * again after each write. Map writers that bypass the unit of work (`upsertCanonicalEncryptionMap`,
 * `invalidateMap`) drop the memos themselves. When the change sets cannot be read, assume a map
 * was written.
 */
function flushWroteEncryptionMap(args: FlushEventArgs): boolean {
  const uow = (args as { uow?: { getChangeSets?: () => FlushedChangeSet[] } }).uow
  if (typeof uow?.getChangeSets !== 'function') return true
  return uow.getChangeSets().some((changeSet) => {
    const table = changeSet.meta?.tableName ?? changeSet.meta?.collection
    return typeof table !== 'string' || table.split('.').pop() === ENCRYPTION_MAP_TABLE
  })
}

export class TenantEncryptionSubscriber implements EventSubscriber<any> {
  constructor(private readonly service: TenantDataEncryptionService) {}

  getSubscribedEntities() {
    return [] // listen to all entities
  }

  private resolveMeta(
    meta: EntityMetadata<any> | undefined,
    entity: Record<string, unknown>,
    em?: { getMetadata?: () => any },
  ): EntityMetadata<any> | undefined {
    if (meta) return meta
    const ctor = (entity as any)?.constructor
    const name = ctor?.name
    const registry = em?.getMetadata?.()
    if (!registry || !name) return meta
    try { return registry.find?.(name) } catch {}
    try { return registry.find?.(ctor) } catch {}
    try { return registry.get?.(name) } catch {}
    try { return registry.get?.(ctor) } catch {}
    try {
      const entries = listEntityMetadataFromRegistry(registry)
      const match = entries.find(
        (m: any) =>
          m?.className === name ||
          m?.name === name ||
          m?.entityName === name ||
          m?.collection === ctor?.prototype?.__meta?.tableName ||
          m?.tableName === ctor?.prototype?.__meta?.tableName,
      )
      if (match) return match as EntityMetadata<any>
    } catch {
      // best-effort
    }
    return meta
  }

  private resolveEntityId(meta: EntityMetadata<any> | undefined): string | null {
    try {
      return resolveEntityIdFromMetadata(meta)
    } catch {
      return null
    }
  }

  private restoreDecryptedJsonColumns(
    target: Record<string, unknown>,
    meta: EntityMetadata<any> | undefined,
  ) {
    const properties = meta?.properties
    if (!properties || typeof properties !== 'object') return
    for (const [propertyName, prop] of Object.entries(properties)) {
      if (!isJsonColumnProperty(prop)) continue
      const value = target[propertyName]
      if (typeof value !== 'string') continue
      const parsed = parseDecryptedFieldValue(value)
      if (parsed !== value) target[propertyName] = parsed
    }
  }

  private syncOriginalEntityData(
    target: Record<string, unknown>,
    meta: EntityMetadata<any> | undefined,
    em?: { getComparator?: () => any },
  ) {
    const helper = (target as any)?.__helper
    if (!helper || typeof helper !== 'object') return

    // Prefer MikroORM comparator snapshot so change detection uses the expected shape.
    try {
      const comparator = em?.getComparator?.()
      if (comparator?.prepareEntity) {
        helper.__originalEntityData = comparator.prepareEntity(target)
        helper.__touched = false
        return
      }
    } catch (err) {
      debug('⚪️ subscriber.sync_original.comparator_failed', {
        entity: meta?.className || meta?.name,
        message: (err as Error)?.message ?? String(err),
      })
    }

    // Fallback: shallow snapshot of scalar/owner props to keep entities clean without comparator.
    const properties = meta?.properties ? Object.values(meta.properties) : []
    if (properties.length === 0) return
    const snapshot: Record<string, unknown> = { ...(helper.__originalEntityData ?? {}) }
    for (const prop of properties) {
      if ([ReferenceKind.ONE_TO_MANY, ReferenceKind.MANY_TO_MANY].includes((prop as any).kind)) continue
      const name = (prop as any).name
      if (typeof name !== 'string' || !name.length) continue
      snapshot[name] = (target as Record<string, unknown>)[name]
    }
    helper.__originalEntityData = snapshot
    helper.__touched = false
  }

  /**
   * Reports whether a managed entity currently carries un-flushed changes relative to its load
   * baseline, using MikroORM's own comparator so the verdict matches the change-set computer that
   * runs at flush time. Used to avoid re-baselining (and thereby discarding) pending writes when a
   * decrypt pass traverses back into an entity a command already mutated.
   */
  private hasPendingChanges(
    target: Record<string, unknown>,
    meta: EntityMetadata<any> | undefined,
    em?: { getComparator?: () => any },
  ): boolean {
    const helper = (target as any)?.__helper
    if (!helper || typeof helper !== 'object') return false
    const original = helper.__originalEntityData
    if (!original) return false
    const entityName = meta?.className || meta?.name
    try {
      const comparator = em?.getComparator?.()
      if (entityName && comparator?.prepareEntity) {
        const current = comparator.prepareEntity(target)
        if (typeof comparator.matching === 'function') {
          return !comparator.matching(entityName, original, current)
        }
        if (typeof comparator.diffEntities === 'function') {
          const diff = comparator.diffEntities(entityName, original, current)
          return !!diff && Object.keys(diff).length > 0
        }
      }
    } catch (err) {
      debug('⚪️ subscriber.pending_changes.compare_failed', {
        entity: entityName,
        message: (err as Error)?.message ?? String(err),
      })
    }
    return helper.__touched === true
  }

  /**
   * Takes the write decision for a row before anything is decrypted or sealed (D15). Encrypted
   * fields are resolved first, so entities with no encrypted fields are never blocked. Without a
   * write key an update that sets an encrypted field, or a create with a non-null encrypted field,
   * throws under `reject`; otherwise the decision carries no key and the row is left as is.
   */
  private async decideWrite(
    target: Record<string, unknown>,
    meta: EntityMetadata<any> | undefined,
    em?: { getMetadata?: () => any; getComparator?: () => any },
    changeSet?: { payload?: Record<string, unknown> },
  ): Promise<DecidedWrite | null> {
    if (!isTenantDataEncryptionEnabled()) {
      debug('⚪️ subscriber.skip', { reason: 'disabled', entity: meta?.className || meta?.name })
      return null
    }
    const resolvedMeta = this.resolveMeta(meta, target, em)
    const entityId = this.resolveEntityId(resolvedMeta)
    if (!entityId) {
      debug('⚠️ subscriber.encrypt.skip.entity_id_missing', {
        metaName: resolvedMeta?.className || resolvedMeta?.name,
        table: (resolvedMeta as any)?.tableName,
      })
      return null
    }
    const scope = resolveScope(target)
    if (!this.hasWriteDecisionMethods()) {
      const decision = await this.decideLegacyWrite(entityId, scope, em as EntityManager | undefined)
      return { entityId, scope, decision, meta: resolvedMeta, legacy: true }
    }
    // Hand the flushing EntityManager to the policy read so it runs on this
    // transaction's own connection instead of acquiring a second pooled one
    // (an uncached lookup from inside an open write transaction deadlocks the
    // pool once every slot is held by such a transaction).
    const decision = await this.service.resolveWriteDecision(entityId, target, scope, {
      changeSet: changeSet ?? null,
      em: em as EntityManager | undefined,
    })
    return { entityId, scope, decision, meta: resolvedMeta, legacy: false }
  }

  private hasWriteDecisionMethods(): boolean {
    const candidate = this.service as Partial<Pick<TenantDataEncryptionService, 'resolveWriteDecision' | 'sealWithWriteDecision'>>
    return typeof candidate.resolveWriteDecision === 'function' && typeof candidate.sealWithWriteDecision === 'function'
  }

  /**
   * The D42 bridge for a replacement service without `resolveWriteDecision`/`sealWithWriteDecision`:
   * a row with encrypted fields (looked up regardless of runtime health) has its key checked with
   * `requireServiceWriteDek`, so under `reject` a write without a key throws and under `plaintext`
   * the row is left as is. A replacement without `getEncryptedFieldNames` is not pre-checked.
   */
  private async decideLegacyWrite(entityId: string, scope: Scope, em: EntityManager | undefined): Promise<LegacyWriteDecision> {
    const fieldSource = this.service as Partial<Pick<TenantDataEncryptionService, 'getEncryptedFieldNames'>>
    if (typeof fieldSource.getEncryptedFieldNames !== 'function') {
      return { fields: [], keyId: null, writeDek: null, preChecked: false }
    }
    const fields = await fieldSource.getEncryptedFieldNames(entityId, scope.tenantId, scope.organizationId, {
      ignoreRuntimeHealth: true,
      em,
    })
    if (!fields.length) return { fields, keyId: null, writeDek: null, preChecked: false }
    const keyId = resolveEncryptionKeyId(entityId, resolveDeclaredEncryptionKeyScope(entityId), scope.tenantId)
    const writeDek = await requireServiceWriteDek(this.service, keyId)
    return { fields, keyId, writeDek, preChecked: true }
  }

  private resolveSinglePrimaryKey(
    meta: EntityMetadata<any> | undefined,
    target: Record<string, unknown>,
  ): { propName: string; columnName: string; value: string | null; prop: Record<string, unknown> | undefined } | null {
    const primaryKeys = Array.isArray(meta?.primaryKeys) ? meta.primaryKeys : []
    if (primaryKeys.length !== 1) return null
    const propName = String(primaryKeys[0])
    const prop = (meta?.properties as Record<string, any> | undefined)?.[propName]
    const columnName = typeof prop?.fieldName === 'string' && prop.fieldName.length
      ? prop.fieldName
      : Array.isArray(prop?.fieldNames) && typeof prop.fieldNames[0] === 'string' && prop.fieldNames[0].length
        ? prop.fieldNames[0]
        : toSnakeCase(propName)
    const raw = target[propName]
    const value = typeof raw === 'string'
      ? (raw.trim() || null)
      : (typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : null)
    return { propName, columnName, value, prop }
  }

  private ensureCreatePrimaryKey(
    target: Record<string, unknown>,
    meta: EntityMetadata<any> | undefined,
    changeSet?: { payload?: Record<string, unknown> },
  ): string | null {
    const pk = this.resolveSinglePrimaryKey(meta, target)
    if (!pk) return null
    if (pk.value) return pk.value
    const prop = pk.prop
    if (!prop || typeof prop !== 'object') return null
    const type = typeof prop.type === 'string' ? prop.type.toLowerCase() : ''
    const columnTypes = Array.isArray(prop.columnTypes) ? prop.columnTypes : []
    const isUuid = type === 'uuid' || columnTypes.some((entry) => typeof entry === 'string' && entry.toLowerCase() === 'uuid')
    const defaultRaw = typeof prop.defaultRaw === 'string' ? prop.defaultRaw.toLowerCase() : ''
    const autoGeneratesUuid =
      defaultRaw.includes('gen_random_uuid')
      || defaultRaw.includes('uuid_generate_v4')
      || (defaultRaw === '' && prop.autoincrement !== true)
    if (!isUuid || !autoGeneratesUuid) return null
    const generated = crypto.randomUUID()
    target[pk.propName] = generated
    if (changeSet && typeof changeSet === 'object') {
      const payloadObj = typeof changeSet.payload === 'object' && changeSet.payload
        ? (changeSet.payload as Record<string, unknown>)
        : ((changeSet.payload = {}) as Record<string, unknown>)
      payloadObj[pk.columnName] = generated
    }
    return generated
  }

  private assertNoInjectedCiphertextChange(
    target: Record<string, unknown>,
    decided: DecidedWrite,
    changeSet?: { payload?: Record<string, unknown> },
  ): void {
    const changes = changeSet?.payload
    if (!changes || typeof changes !== 'object') return
    const original = ((target as any)?.__helper?.__originalEntityData ?? null) as Record<string, unknown> | null
    const metaProps = (decided.meta?.properties ?? {}) as Record<string, any>
    for (const field of decided.decision.fields) {
      const camel = field.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
      const snake = toSnakeCase(field)
      const prop = metaProps[field] ?? metaProps[camel] ?? metaProps[snake]
      const colName = typeof prop?.fieldName === 'string' && prop.fieldName.length
        ? prop.fieldName
        : Array.isArray(prop?.fieldNames) && typeof prop.fieldNames[0] === 'string'
          ? prop.fieldNames[0]
          : snake
      const changeKey = Object.prototype.hasOwnProperty.call(changes, colName)
        ? colName
        : Object.prototype.hasOwnProperty.call(changes, field)
          ? field
          : Object.prototype.hasOwnProperty.call(changes, camel)
            ? camel
            : Object.prototype.hasOwnProperty.call(changes, snake)
              ? snake
              : null
      if (!changeKey) continue
      const nextValue = changes[changeKey]
      if (!isEncryptedPayloadShape(nextValue)) continue
      const originalValue = original
        ? (original[prop?.name ?? field] ?? original[camel] ?? original[snake] ?? original[colName])
        : undefined
      if (originalValue === nextValue) continue
      const recordId = this.resolveSinglePrimaryKey(decided.meta, target)?.value ?? null
      if (hasMatchingProcessSealReceipt(nextValue, {
        entityId: decided.entityId,
        field,
        keyId: decided.decision.keyId,
        recordId,
      })) {
        continue
      }
      logger.error('Refusing to persist a newly supplied encrypted envelope on update', { entityId: decided.entityId, field })
      throw new TenantDataEncryptionError(
        TenantDataEncryptionErrorCode.WRONG_KEY,
        `[internal] Field "${field}" cannot accept an externally supplied encrypted payload.`,
      )
    }
  }

  private async encrypt(
    target: Record<string, unknown>,
    decided: DecidedWrite,
    em?: { getMetadata?: () => any; getComparator?: () => any },
    changeSet?: { payload?: Record<string, unknown> },
    options?: { rejectPreEncrypted?: boolean; recordId?: string | null },
  ) {
    const { entityId, scope } = decided
    const resolvedMeta = decided.meta
    if (!mayWrite(decided)) {
      debug('⚪️ subscriber.encrypt.skip.no-write-key', { entityId, keyId: decided.decision.keyId })
      return
    }
    const recordId = options?.recordId ?? this.resolveSinglePrimaryKey(resolvedMeta, target)?.value ?? null
    const encrypted = decided.legacy
      ? await this.service.encryptEntityPayload(entityId, target, scope.tenantId, scope.organizationId, {
          em: em as EntityManager | undefined,
          recordId,
          rejectPreEncrypted: options?.rejectPreEncrypted,
        })
      : await this.service.sealWithWriteDecision(entityId, target, scope, decided.decision, {
          em: em as EntityManager | undefined,
          recordId,
          rejectPreEncrypted: options?.rejectPreEncrypted,
        })
    const metaProps: Record<string, unknown> = resolvedMeta?.properties && typeof resolvedMeta.properties === 'object'
      ? resolvedMeta.properties
      : {}
    const payloadObj: Record<string, unknown> | null =
      changeSet && typeof changeSet === 'object'
        ? (typeof changeSet.payload === 'object' && changeSet.payload
            ? (changeSet.payload as Record<string, unknown>)
            : ((changeSet.payload = {}) as Record<string, unknown>))
        : null
    const updates: Record<string, unknown> = {}
    const columnNameFor = (propKey: string, prop: Record<string, unknown> | undefined): string => {
      try {
        if (prop && typeof prop === 'object') {
          const explicit = (prop as any)?.fieldName
          if (typeof explicit === 'string' && explicit.length) return explicit
          const name = (prop as any)?.name
          if (typeof name === 'string' && name.length) return name
        }
      } catch (err) {
        debug('⚠️ subscriber.column_name.resolve', {
          entityId,
          propKey,
          message: (err as Error)?.message ?? String(err),
        })
      }
      return toSnakeCase(propKey)
    }

    for (const [key, value] of Object.entries(encrypted)) {
      const prop = (metaProps as Record<string, any>)[key]
      if (!prop || typeof prop !== 'object') continue
      if ((target as Record<string, unknown>)[key] === value) continue
      updates[key] = value
    }
    if (Object.keys(updates).length === 0) return
    Object.assign(target, updates)
    if (payloadObj) {
      try {
        const ensureColumnKey = (propKey: string, value: unknown) => {
          const columnName = columnNameFor(propKey, (metaProps as Record<string, any>)[propKey])
          const canonicalKey = columnName || toSnakeCase(propKey)
          const aliases = new Set(
            [propKey, toSnakeCase(propKey), columnName, columnName ? toSnakeCase(columnName) : undefined].filter(
              (v): v is string => typeof v === 'string' && v.length > 0,
            ),
          )
          for (const alias of aliases) {
            if (Object.prototype.hasOwnProperty.call(payloadObj, alias)) delete payloadObj[alias]
          }
          const finalKey = columnName || toSnakeCase(propKey)
          payloadObj[finalKey] = value
        }
        for (const key of Object.keys(updates)) {
          ensureColumnKey(key, updates[key])
        }
      } catch (err) {
        debug('⚠️ subscriber.payload.normalize.error', {
          entityId,
          message: (err as Error)?.message ?? String(err),
        })
      }
    }
  }

  async decryptEntityGraph(
    target: Record<string, unknown>,
    meta: EntityMetadata<any> | undefined,
    em?: { getMetadata?: () => any; getComparator?: () => any },
    opts: {
      syncOriginal?: boolean
      seen?: WeakSet<object>
      fallbackScope?: Scope
      refusalTallies?: Map<string, DecryptRefusalTally>
    } = {},
  ) {
    await this.decrypt(target, meta, em, opts)
  }

  /**
   * Scope handed to a loaded relation. The caller's tenant binding is inherited only through a parent
   * that carries a tenant of its own (and so already passed the binding): a tenant-less parent such as
   * a join row may legitimately link entities of several tenants, so its relations keep the caller's
   * scope as a key fallback but are not refused against it. Entities hydrated by the same read are
   * still checked against the caller directly in `onLoad`.
   */
  private resolveRelationFallback(
    fallbackScope: Scope | undefined,
    tenantId: string | null,
    organizationId: string | null,
  ): Scope {
    if (tenantId) {
      if (fallbackScope && fallbackScope.bindsTenant !== false) return fallbackScope
      return { tenantId, organizationId }
    }
    if (fallbackScope) return { ...fallbackScope, bindsTenant: false }
    return { tenantId: null, organizationId }
  }

  private async decrypt(
    target: Record<string, unknown>,
    meta: EntityMetadata<any> | undefined,
    em?: { getMetadata?: () => any; getComparator?: () => any },
    {
      syncOriginal = false,
      seen,
      fallbackScope,
      refusalTallies,
    }: {
      syncOriginal?: boolean
      seen?: WeakSet<object>
      fallbackScope?: Scope
      refusalTallies?: Map<string, DecryptRefusalTally>
    } = {},
  ) {
    const visited = seen ?? new WeakSet<object>()
    if (visited.has(target as object)) return
    visited.add(target as object)
    if (!isEncryptedReadEnabled(this.service)) {
      debug('⚪️ subscriber.skip', { reason: 'disabled', entity: meta?.className || meta?.name })
      return
    }
    const resolvedMeta = this.resolveMeta(meta, target, em)
    const entityId = this.resolveEntityId(resolvedMeta)
    if (!entityId) return
    const { tenantId, organizationId } = resolveScope(target)
    const decision = resolveDecryptScope({
      rowTenantId: tenantId,
      rowOrganizationId: organizationId,
      callerTenantId: fallbackScope?.bindsTenant === false ? null : fallbackScope?.tenantId ?? null,
      callerOrganizationId: fallbackScope?.organizationId ?? null,
    })
    if (!decision.decrypt) {
      const rowId = (target as { id?: unknown }).id
      if (refusalTallies) {
        const tally = refusalTallies.get(entityId) ?? new DecryptRefusalTally()
        refusalTallies.set(entityId, tally)
        tally.record(decision, rowId == null ? null : String(rowId))
      } else {
        const tally = new DecryptRefusalTally()
        tally.record(decision, rowId == null ? null : String(rowId))
        logger.warn(DECRYPT_REFUSAL_LOG_MESSAGE, tally.toLogContext(entityId))
      }
      return
    }
    const scopedTenantId = decision.tenantId ?? fallbackScope?.tenantId ?? null
    const scopedOrgId = decision.organizationId
    // Capture pending (un-flushed) changes BEFORE decrypt mutates the target. Re-baselining a
    // managed entity that a command already mutated would clear its dirty changeset and silently
    // drop the pending write (e.g. an undo handler that mutates an entity, then loads a related
    // encrypted entity whose deep-decrypt recurses back into the still-dirty entity before flush).
    const hadPendingChanges = syncOriginal ? this.hasPendingChanges(target, resolvedMeta, em as any) : false
    const recordId = this.resolveSinglePrimaryKey(resolvedMeta, target)?.value ?? null
    const decrypted = await this.service.decryptEntityPayload(entityId, target, scopedTenantId, scopedOrgId, {
      em: em as EntityManager | undefined,
      recordId,
    })
    Object.assign(target, decrypted)
    this.restoreDecryptedJsonColumns(target, resolvedMeta)
    if (syncOriginal && !hadPendingChanges) {
      this.syncOriginalEntityData(target, resolvedMeta, em as any)
    }
    const nextFallback = this.resolveRelationFallback(fallbackScope, tenantId, organizationId)
    // Best-effort deep decrypt for loaded relations so populated graphs get cleaned too.
    try {
      const extractEntities = (value: any): any[] => {
        if (!value) return []
        // MikroORM Collection wrapper — MUST be checked before the Reference branch: both wrappers
        // expose isInitialized(), but only a Collection exposes getItems(). Matching the Reference
        // branch first returned the Collection wrapper itself instead of its items, so collection
        // relations were never deep-decrypted and leaked ciphertext (issue #2744).
        if (typeof value === 'object' && typeof (value as any).isInitialized === 'function' && typeof (value as any).getItems === 'function') {
          try {
            return (value as any).isInitialized() ? (value as any).getItems() ?? [] : []
          } catch {
            return []
          }
        }
        // MikroORM Reference wrapper
        if (typeof value === 'object' && typeof (value as any).isInitialized === 'function') {
          try {
            if ((value as any).isInitialized()) {
              const unwrapped = typeof (value as any).unwrap === 'function' ? (value as any).unwrap() : (value as any).__entity ?? (value as any)
              if (unwrapped && typeof unwrapped === 'object') return [unwrapped]
            }
          } catch {
            // ignore
          }
          return []
        }
        if (Array.isArray(value)) return value
        if (typeof value === 'object') return [value]
        return []
      }
      const props = resolvedMeta?.properties ? Object.values(resolvedMeta.properties) : []
      for (const prop of props) {
        const kind = (prop as any)?.kind
        const name = (prop as any)?.name
        if (typeof name !== 'string' || !name.length) continue
        const value = (target as any)[name]
        if (!value) continue
        // Single-valued relation
        if ([ReferenceKind.MANY_TO_ONE, ReferenceKind.ONE_TO_ONE].includes(kind)) {
          const nestedEntities = extractEntities(value)
          for (const nested of nestedEntities) {
            const nestedMeta = this.resolveMeta((nested as any).__meta ?? (nested as any).__helper?.__meta, nested, em)
            await this.decrypt(nested as Record<string, unknown>, nestedMeta, em, {
              syncOriginal: true,
              seen: visited,
              fallbackScope: nextFallback,
              refusalTallies,
            })
          }
          continue
        }
        // Collections
        if ([ReferenceKind.ONE_TO_MANY, ReferenceKind.MANY_TO_MANY].includes(kind)) {
          const items = extractEntities(value)
          for (const item of items) {
            if (!item || typeof item !== 'object') continue
            const nestedMeta = this.resolveMeta((item as any).__meta ?? (item as any).__helper?.__meta, item, em)
            await this.decrypt(item as Record<string, unknown>, nestedMeta, em, {
              syncOriginal: true,
              seen: visited,
              fallbackScope: nextFallback,
              refusalTallies,
            })
          }
        }
      }
    } catch (err) {
      // A failed statement aborts the surrounding Postgres transaction; swallowing it here would
      // only move the failure to the caller's next statement ("current transaction is aborted").
      if (isDatabaseError(err) && isInTransaction(em)) throw err
      if (isEncryptionUnavailableError(err)) throw err
      debug('⚠️ subscriber.deep_decrypt.error', {
        entityId,
        message: (err as Error)?.message ?? String(err),
      })
    }
  }

  async beforeCreate(args: EventArgs<any>) {
    const entity = args.entity as Record<string, unknown>
    const decided = await this.decideWrite(entity, args.meta, args.em, args.changeSet as any)
    if (!decided) return
    const recordId = decided.decision.fields.length && mayWrite(decided)
      ? this.ensureCreatePrimaryKey(entity, decided.meta, args.changeSet as any)
      : null
    await this.encrypt(entity, decided, args.em, args.changeSet as any, {
      rejectPreEncrypted: true,
      recordId,
    })
  }

  /**
   * Without a write key the row is left untouched: no decrypt (so an untouched encrypted field is
   * never written back decrypted) and no seal. With one, the row is decrypted and re-sealed.
   */
  async beforeUpdate(args: EventArgs<any>) {
    const entity = args.entity as Record<string, unknown>
    const decided = await this.decideWrite(entity, args.meta, args.em, args.changeSet as any)
    if (!decided || !mayWrite(decided)) return
    this.assertNoInjectedCiphertextChange(entity, decided, args.changeSet as any)
    await this.decrypt(entity, args.meta, args.em)
    await this.encrypt(entity, decided, args.em, args.changeSet as any)
  }

  /**
   * The row is already written: a value still sealed because its key is unavailable stays
   * sealed in memory instead of failing a write that has happened (D51).
   */
  async afterCreate(args: EventArgs<any>) {
    await this.decryptAfterWrite(args)
  }

  async afterUpdate(args: EventArgs<any>) {
    await this.decryptAfterWrite(args)
  }

  async afterUpsert(args: EventArgs<any>) {
    await this.decryptAfterWrite(args)
  }

  private async decryptAfterWrite(args: EventArgs<any>) {
    await runWithSealedReadsKept(() => this.decrypt(args.entity as Record<string, unknown>, args.meta, args.em, { syncOriginal: true }))
  }

  async onLoad(args: EventArgs<any>) {
    await this.decrypt(args.entity as Record<string, unknown>, args.meta, args.em, { syncOriginal: true, ...readCallerDecryptContext() })
  }

  afterFlush(args: FlushEventArgs) {
    const em = args.em as unknown as EntityManager
    // MikroORM restores the outer transaction before afterFlush. An implicit flush has none.
    const transaction = em.getTransactionContext?.()
    if (transaction) flushedExplicitTransactions.add(transaction)
    if (flushWroteEncryptionMap(args)) forgetEncryptionPolicyMemo(em)
    else forgetUnitOfWorkEncryptionPolicyMemo(em)
  }

  afterTransactionCommit(args: TransactionEventArgs) {
    if (args.transaction && flushedExplicitTransactions.delete(args.transaction)) {
      forgetEncryptionPolicyMemo(args.em as unknown as EntityManager)
    }
  }

  async afterFind(args: EventArgs<any> & { entities?: unknown[] }) {
    const entities = Array.isArray(args.entities) ? args.entities : []
    for (const entity of entities) {
      await this.decrypt(entity as Record<string, unknown>, args.meta, args.em, { syncOriginal: true, ...readCallerDecryptContext() })
    }
  }
}

export function registerTenantEncryptionSubscriber(
  em: { getEventManager?: () => { registerSubscriber?: (subscriber: EventSubscriber<any>) => void } } | null | undefined,
  service: TenantDataEncryptionService,
): void {
  const eventManager = em?.getEventManager?.()
  if (!eventManager || typeof eventManager.registerSubscriber !== 'function') return
  if (registeredEventManagers.has(eventManager)) return
  eventManager.registerSubscriber(new TenantEncryptionSubscriber(service))
  registeredEventManagers.add(eventManager)
}

export async function decryptEntitiesWithFallbackScope(
  targets: unknown | unknown[],
  {
    em,
    tenantId,
    organizationId,
    encryptionService,
    refusalTallies = new Map<string, DecryptRefusalTally>(),
  }: {
    em: { getMetadata?: () => any; getComparator?: () => any }
    tenantId?: string | null
    organizationId?: string | null
    encryptionService?: TenantDataEncryptionService | null
    refusalTallies?: Map<string, DecryptRefusalTally>
  },
): Promise<void> {
  if (!isTenantDataEncryptionEnabled()) return
  const list = Array.isArray(targets) ? targets : [targets]
  if (!list.length) return
  const service = encryptionService ?? resolveTenantEncryptionService(em as any)
  if (!service || !isEncryptedReadEnabled(service)) return
  const subscriber = getSubscriberForService(service)
  const fallback = toCallerScope(tenantId, organizationId)
  for (const entity of list) {
    if (!entity || typeof entity !== 'object') continue
    const meta = (entity as any).__meta ?? (entity as any).__helper?.__meta
    await subscriber.decryptEntityGraph(entity as Record<string, unknown>, meta, em as any, {
      syncOriginal: true,
      fallbackScope: fallback,
      refusalTallies,
    })
  }
  for (const [entityId, tally] of refusalTallies) {
    if (tally.refused === 0) continue
    logger.warn(DECRYPT_REFUSAL_LOG_MESSAGE, tally.toLogContext(entityId))
  }
}
