import type { EntityManager } from '@mikro-orm/core'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { decryptCustomFieldValue, encryptCustomFieldValue, resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import {
  MAX_CUSTOM_FIELD_KEYS_PER_RECORD,
  TOO_MANY_CUSTOM_FIELDS_ERROR,
} from '@open-mercato/shared/modules/entities/validation'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CustomFieldDef, CustomFieldValue } from '../data/entities'
import { loadScopedCustomFieldDefs } from './scoped-field-defs'
import { encryptCustomEntityDocument } from '@open-mercato/shared/lib/encryption/customEntityDoc'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'

const logger = createLogger('entities').child({ component: 'helpers' })

// Both setRecordCustomFields and setRecordCustomFieldsBatch treat a rollback
// failure and an onChanged callback failure as best-effort: the write itself
// already committed (or is being re-thrown for its own, more important,
// error), so neither should mask the original error or block the caller. They
// must still be observable rather than silently discarded (#10904 review).
// The telemetry runtime itself is called best-effort too: a throwing reporter
// must not reject an already-committed onChanged callback (which would block
// the next batch entry's callback) or mask a rollback failure's own original
// error, so any throw here is swallowed behind a warning log instead of
// propagating (#10904 re-review).
function reportBestEffortFailure(
  err: unknown,
  code: string,
  attributes: Record<string, string | number | boolean | undefined>,
) {
  try {
    getTelemetryRuntime()?.reportError(err, { module: 'entities', code, attributes })
  } catch (reportErr) {
    logger.warn('best-effort telemetry reporter threw while reporting a failure', {
      code,
      attributes,
      reportError: reportErr instanceof Error ? reportErr.message : String(reportErr),
    })
  }
}

/** @internal */
export async function encryptCustomEntityRecordDocument(
  em: EntityManager,
  opts: { entityId: string; organizationId: string | null; tenantId: string | null; doc: Record<string, unknown>; encryptionService?: TenantDataEncryptionService | null },
): Promise<Record<string, unknown>> {
  if (!isTenantDataEncryptionEnabled() || Object.keys(opts.doc).every((key) => key === 'id')) return opts.doc
  const definitions = await loadScopedCustomFieldDefs(em, opts)
  const fields = Array.from(definitions.values(), (definition) => ({
    key: definition.key,
    kind: definition.kind,
    encrypted: Boolean(definition.configJson?.encrypted),
  }))
  return encryptCustomEntityDocument(opts.doc, fields, opts.tenantId, resolveTenantEncryptionService(em, opts.encryptionService))
}

type Primitive = string | number | boolean | null | undefined
type PrimitiveOrArray = Primitive | Primitive[]

export type SetRecordCustomFieldsOptions = {
  entityId: string
  recordId: string
  organizationId?: string | null
  tenantId?: string | null
  values: Record<string, PrimitiveOrArray>
  // When true (default), try to use field definitions to decide storage column
  preferDefs?: boolean
  // Optional: notify external systems (e.g., indexing) when values changed
  onChanged?: (payload: { entityId: string; recordId: string; organizationId: string | null; tenantId: string | null }) => Promise<void> | void
  // Optional: re-use an existing tenant encryption service instance
  encryptionService?: TenantDataEncryptionService | null
  // When true, additionally scope the reconciling delete/lookup by organizationId,
  // restoring the pre-#5970 organization pin. Default false relies on `recordId`
  // being unique across organizations for a given entityId — true for every
  // ORM-backed entity, where recordId is the record's own primary key. That
  // invariant does not hold for `custom_entities_storage` records written under
  // `ENTITIES_BACKCOMPAT_EAV_FOR_CUSTOM`: the table upserts on
  // `(entity_type, entity_id, organization_id)`, so the same id can be a live
  // record in two organizations of one tenant, and an organization-agnostic
  // delete could remove another organization's values (#6034 review). Callers
  // writing those records must pass pinOrganizationId: true.
  pinOrganizationId?: boolean
}

