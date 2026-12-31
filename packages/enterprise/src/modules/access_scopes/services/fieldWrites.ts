import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  ACCESS_SCOPE_FIELD_HOOK_DI_KEY,
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  AccessSubjectRequiredError,
  assertAccessIdentifier,
  buildAccessSubject,
  getRouteFeatureContext,
  readSystemAuthActorReason,
  type PrincipalAccessSubject,
} from '@open-mercato/shared/lib/access'
import type {
  CommandInterceptorBeforeResult,
  CommandInterceptorContext,
  CommandInterceptorUndoContext,
} from '@open-mercato/shared/lib/commands/command-interceptor'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AccessScopeCommandDeclaration } from '../lib/declarations'
import { resolveGovernedField } from '../lib/fieldAccess'
import {
  ACCESS_SCOPE_FIELD_READ_ONLY,
  CUSTOM_FIELD_CONTAINERS,
  applyFieldWritePlan,
  fieldValuesEqual,
  fieldWriteInputChanges,
  hasGovernedValues,
  planFieldWrites,
  type FieldWriteRewrite,
  type FieldWriteTarget,
} from '../lib/fieldWrites'
import { defaultCreateWriteGuard, inferCommandAction, normalizeUndoSnapshot, readCommandTarget } from '../lib/recordInterceptors'
import { getAccessScopeEntityBindings, getAccessScopeRegistry, type AccessScopeEntityBindings } from '../lib/registry'
import { compareCodeUnits } from '../lib/resolution'
import { tableHasColumn } from '../lib/tableColumns'
import type { AccessScopeFieldAccessHook, FieldAccessResolver, WritableIdsResolver } from './accessScopeFieldHook'
import { isAccessScopeRecordQueryHook } from './accessScopeQueryHook'

export type FieldAccessResolverFactory = (
  container: AwilixContainer,
  entityId: string,
  tenantId: string,
  subject: PrincipalAccessSubject | null,
) => Promise<FieldAccessResolver | null>

export type FieldWriteTargetQuery = {
  entityId: string
  ids: readonly string[]
  tenantId: string
  fields: readonly string[]
  includeDeleted?: boolean
}

export type FieldWriteTargetLoader = (container: AwilixContainer, query: FieldWriteTargetQuery) => Promise<Map<string, FieldWriteTarget>>

export type FieldWriteGuardDeps = {
  commands: () => ReadonlyMap<string, AccessScopeCommandDeclaration & { moduleId: string }>
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  resolveFieldAccess: FieldAccessResolverFactory
  loadTargets: FieldWriteTargetLoader
}

type TenantDecryptor = {
  decryptEntityPayload?: (
    entityId: string,
    payload: Record<string, unknown>,
    tenantId: string | null,
    organizationId?: string | null,
    options?: { em?: EntityManager },
  ) => Promise<Record<string, unknown>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCustomField(field: string): boolean {
  return field.startsWith('cf:') || field.startsWith('cf_')
}

function readOrganizationValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export const defaultResolveFieldAccess: FieldAccessResolverFactory = async (container, entityId, tenantId, subject) => {
  const hook = tryResolve<Partial<AccessScopeFieldAccessHook>>(container, ACCESS_SCOPE_FIELD_HOOK_DI_KEY)
  if (typeof hook?.resolveFieldAccess !== 'function') return null
  return hook.resolveFieldAccess(entityId, tenantId, subject)
}

/**
 * Loads the organization and the stored values of the governed fields of each record: base columns through
 * the entity table (decrypted with the tenant encryption service) and custom fields through the custom-field
 * value store. Derived fields have no stored value. A record that is not found is absent from the map.
 */
export const defaultLoadFieldWriteTargets: FieldWriteTargetLoader = async (container, query) => {
  const targets = new Map<string, FieldWriteTarget>()
  if (query.ids.length === 0) return targets
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em || typeof em.getKysely !== 'function') {
    throw new Error('[internal] access_scopes field write checks require an EntityManager exposing getKysely()')
  }
  const table = resolveRegisteredEntityTableName(em, query.entityId)
  if (!table) throw new Error(`[internal] access_scopes cannot resolve the table of ${query.entityId}`)
  const columns = query.fields.filter((field) => !isCustomField(field)).map((field) => assertAccessIdentifier(field))
  const hasOrgColumn = typeof em.getMetadata === 'function' ? tableHasColumn(em, table, 'organization_id') : true
  const database = em.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  let selectQuery = database
    .selectFrom(table)
    .select(hasOrgColumn ? ['id', 'organization_id', ...columns] : ['id', ...columns])
    .where('id', 'in', [...query.ids])
    .where('tenant_id', '=', query.tenantId)
  if (typeof em.getMetadata === 'function' && tableHasColumn(em, table, 'deleted_at') && !query.includeDeleted) {
    selectQuery = selectQuery.where('deleted_at', 'is', null)
  }
  const rows = await selectQuery.execute()
  const decryptor = tryResolve<TenantDecryptor>(container, 'tenantEncryptionService')
  const customFields = query.fields.filter(isCustomField)
  const customValues = customFields.length > 0
    ? await loadCustomFieldValues({
      em,
      entityId: query.entityId as Parameters<typeof loadCustomFieldValues>[0]['entityId'],
      recordIds: rows.map((row) => String(row.id)),
      tenantIdByRecord: Object.fromEntries(rows.map((row) => [String(row.id), query.tenantId])),
      organizationIdByRecord: Object.fromEntries(rows.map((row) => [String(row.id), readOrganizationValue(row.organization_id)])),
      tenantFallbacks: [query.tenantId],
    })
    : {}
  for (const row of rows) {
    const id = String(row.id)
    const organizationId = readOrganizationValue(row.organization_id)
    let plain: Record<string, unknown> = row
    if (columns.length > 0 && typeof decryptor?.decryptEntityPayload === 'function') {
      try {
        plain = { ...row, ...(await decryptor.decryptEntityPayload(query.entityId, row, query.tenantId, organizationId, { em })) }
      } catch (error) {
        reportTelemetryError(error, { module: 'access_scopes', code: 'access_scopes.field_target_decrypt_failed' })
        throw error
      }
    }
    const stored: Record<string, unknown> = {}
    for (const column of columns) {
      if (Object.prototype.hasOwnProperty.call(plain, column)) stored[column] = plain[column]
    }
    const custom = customValues[id] ?? {}
    for (const field of customFields) {
      const bare = field.slice(3)
      for (const key of [`cf_${bare}`, `cf:${bare}`, bare]) {
        if (Object.prototype.hasOwnProperty.call(custom, key)) {
          stored[field] = custom[key]
          break
        }
      }
    }
    targets.set(id, { organizationId, stored })
  }
  return targets
}

/** Write scope of rows for `_access.canEdit`: the record type's declared write feature through the write rule. */
export function createWritableIdsResolver(container: AwilixContainer): WritableIdsResolver {
  return async (entityId, subject, ids) => {
    const hook = tryResolve<unknown>(container, ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
    if (!isAccessScopeRecordQueryHook(hook) || !hook.governs(entityId)) return null
    const writeFeature = getAccessScopeEntityBindings(entityId)?.relationship?.recordFeatures?.write
    if (!writeFeature) return null
    const guard = defaultCreateWriteGuard(container, { ...subject, requiredFeatures: [writeFeature] })
    try {
      return new Set(await guard.filterIds(entityId, ids))
    } catch (error) {
      if (error instanceof AccessSubjectRequiredError) return null
      throw error
    }
  }
}

export async function fieldReadOnlyError(keys: readonly string[]): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const message = translate('access_scopes.errors.fieldReadOnly', 'You cannot change this field.')
  const fields = [...keys].sort(compareCodeUnits)
  return new CrudHttpError(403, {
    error: message,
    code: ACCESS_SCOPE_FIELD_READ_ONLY,
    fields,
    details: { fields },
    fieldErrors: Object.fromEntries(fields.map((field) => [field, message])),
  })
}

function commandFieldSubject(context: CommandInterceptorContext): PrincipalAccessSubject | null {
  const routeContext = getRouteFeatureContext(context.request)
  return buildAccessSubject({
    auth: context.auth ?? undefined,
    requiredFeatures: [],
    effectiveOrganizationId: routeContext ? routeContext.effectiveOrganizationId : context.selectedOrganizationId,
  })
}

function createOrganizationOf(input: Record<string, unknown>, context: CommandInterceptorContext): string | null {
  const body = isRecord(input.body) ? input.body : null
  return readOrganizationValue(input.organizationId)
    ?? readOrganizationValue(body?.organizationId)
    ?? readOrganizationValue(context.selectedOrganizationId)
    ?? readOrganizationValue(context.auth?.orgId)
}