function columnFromKind(kind: string): keyof CustomFieldValue {
  switch (kind) {
    case 'text':
    case 'select':
    case 'currency':
    case 'dictionary':
    case 'phone':
      return 'valueText'
    case 'multiline':
      return 'valueMultiline'
    case 'integer':
      return 'valueInt'
    case 'float':
      return 'valueFloat'
    case 'boolean':
      return 'valueBool'
    default:
      return 'valueText'
  }
}

function columnFromJsValue(v: Primitive): keyof CustomFieldValue {
  if (v === null || v === undefined) return 'valueText'
  if (typeof v === 'boolean') return 'valueBool'
  if (typeof v === 'number') return Number.isInteger(v) ? 'valueInt' : 'valueFloat'
  return 'valueText'
}

// Clears all value columns to avoid leftovers on update
function clearValueColumns(cf: CustomFieldValue) {
  cf.valueText = null
  cf.valueMultiline = null
  cf.valueInt = null
  cf.valueFloat = null
  cf.valueBool = null
}

function valueFromRow(row: CustomFieldValue): Primitive {
  if (row.valueMultiline != null) return row.valueMultiline
  if (row.valueText != null) return row.valueText
  if (row.valueInt != null) return row.valueInt
  if (row.valueFloat != null) return row.valueFloat
  if (row.valueBool != null) return row.valueBool
  return null
}

// Keeps the value the caller's own scope already holds when the echoed array contains it,
// so a save that never touched the field does not swap in another organization's value.
function pickSingleValue(candidates: Primitive[], currentValue: unknown): Primitive {
  if (currentValue != null) {
    const kept = candidates.find((candidate) => candidate != null && String(candidate) === String(currentValue))
    if (kept !== undefined) return kept
  }
  const present = candidates.filter((candidate) => candidate != null)
  return present.length ? present[present.length - 1] : null
}

// Shared per-record value-row computation behind setRecordCustomFields and
// setRecordCustomFieldsBatch: given the definitions and existing rows a caller
// already loaded (once, for one record or for a whole batch), figures out the
// delete/create/update plan for THIS record's keys only. Never flushes or
// deletes stale rows beyond what this record's own fieldKey set touches, so
// the two callers' single shared flush boundary stays correct either way.
async function buildRecordCustomFieldUpdates(params: {
  entityId: string
  recordId: string
  organizationId: string | null
  tenantId: string | null
  values: Record<string, PrimitiveOrArray>
  defsByKey: Map<string, CustomFieldDef> | undefined
  existingRowsByKey: Map<string, CustomFieldValue[]>
  reconcileScopeFilter: Record<string, unknown>
  em: EntityManager
  getEncryptionService: () => TenantDataEncryptionService | null
  encryptionCache: Map<string | null, string | null>
}): Promise<CustomFieldValue[]> {
  const {
    entityId, recordId, organizationId, tenantId, values, defsByKey,
    existingRowsByKey, reconcileScopeFilter, em, getEncryptionService, encryptionCache,
  } = params
  const toPersist: CustomFieldValue[] = []
  const keys = Object.keys(values)
  for (const fieldKey of keys) {
    const raw = values[fieldKey]
    if (raw === undefined) continue

    const def = defsByKey?.get(fieldKey)
    const encrypted = Boolean(def?.configJson && (def as any).configJson?.encrypted)
    // A single-value definition never stores an array. One arrives when the detail read
    // returned the duplicate rows #5970 left behind as an array and a form echoed it back
    // unchanged; treating it as a multi-value replacement re-creates every duplicate under
    // the caller's organization (#6468). Collapse it to one value so the scalar branch
    // below reconciles the duplicates away.
    const collapseToSingle = Array.isArray(raw) && Boolean(def) && (def as any).configJson?.multi !== true
    const isArray = (Array.isArray(raw) && !collapseToSingle)
      || (raw === null && def?.configJson?.multi === true)
    // When array (multi-value): replace all existing rows for the key. Delete
    // first, then create replacements, all inside the transaction opened above.
    // Creating rows before a native delete can auto-flush and delete the new
    // values; mixing em.remove(stale) with new rows for the same EAV scope was
    // observed to commit an empty set under MikroORM v7. The explicit order keeps
    // the replacement atomic without letting old-row cleanup target new rows.
    if (isArray) {
      const arr = Array.isArray(raw) ? raw.filter((value) => value != null) : []
      // Reconciling delete (see tenantScopeFilter/reconcileScopeFilter): pinning
      // organizationId here left the rows written under the record's PREVIOUS
      // organization alive next to the replacements, and the Query Engine's value join
      // does not filter organization_id, so both generations answered the same lookup
      // (#5970) — unless the caller opted into pinOrganizationId because its recordId
      // is not unique across organizations.
      await em.nativeDelete(CustomFieldValue, { entityId, recordId, fieldKey, ...reconcileScopeFilter })
      for (const val of arr) {
        const col: keyof CustomFieldValue = encrypted ? 'valueText' : def ? columnFromKind(def.kind) : columnFromJsValue(val)
        const cf = em.create(CustomFieldValue, { entityId, recordId, organizationId, tenantId, fieldKey, createdAt: new Date() })
        clearValueColumns(cf)
        const stored = encrypted
          ? await encryptCustomFieldValue(val, tenantId, getEncryptionService(), encryptionCache, { entityId, fieldKey })
          : val
        switch (col) {
          case 'valueText': cf.valueText = stored == null ? null : String(stored); break
          case 'valueMultiline': cf.valueMultiline = stored == null ? null : String(stored); break
          case 'valueInt': cf.valueInt = stored == null ? null : Number(stored); break
          case 'valueFloat': cf.valueFloat = stored == null ? null : Number(stored); break
          case 'valueBool': cf.valueBool = stored == null ? null : Boolean(stored); break
          default: cf.valueText = stored == null ? null : String(stored); break
        }
        toPersist.push(cf)
      }
      continue
    }

    // Same reconciliation as the multi-value branch (see tenantScopeFilter): reuse the row
    // already in the caller's exact scope and drop every other reachable row as stale, so a
    // row left behind by a previous organization — and same-scope duplicates from two writes
    // that both missed the lookup — cannot survive (#5970). The rows were prefetched above for
    // this logical key; picking the survivor in JS rather than narrowing the query keeps NULL
    // organizations out of SQL three-valued logic, where an inequality predicate would
    // silently spare exactly the stale rows this is meant to remove.
    const existingRows = existingRowsByKey.get(fieldKey) ?? []
    // A soft-deleted row is never the survivor: writing the new value onto it would leave
    // deleted_at set, hiding the field from loadCustomFieldValues while the live row it
    // replaced goes into staleIds. Tombstones still get deleted as stale — the Query
    // Engine's join does not filter deleted_at, so one left behind would answer reads.
    let cf = existingRows.find((row) => !row.deletedAt
      && (row.organizationId ?? null) === organizationId
      && (row.tenantId ?? null) === tenantId) ?? null
    const currentValue = collapseToSingle && raw.some((candidate) => candidate != null) && cf
      ? await decryptCustomFieldValue(valueFromRow(cf), tenantId, encrypted ? getEncryptionService() : null, encryptionCache, {
        kind: def?.kind ?? null,
        writeContext: encrypted ? { entityId, fieldKey } : undefined,
      })
      : undefined
    const value: Primitive = collapseToSingle
      ? pickSingleValue(raw as Primitive[], currentValue)
      : raw as Primitive
    const column: keyof CustomFieldValue = encrypted ? 'valueText' : def ? columnFromKind(def.kind) : columnFromJsValue(value)
    const storedValue = encrypted && value != null
      ? await encryptCustomFieldValue(value, tenantId, getEncryptionService(), encryptionCache, { entityId, fieldKey })
      : value
    const staleIds = existingRows.filter((row) => row !== cf).map((row) => row.id)
    if (staleIds.length) await em.nativeDelete(CustomFieldValue, { id: { $in: staleIds } })
    if (!cf) {
      cf = em.create(CustomFieldValue, { entityId, recordId, organizationId, tenantId, fieldKey, createdAt: new Date() })
      toPersist.push(cf)
    }
    clearValueColumns(cf)
    switch (column) {
      case 'valueText':
        cf.valueText = (storedValue as Primitive) == null ? null : String(storedValue as Primitive)
        break
      case 'valueMultiline':
        cf.valueMultiline = (storedValue as Primitive) == null ? null : String(storedValue as Primitive)
        break
      case 'valueInt':
        cf.valueInt = (storedValue as Primitive) == null ? null : Number(storedValue as Primitive)
        break
      case 'valueFloat':
        cf.valueFloat = (storedValue as Primitive) == null ? null : Number(storedValue as Primitive)
        break
      case 'valueBool':
        cf.valueBool = (storedValue as Primitive) == null ? null : Boolean(storedValue as Primitive)
        break
      default:
        cf.valueText = (storedValue as Primitive) == null ? null : String(storedValue as Primitive)
        break
    }
  }
  return toPersist
}