/**
 * Command interceptor for field policies (spec § Field access, Writes). For declared commands on record types
 * with field bindings: a value for a field the caller cannot edit in the record's company is 403
 * `ACCESS_SCOPE_FIELD_READ_ONLY`; the mask recomputed from the stored value, an omitted value, or (for visible
 * fields) the stored value itself counts as unchanged and is stripped: top-level keys through `removeInputKeys`,
 * entries of nested objects (custom-field containers, an HTTP-shaped `body`) by replacing that object in
 * `modifiedInput`. CRUD routes strip mask round-trips earlier through the field hook's `stripUnchangedFields`;
 * this interceptor stays as defense in depth for every other caller of the declared commands. Derived fields are never writable.
 * Bulk updates check every addressed record and never strip. Commands without a principal are not checked.
 */
export function createFieldWriteBefore(deps: FieldWriteGuardDeps = {
  commands: () => getAccessScopeRegistry().commands,
  bindingsOf: getAccessScopeEntityBindings,
  resolveFieldAccess: defaultResolveFieldAccess,
  loadTargets: defaultLoadFieldWriteTargets,
}) {
  return async (input: unknown, context: CommandInterceptorContext): Promise<CommandInterceptorBeforeResult | void> => {
    const declaration = deps.commands().get(context.commandId)
    if (!declaration || !context.auth || readSystemAuthActorReason(context.auth) || !isRecord(input)) return
    const entityId = declaration.entityId
    if ((deps.bindingsOf(entityId)?.fields ?? []).length === 0) return
    const action = inferCommandAction(context.commandId, declaration.action)
    if (action === 'delete') return
    const tenantId = readOrganizationValue(context.auth.tenantId) ?? readOrganizationValue(context.organizationScope?.tenantId)
    if (!tenantId) return
    const body = isRecord(input.body) ? input.body : null
    const access = await deps.resolveFieldAccess(context.container, entityId, tenantId, commandFieldSubject(context))
    if (!access) return
    const payloads = [input, ...(body ? [body] : [])]
    if (!payloads.some((payload) => hasGovernedValues(payload, access.governed))) return

    const fields = [...access.governed.keys()].filter((field) => !access.derived.has(field)).sort(compareCodeUnits)
    let targets: FieldWriteTarget[]
    let stripAllowed = true
    if (action === 'create') {
      targets = [{ organizationId: createOrganizationOf(input, context), stored: null }]
    } else {
      const target = readCommandTarget(declaration, input)
      const ids = target.kind === 'single' ? [target.id] : target.kind === 'bulk' ? target.ids : []
      const loaded = await deps.loadTargets(context.container, { entityId, ids, tenantId, fields })
      targets = ids.map((id) => loaded.get(id) ?? { organizationId: null, stored: {} })
      if (targets.length === 0) targets = [{ organizationId: null, stored: {} }]
      if (target.kind !== 'single') {
        stripAllowed = false
        targets = targets.map((entry) => ({ organizationId: entry.organizationId, stored: {} }))
      }
    }

    const denied = new Set<string>()
    let rootRewrites: FieldWriteRewrite[] = []
    let bodyRewrites: FieldWriteRewrite[] = []
    for (const target of targets) {
      const rootPlan = planFieldWrites(input, access, target)
      rootPlan.denied.forEach((key) => denied.add(key))
      if (stripAllowed) rootRewrites = rootPlan.rewrites
      if (!body) continue
      const bodyPlan = planFieldWrites(body, access, target)
      bodyPlan.denied.forEach((key) => denied.add(key))
      if (stripAllowed) bodyRewrites = bodyPlan.rewrites
    }
    if (denied.size > 0) throw await fieldReadOnlyError([...denied])
    if (rootRewrites.length === 0 && bodyRewrites.length === 0) return
    const { modifiedInput, removeInputKeys } = fieldWriteInputChanges(input, rootRewrites)
    if (body && bodyRewrites.length > 0) modifiedInput.body = applyFieldWritePlan(body, bodyRewrites)
    return {
      ...(Object.keys(modifiedInput).length > 0 ? { modifiedInput } : {}),
      ...(removeInputKeys.length > 0 ? { removeInputKeys } : {}),
    }
  }
}