function scalarKeysOf(values: Record<string, PrimitiveOrArray>, defsByKey: Map<string, CustomFieldDef> | undefined): string[] {
  return Object.keys(values).filter((key) => {
    const raw = values[key]
    if (raw === undefined) return false
    const def = defsByKey?.get(key)
    const collapseToSingle = Array.isArray(raw) && def !== undefined && def.configJson?.multi !== true
    const isArray = (Array.isArray(raw) && !collapseToSingle)
      || (raw === null && def?.configJson?.multi === true)
    return !isArray
  })
}

export async function setRecordCustomFields(
  em: EntityManager,
  opts: SetRecordCustomFieldsOptions,
): Promise<void> {
  const { entityId, recordId, values } = opts
  const organizationId = opts.organizationId ?? null
  const tenantId = opts.tenantId ?? null
  const preferDefs = opts.preferDefs !== false

  let defsByKey: Map<string, CustomFieldDef> | undefined
  if (preferDefs) {
    defsByKey = await loadScopedCustomFieldDefs(em, { entityId, organizationId, tenantId })
  }

  let encryptionService: TenantDataEncryptionService | null | undefined
  const encryptionCache = new Map<string | null, string | null>()
  const getEncryptionService = () => {
    if (encryptionService !== undefined) return encryptionService
    encryptionService = resolveTenantEncryptionService(em as any, opts.encryptionService)
    return encryptionService
  }
  // A write owns every value row a reader in ITS OWN tenant scope could return for this
  // record: same logical key (entityId, recordId, fieldKey), any organization, and either
  // the caller's tenant or the instance-global NULL tenant — exactly what the Query Engine
  // matches. Organization is left out because the Query Engine's value join does not filter
  // it (engine.ts, the cf join and the EXISTS subquery), so a row from a scope the record
  // has left is indistinguishable from the live one (#5970). The query-index reader does
  // scope organization_id, but it never sees another organization's row for a record it is
  // indexing, so dropping the column here cannot widen what it returns.
  //
  // This relies on recordId being unique across organizations and tenants for a given
  // entityId — true of every ORM-backed caller, which passes the record's own primary key.
  // A caller that passed a per-organization natural key — or a recordId that is only unique
  // WITHIN an organization, as custom_entities_storage's EAV backcompat writes are — would
  // have one organization's write delete another's live rows. Those callers opt into
  // pinOrganizationId (see SetRecordCustomFieldsOptions) to restore the organization pin.
  //
  // Scope of the delete, precisely: another TENANT's own rows are never touched. Rows with a
  // NULL tenant are, deliberately — they are instance-global and answer every tenant's reads,
  // so leaving one behind would reproduce the very duplicate this reconciles. Spelled as an
  // explicit $or rather than `$in: [tenantId, null]` because SQL `IN (NULL)` never matches a
  // NULL row.
  const tenantScopeFilter = { $or: [{ tenantId }, { tenantId: null }] }
  const pinOrganizationId = opts.pinOrganizationId === true
  const reconcileScopeFilter = pinOrganizationId
    ? { organizationId, ...tenantScopeFilter }
    : tenantScopeFilter
  const keys = Object.keys(values)
  const presentKeyCount = keys.filter((key) => values[key] !== undefined).length
  if (preferDefs && presentKeyCount > MAX_CUSTOM_FIELD_KEYS_PER_RECORD) {
    throw new Error(TOO_MANY_CUSTOM_FIELDS_ERROR)
  }

  // Run the per-key delete+insert work inside ONE database transaction so a
  // multi-value replacement is atomic and isolated. The array branch deletes the
  // existing rows for a key and inserts the replacements; without an enclosing
  // transaction those can land in separate commit boundaries under MikroORM's
  // FlushMode.AUTO (a query elsewhere in the unit auto-flushes part of the work),
  // which intermittently left the field with the delete applied but the inserts
  // missing — the multi-select EDIT reverted to []. The single commit below makes
  // it all-or-nothing. We only open our own transaction when the caller has not
  // already started one (commands fork the request em and may run setCustomFields
  // outside their own withAtomicFlush tx); join an ambient transaction otherwise.
  const txEm = em as {
    begin?: () => Promise<void>
    commit?: () => Promise<void>
    rollback?: () => Promise<void>
    isInTransaction?: () => boolean
  }
  const txCapable =
    typeof txEm.begin === 'function' &&
    typeof txEm.commit === 'function' &&
    typeof txEm.rollback === 'function' &&
    typeof txEm.isInTransaction === 'function'
  const ownCustomFieldTransaction = txCapable && !txEm.isInTransaction!()
  if (ownCustomFieldTransaction) await txEm.begin!()
  try {
  // ONE value read for every key that takes the scalar branch, instead of one per key in the
  // loop below. The cost of writing a record's custom fields was linear in its key count in
  // sequential round trips: an entity with 24 defined keys spent ~18 of them here, which on a
  // bulk import is the dominant cost of the whole write path — the queries themselves are
  // ~1 ms each, it is their number that hurts.
  //
  // Only the SCALAR-branch keys are prefetched. The array branch replaces its key's rows
  // wholesale through `nativeDelete`, so a row loaded here for such a key would be a managed
  // entity standing behind a deleted row; the two sets are disjoint, so the loop below reads
  // exactly the rows it always did.
  //
  // The filter is the reconciliation scope, NOT the caller's exact scope: the scalar branch may
  // reuse a row from the caller's scope and delete every other reachable row as stale (#5970),
  // so the prefetch must load exactly the rows that branch would have loaded. A key that takes
  // the branch with an echoed array (single-value def, #6468) is prefetched too — it has to see
  // the duplicates it heals.
  //
  // It does move the auto-flush schedule, which this file cares about elsewhere: under
  // FlushMode.AUTO an `em.find` flushes only when the unit of work has a queued action for the
  // entity it queries, so the per-key lookups used to interleave N such trigger points with the
  // array branch's delete-then-insert. There is now exactly one, and it runs before this
  // function has dirtied anything.
  //
  // Bounded by MAX_CUSTOM_FIELD_KEYS_PER_RECORD (128) — but note that cap is only enforced above
  // when `preferDefs` is set.
  const scalarKeys = scalarKeysOf(values, defsByKey)
  const existingRowsByKey = new Map<string, CustomFieldValue[]>()
  if (scalarKeys.length > 0) {
    const existing = await em.find(CustomFieldValue, {
      entityId,
      recordId,
      fieldKey: { $in: scalarKeys },
      ...reconcileScopeFilter,
    })
    // Group in query order: the survivor search below keeps the first non-deleted row in the
    // caller's exact scope, which is the same row (and same undefined-order tie-break) the
    // per-key lookup produced.
    for (const row of existing) {
      const rows = existingRowsByKey.get(row.fieldKey)
      if (rows) rows.push(row)
      else existingRowsByKey.set(row.fieldKey, [row])
    }
  }
  const toPersist = await buildRecordCustomFieldUpdates({
    entityId, recordId, organizationId, tenantId, values, defsByKey,
    existingRowsByKey, reconcileScopeFilter, em, getEncryptionService, encryptionCache,
  })

  if (toPersist.length) em.persist(toPersist)
  await em.flush()
    if (ownCustomFieldTransaction) await txEm.commit!()
  } catch (err) {
    if (ownCustomFieldTransaction) {
      try {
        await txEm.rollback!()
      } catch (rollbackErr) {
        // Surface the original error, not a rollback failure — but still observe it.
        reportBestEffortFailure(rollbackErr, 'entities.custom_field_write_rollback_failed', { entityId, recordId })
      }
    }
    throw err
  }
  // Emit hook for indexing if requested (outside CRUD flows). Runs AFTER the
  // transaction commits so consumers observe the persisted rows.
  try {
    if (typeof opts.onChanged === 'function') {
      await opts.onChanged({ entityId, recordId, organizationId, tenantId })
    }
  } catch (onChangedErr) {
    // Non-blocking: the custom-field write already committed.
    reportBestEffortFailure(onChangedErr, 'entities.custom_field_on_changed_failed', { entityId, recordId })
  }
}