function readUndoSnapshot(logEntry: unknown, key: 'before' | 'after'): Record<string, unknown> | null {
  const direct = isRecord(logEntry) ? logEntry[key === 'before' ? 'snapshotBefore' : 'snapshotAfter'] : null
  const undo = extractUndoPayload<Record<string, unknown>>(logEntry as Parameters<typeof extractUndoPayload>[0])
  const candidate = isRecord(direct) ? direct : (isRecord(undo?.[key]) ? undo[key] : null)
  const customKey = key === 'before' ? 'customBefore' : 'customAfter'
  const customCandidate = undo?.[customKey]
  const hasCustom = isRecord(customCandidate) || Array.isArray(customCandidate)
  if (!candidate && !hasCustom) return null
  const normalized = candidate ? normalizeUndoSnapshot(candidate) : {}
  if (!hasCustom) return normalized
  if (isRecord(customCandidate) && isRecord(normalized.customFields)) {
    return { ...normalized, customFields: { ...normalized.customFields, ...customCandidate } }
  }
  if (isRecord(customCandidate) && isRecord(normalized.customValues)) {
    return { ...normalized, customValues: { ...normalized.customValues, ...customCandidate } }
  }
  return { ...normalized, customFields: customCandidate }
}

function readGovernedCustomValues(
  snapshot: Record<string, unknown>,
  governed: ReadonlyMap<string, unknown>,
): Map<string, unknown> {
  const values = new Map<string, unknown>()
  const add = (key: string, value: unknown) => {
    const field = key.trim() ? resolveGovernedField(key.trim(), governed) : null
    if (field && isCustomField(field) && value !== undefined) values.set(field, value)
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (!CUSTOM_FIELD_CONTAINERS.has(key)) {
      if (isCustomField(key)) add(key, value)
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (isRecord(entry) && typeof entry.key === 'string') add(`cf:${entry.key.trim()}`, entry.value)
      }
    } else if (isRecord(value)) {
      for (const [customKey, customValue] of Object.entries(value)) add(`cf:${customKey.trim()}`, customValue)
    }
  }
  return values
}

/**
 * The governed custom fields that an undo empties: `buildCustomFieldResetMap` also resets the keys that only
 * the `after` snapshot carries, because the undone change set them for the first time.
 */
function readUndoClearedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown> | null,
  governed: ReadonlyMap<string, unknown>,
): Record<string, unknown> {
  if (!after) return {}
  const previous = readGovernedCustomValues(before, governed)
  const cleared: Record<string, unknown> = {}
  for (const [field, value] of readGovernedCustomValues(after, governed)) {
    if (!previous.has(field)) cleared[field] = Array.isArray(value) ? [] : null
  }
  return cleared
}

function isEmptyFieldValue(value: unknown): boolean {
  return value === null || value === undefined || (Array.isArray(value) && value.length === 0)
}

function readUndoRecordId(
  declaration: AccessScopeCommandDeclaration,
  undoContext: CommandInterceptorUndoContext,
  snapshotBefore: Record<string, unknown> | null,
): string | null {
  if (isRecord(undoContext.logEntry) && typeof undoContext.logEntry.resourceId === 'string' && undoContext.logEntry.resourceId.trim()) {
    return undoContext.logEntry.resourceId.trim()
  }
  if (snapshotBefore && typeof snapshotBefore.id === 'string' && snapshotBefore.id.trim()) {
    return snapshotBefore.id.trim()
  }
  const rawInput = isRecord(undoContext.input) && isRecord(undoContext.input.__redoInput)
    ? undoContext.input.__redoInput
    : undoContext.input
  const target = readCommandTarget(declaration, rawInput)
  return target.kind === 'single' ? target.id : null
}

function stripUnchangedUndoFields(
  snapshot: Record<string, unknown>,
  governed: ReadonlyMap<string, unknown>,
  stored: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(snapshot)) {
    if (CUSTOM_FIELD_CONTAINERS.has(key)) {
      if (Array.isArray(value)) {
        next[key] = value.filter((entry) => {
          if (!isRecord(entry) || typeof entry.key !== 'string') return true
          const trimmedKey = entry.key.trim()
          if (!trimmedKey) return true
          const field = resolveGovernedField(`cf:${trimmedKey}`, governed)
          if (!field || !Object.prototype.hasOwnProperty.call(stored, field)) return true
          return !fieldValuesEqual(entry.value, stored[field])
        })
        continue
      }
      if (isRecord(value)) {
        const filtered: Record<string, unknown> = {}
        for (const [customKey, customValue] of Object.entries(value)) {
          const trimmedKey = customKey.trim()
          const field = trimmedKey ? resolveGovernedField(`cf:${trimmedKey}`, governed) : null
          if (field && Object.prototype.hasOwnProperty.call(stored, field) && fieldValuesEqual(customValue, stored[field])) {
            continue
          }
          filtered[customKey] = customValue
        }
        next[key] = filtered
        continue
      }
    }
    const field = resolveGovernedField(key, governed)
    if (field && Object.prototype.hasOwnProperty.call(stored, field) && fieldValuesEqual(value, stored[field])) {
      continue
    }
    next[key] = value
  }
  return next
}

function isUndoOfOwnDelete(undoContext: CommandInterceptorUndoContext, context: CommandInterceptorContext): boolean {
  const logActor = isRecord(undoContext.logEntry) ? readOrganizationValue(undoContext.logEntry.actorUserId) : null
  if (!logActor) return false
  const callerIds = [
    readOrganizationValue(context.auth?.sub),
    readOrganizationValue(context.auth?.userId),
  ].filter((id): id is string => id !== null)
  return callerIds.includes(logActor)
}

/**
 * Blocks `undo` when restoring `snapshotBefore` would overwrite or empty a governed field
 * the caller cannot edit in the record's organization (H4).
 */
export function createFieldWriteBeforeUndo(deps: FieldWriteGuardDeps = {
  commands: () => getAccessScopeRegistry().commands,
  bindingsOf: getAccessScopeEntityBindings,
  resolveFieldAccess: defaultResolveFieldAccess,
  loadTargets: defaultLoadFieldWriteTargets,
}) {
  return async (
    undoContext: CommandInterceptorUndoContext,
    context: CommandInterceptorContext,
  ): Promise<CommandInterceptorBeforeResult | void> => {
    const declaration = deps.commands().get(context.commandId)
    if (!declaration || !context.auth || readSystemAuthActorReason(context.auth)) return
    const entityId = declaration.entityId
    if ((deps.bindingsOf(entityId)?.fields ?? []).length === 0) return
    const originalAction = inferCommandAction(context.commandId, declaration.action)
    if (originalAction === 'create') return
    const tenantId = readOrganizationValue(context.auth.tenantId) ?? readOrganizationValue(context.organizationScope?.tenantId)
    if (!tenantId) return
    const access = await deps.resolveFieldAccess(context.container, entityId, tenantId, commandFieldSubject(context))
    if (!access) return
    const snapshotBefore = readUndoSnapshot(undoContext.logEntry, 'before')
    if (!snapshotBefore) return
    const clearedFields = originalAction === 'delete'
      ? {}
      : readUndoClearedFields(snapshotBefore, readUndoSnapshot(undoContext.logEntry, 'after'), access.governed)
    if (Object.keys(clearedFields).length === 0 && !hasGovernedValues(snapshotBefore, access.governed)) return

    const fields = [...access.governed.keys()].filter((field) => !access.derived.has(field)).sort(compareCodeUnits)
    const targetId = readUndoRecordId(declaration, undoContext, snapshotBefore)
    const loaded = targetId
      ? await deps.loadTargets(context.container, {
        entityId,
        ids: [targetId],
        tenantId,
        fields,
        includeDeleted: originalAction === 'delete',
      })
      : new Map<string, FieldWriteTarget>()
    const loadedTarget = targetId ? loaded.get(targetId) : undefined
    if (originalAction === 'delete' && !loadedTarget && isUndoOfOwnDelete(undoContext, context)) {
      return
    }
    const target: FieldWriteTarget = loadedTarget ?? {
      organizationId: readOrganizationValue(snapshotBefore.organizationId) ?? readOrganizationValue(snapshotBefore.organization_id),
      stored: {},
    }
    const changedSnapshot = target.stored
      ? stripUnchangedUndoFields(snapshotBefore, access.governed, target.stored)
      : snapshotBefore
    const plan = planFieldWrites(changedSnapshot, access, target)
    // A field that is already empty stays as it is, so clearing it is not a write.
    const effectiveClears = Object.fromEntries(Object.entries(clearedFields)
      .filter(([field]) => !loadedTarget?.stored || !isEmptyFieldValue(loadedTarget.stored[field])))
    const denied = new Set([...plan.denied, ...planFieldWrites(effectiveClears, access, target).denied])
    if (denied.size === 0) return
    const error = await fieldReadOnlyError([...denied])
    const body = isRecord(error.body) ? error.body : { error: error.message }
    return {
      ok: false,
      status: error.status,
      body,
      message: typeof body.error === 'string' ? body.error : error.message,
    }
  }
}