export type SetRecordCustomFieldsBatchEntry = {
  recordId: string
  values: Record<string, PrimitiveOrArray>
  onChanged?: SetRecordCustomFieldsOptions['onChanged']
  // See SetRecordCustomFieldsOptions.pinOrganizationId. Entries that pin and
  // entries that don't are prefetched/reconciled in separate scope groups so
  // one rare pinned caller never widens every other child's reconcile query.
  pinOrganizationId?: boolean
}

export type SetRecordCustomFieldsBatchOptions = {
  entityId: string
  organizationId?: string | null
  tenantId?: string | null
  preferDefs?: boolean
  encryptionService?: TenantDataEncryptionService | null
  items: SetRecordCustomFieldsBatchEntry[]
}

// Writes custom fields for N sibling records of the SAME entityId/organizationId/
// tenantId scope (e.g. every item on one shipment, every allocation on one payment)
// with ONE definition lookup and ONE flush instead of the N each would cost calling
// setRecordCustomFields in a loop — the per-request-size-dependent cost #10912 and
// the review on #10904 both flagged. Per-record write semantics (collapse rules,
// stale-row reconciliation, encryption) are identical to setRecordCustomFields,
// via the shared buildRecordCustomFieldUpdates helper; only the definition load,
// existing-row prefetch and final flush/transaction are batched across records.
export async function setRecordCustomFieldsBatch(
  em: EntityManager,
  opts: SetRecordCustomFieldsBatchOptions,
): Promise<void> {
  const { entityId, items } = opts
  if (!items.length) return
  if (items.length === 1) {
    const only = items[0]
    await setRecordCustomFields(em, {
      entityId,
      recordId: only.recordId,
      organizationId: opts.organizationId,
      tenantId: opts.tenantId,
      values: only.values,
      preferDefs: opts.preferDefs,
      onChanged: only.onChanged,
      encryptionService: opts.encryptionService,
      pinOrganizationId: only.pinOrganizationId,
    })
    return
  }

  const organizationId = opts.organizationId ?? null
  const tenantId = opts.tenantId ?? null
  const preferDefs = opts.preferDefs !== false

  let defsByKey: Map<string, CustomFieldDef> | undefined
  if (preferDefs) {
    defsByKey = await loadScopedCustomFieldDefs(em, { entityId, organizationId, tenantId })
  }

  let encryptionService: TenantDataEncryptionService | null | undefined
  const encryptionCache = new Map<string | null, string | null>()
  const getEncryptionService = () => {
    if (encryptionService !== undefined) return encryptionService
    encryptionService = resolveTenantEncryptionService(em, opts.encryptionService)
    return encryptionService
  }

  const tenantScopeFilter = { $or: [{ tenantId }, { tenantId: null }] }
  const pinnedScopeFilter = { organizationId, ...tenantScopeFilter }

  const txEm = em as {
    begin?: () => Promise<void>
    commit?: () => Promise<void>
    rollback?: () => Promise<void>
    isInTransaction?: () => boolean
  }
  const txCapable =
    typeof txEm.begin === 'function' &&
    typeof txEm.commit === 'function' &&
    typeof txEm.rollback === 'function' &&
    typeof txEm.isInTransaction === 'function'
  const ownCustomFieldTransaction = txCapable && !txEm.isInTransaction!()
  if (ownCustomFieldTransaction) await txEm.begin!()

  const allToPersist: CustomFieldValue[] = []
  try {
    const groups: Array<{ entries: SetRecordCustomFieldsBatchEntry[]; reconcileScopeFilter: Record<string, unknown> }> = [
      { entries: items.filter((item) => item.pinOrganizationId !== true), reconcileScopeFilter: tenantScopeFilter },
      { entries: items.filter((item) => item.pinOrganizationId === true), reconcileScopeFilter: pinnedScopeFilter },
    ]

    for (const group of groups) {
      if (!group.entries.length) continue
      let presentKeyCount = 0
      const scalarKeyUnion = new Set<string>()
      const scalarKeysByRecord = new Map<string, string[]>()
      for (const entry of group.entries) {
        presentKeyCount = Object.keys(entry.values).filter((key) => entry.values[key] !== undefined).length
        if (preferDefs && presentKeyCount > MAX_CUSTOM_FIELD_KEYS_PER_RECORD) {
          throw new Error(TOO_MANY_CUSTOM_FIELDS_ERROR)
        }
        const scalarKeys = scalarKeysOf(entry.values, defsByKey)
        scalarKeysByRecord.set(entry.recordId, scalarKeys)
        scalarKeys.forEach((key) => scalarKeyUnion.add(key))
      }

      const existingRowsByRecord = new Map<string, Map<string, CustomFieldValue[]>>()
      if (scalarKeyUnion.size > 0) {
        const recordIds = group.entries.map((entry) => entry.recordId)
        const existing = await em.find(CustomFieldValue, {
          entityId,
          recordId: { $in: recordIds },
          fieldKey: { $in: Array.from(scalarKeyUnion) },
          ...group.reconcileScopeFilter,
        })
        for (const row of existing) {
          let byKey = existingRowsByRecord.get(row.recordId)
          if (!byKey) {
            byKey = new Map<string, CustomFieldValue[]>()
            existingRowsByRecord.set(row.recordId, byKey)
          }
          const rows = byKey.get(row.fieldKey)
          if (rows) rows.push(row)
          else byKey.set(row.fieldKey, [row])
        }
      }

      for (const entry of group.entries) {
        const existingRowsByKey = existingRowsByRecord.get(entry.recordId) ?? new Map<string, CustomFieldValue[]>()
        const toPersist = await buildRecordCustomFieldUpdates({
          entityId,
          recordId: entry.recordId,
          organizationId,
          tenantId,
          values: entry.values,
          defsByKey,
          existingRowsByKey,
          reconcileScopeFilter: group.reconcileScopeFilter,
          em,
          getEncryptionService,
          encryptionCache,
        })
        allToPersist.push(...toPersist)
      }
    }

    if (allToPersist.length) em.persist(allToPersist)
    await em.flush()
    if (ownCustomFieldTransaction) await txEm.commit!()
  } catch (err) {
    if (ownCustomFieldTransaction) {
      try {
        await txEm.rollback!()
      } catch (rollbackErr) {
        // Surface the original error, not a rollback failure — but still observe it.
        reportBestEffortFailure(rollbackErr, 'entities.custom_field_write_rollback_failed', { entityId, recordCount: items.length })
      }
    }
    throw err
  }

  for (const entry of items) {
    if (typeof entry.onChanged !== 'function') continue
    try {
      await entry.onChanged({ entityId, recordId: entry.recordId, organizationId, tenantId })
    } catch (onChangedErr) {
      // Non-blocking: the custom-field write already committed.
      reportBestEffortFailure(onChangedErr, 'entities.custom_field_on_changed_failed', { entityId, recordId: entry.recordId })
    }
  }
}
