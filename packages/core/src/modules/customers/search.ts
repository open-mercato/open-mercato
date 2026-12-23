import type { QueryCustomFieldSource, QueryEngine } from '@open-mercato/shared/lib/query/types'
import type {
  SearchModuleConfig,
  SearchBuildContext,
  SearchResultPresenter,
  SearchResultLink,
  SearchIndexSource,
} from '@open-mercato/shared/modules/search'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CUSTOMER_INTERACTION_TASK_SOURCE, EXAMPLE_TODO_SOURCE } from './lib/interactionCompatibility'
import {
  buildCompanyCitationLabel,
  buildCustomerHref,
  buildDealCitationLabel,
  buildDealEditHref,
  buildDealHref,
  buildPersonCitationLabel,
} from './lib/recordLinks'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isCustomerProfileParentVerifiedActive } from '@open-mercato/core/modules/query_index/lib/document'
import { decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { defaultEncryptionMaps } from './encryption'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'

const logger = createLogger('customers')

// =============================================================================
// Context Types
// =============================================================================

type SearchContext = SearchBuildContext & {
  tenantId: string
  queryEngine?: QueryEngine
}

function assertTenantContext(ctx: SearchBuildContext): asserts ctx is SearchContext {
  if (typeof ctx.tenantId !== 'string' || ctx.tenantId.length === 0) {
    throw new Error('[search.customers] Missing tenantId in search build context')
  }
}

type CustomerProfileKind = 'person' | 'company'

type LoadedCustomerEntity = {
  entity: Record<string, unknown> | null
  customFields: Record<string, unknown>
}

// =============================================================================
// Caching
// =============================================================================

const MAX_CONTEXT_ENTITY_CACHE_ENTRIES = 64

// Per-indexing-context WeakMap caches so decrypted customer PII is never
// retained across indexing runs, tenants, or process lifetime and is GC'd
// once the SearchBuildContext completes. Null lookups are never cached.
const entityIdCache = new WeakMap<SearchBuildContext, Map<string, LoadedCustomerEntity>>()
const profileEntityCache = new WeakMap<SearchBuildContext, Partial<Record<CustomerProfileKind, LoadedCustomerEntity>>>()
const profileParentGoneCache = new WeakMap<Record<string, unknown>, Partial<Record<CustomerProfileKind, boolean>>>()
const todoCache = new WeakMap<Record<string, unknown>, unknown>()

function buildEntityCacheKey(ctx: SearchContext, entityId: string): string {
  return `${ctx.tenantId}:${ctx.organizationId ?? ''}:${entityId}`
}

function getContextEntityCache(ctx: SearchBuildContext): Map<string, LoadedCustomerEntity> {
  let cache = entityIdCache.get(ctx)
  if (!cache) {
    cache = new Map<string, LoadedCustomerEntity>()
    entityIdCache.set(ctx, cache)
  }
  return cache
}

function setContextEntityCache(ctx: SearchContext, entityId: string, loaded: LoadedCustomerEntity): void {
  const cache = getContextEntityCache(ctx)
  const key = buildEntityCacheKey(ctx, entityId)
  if (cache.has(key)) {
    cache.delete(key)
  } else if (cache.size >= MAX_CONTEXT_ENTITY_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, loaded)
}

// =============================================================================
// Query Configuration
// =============================================================================

const CUSTOMER_ENTITY_FIELDS = [
  'id',
  'kind',
  'display_name',
  'description',
  'primary_email',
  'primary_phone',
  'status',
  'lifecycle_stage',
  'owner_user_id',
  'source',
  'next_interaction_at',
  'next_interaction_name',
  'next_interaction_ref_id',
  'next_interaction_icon',
  'next_interaction_color',
  'organization_id',
  'tenant_id',
  'created_at',
  'updated_at',
  'deleted_at',
] satisfies string[]

const CUSTOMER_CUSTOM_FIELD_SOURCES: QueryCustomFieldSource[] = [
  {
    entityId: 'customers:customer_person_profile',
    table: 'customer_people',
    alias: 'person_profile',
    recordIdColumn: 'id',
    join: { fromField: 'id', toField: 'entity_id' },
  },
  {
    entityId: 'customers:customer_company_profile',
    table: 'customer_companies',
    alias: 'company_profile',
    recordIdColumn: 'id',
    join: { fromField: 'id', toField: 'entity_id' },
  },
]

// =============================================================================
// Helper Functions
// =============================================================================

function extractCustomFieldMap(source: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!source) return {}
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (key.startsWith('cf:')) {
      result[key.slice(3)] = value
    } else if (key.startsWith('cf_')) {
      result[key.slice(3)] = value
    }
  }
  return result
}

function normalizeCustomerEntity(row: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    id: row.id ?? row.entity_id ?? row.entityId ?? null,
    kind: row.kind ?? null,
  }
  const assign = (snake: string, camel?: string) => {
    const value = row[snake] ?? (camel ? row[camel] : undefined)
    if (value !== undefined) {
      normalized[snake] = value
      if (camel) normalized[camel] = value
    }
  }
  assign('display_name', 'displayName')
  assign('description')
  assign('primary_email', 'primaryEmail')
  assign('primary_phone', 'primaryPhone')
  assign('status')
  assign('lifecycle_stage', 'lifecycleStage')
  assign('owner_user_id', 'ownerUserId')
  assign('source')
  assign('next_interaction_at', 'nextInteractionAt')
  assign('next_interaction_name', 'nextInteractionName')
  assign('next_interaction_ref_id', 'nextInteractionRefId')
  assign('next_interaction_icon', 'nextInteractionIcon')
  assign('next_interaction_color', 'nextInteractionColor')
  assign('organization_id', 'organizationId')
  assign('tenant_id', 'tenantId')
  assign('created_at', 'createdAt')
  assign('updated_at', 'updatedAt')
  assign('deleted_at', 'deletedAt')
  return normalized
}

function getProfileCache(ctx: SearchBuildContext): Partial<Record<CustomerProfileKind, LoadedCustomerEntity>> {
  let cache = profileEntityCache.get(ctx)
  if (!cache) {
    cache = {}
    profileEntityCache.set(ctx, cache)
  }
  return cache
}

function subtractCustomFields(
  primary: Record<string, unknown>,
  secondary: Record<string, unknown>,
): Record<string, unknown> {
  if (!secondary || Object.keys(secondary).length === 0) return {}
  const primaryKeys = new Set(Object.keys(primary))
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(secondary)) {
    if (!primaryKeys.has(key)) {
      result[key] = value
    }
  }
  return result
}

// =============================================================================
// Entity Loading Functions
// =============================================================================

type CustomerEntityQueryOptions = {
  entityId?: string | null
  profileKind?: CustomerProfileKind
  profileId?: string | null
}

function searchAccessSubject(ctx: SearchContext) {
  return systemAccessSubject(ctx.tenantId ?? null, 'customers-search')
}

async function loadCustomerEntityBundle(ctx: SearchContext, opts: CustomerEntityQueryOptions): Promise<LoadedCustomerEntity | null> {
  if (!ctx.queryEngine) return null
  const filters: Record<string, unknown> = {}
  const resolvedEntityId = typeof opts.entityId === 'string' && opts.entityId.length ? opts.entityId : null
  const resolvedProfileId =
    opts.profileId != null && String(opts.profileId).trim().length > 0 ? String(opts.profileId).trim() : null
  const shouldJoinProfileSource = Boolean(opts.profileKind && resolvedProfileId && !resolvedEntityId)
  if (resolvedEntityId) {
    filters.id = { $eq: resolvedEntityId }
  }
  if (shouldJoinProfileSource) {
    const alias = opts.profileKind === 'person' ? 'person_profile' : 'company_profile'
    filters[`${alias}.id`] = { $eq: resolvedProfileId }
  }
  if (!Object.keys(filters).length) return null
  try {
    const result = await ctx.queryEngine.query('customers:customer_entity', {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId ?? undefined,
      accessSubject: searchAccessSubject(ctx),
      filters,
      includeCustomFields: true,
      ...(shouldJoinProfileSource ? { customFieldSources: CUSTOMER_CUSTOM_FIELD_SOURCES } : {}),
      fields: CUSTOMER_ENTITY_FIELDS,
      page: { page: 1, pageSize: 1 },
    })
    const row = result.items[0] as Record<string, unknown> | undefined
    if (!row) return null
    const entity = normalizeCustomerEntity(row)
    const customFields = extractCustomFieldMap(row)
    return { entity, customFields }
  } catch (error) {
    logger.warn('Failed to load customer entity via QueryEngine', {
      component: 'search',
      entityId: resolvedEntityId ?? null,
      profileKind: opts.profileKind ?? null,
      profileId: resolvedProfileId ?? null,
      err: error,
    })
    return null
  }
}

async function loadCustomerEntityForProfile(ctx: SearchContext, kind: CustomerProfileKind): Promise<LoadedCustomerEntity | null> {
  const cache = getProfileCache(ctx)
  if (cache[kind] !== undefined) return cache[kind] ?? null
  const entityIdHint = resolveCustomerEntityId(ctx.record)
  const profileIdRaw = ctx.record.id ?? null
  const profileId = profileIdRaw != null ? String(profileIdRaw) : null
  if (!entityIdHint && !profileId) {
    return null
  }
  const loaded = await loadCustomerEntityBundle(ctx, {
    entityId: entityIdHint,
    profileKind: kind,
    profileId,
  })
  if (loaded) {
    cache[kind] = loaded
  }
  const resolvedId = loaded?.entity?.id ?? entityIdHint
  if (resolvedId && typeof resolvedId === 'string') {
    ctx.record.entity_id ??= resolvedId
    ctx.record.entityId ??= resolvedId
    if (loaded) {
      setContextEntityCache(ctx, resolvedId, loaded)
    }
  }
  if (loaded?.entity) {
    if (!ctx.record.entity) ctx.record.entity = loaded.entity
    if (!ctx.record.customer_entity) ctx.record.customer_entity = loaded.entity
  }
  return loaded ?? null
}

async function loadCustomerEntityById(ctx: SearchContext, entityId: string | null | undefined): Promise<LoadedCustomerEntity | null> {
  const resolvedId = typeof entityId === 'string' && entityId.length ? entityId : null
  if (!resolvedId) return null
  const cache = entityIdCache.get(ctx)
  const cacheKey = buildEntityCacheKey(ctx, resolvedId)
  const cached = cache?.get(cacheKey)
  if (cached) {
    return cached
  }
  const loaded = await loadCustomerEntityBundle(ctx, { entityId: resolvedId })
  if (loaded) {
    setContextEntityCache(ctx, resolvedId, loaded)
  }
  return loaded ?? null
}

async function getCustomerEntity(ctx: SearchContext, entityId?: string | null): Promise<Record<string, unknown> | null> {
  const profileCache = profileEntityCache.get(ctx)
  if (profileCache) {
    const cached = Object.values(profileCache).find((entry) => {
      if (!entry?.entity) return false
      if (!entityId) return true
      return entry.entity.id === entityId
    })
    if (cached?.entity) return cached.entity
  }
  const inline = getInlineCustomerEntity(ctx.record)
  if (inline && (!entityId || inline.id === entityId)) {
    if (inline.id && typeof inline.id === 'string') {
      setContextEntityCache(ctx, inline.id, { entity: inline, customFields: {} })
    }
    return inline
  }
  const resolvedId = entityId ?? resolveCustomerEntityId(ctx.record)
  const loaded = await loadCustomerEntityById(ctx, resolvedId)
  return loaded?.entity ?? null
}

type HydratedProfileContext = {
  entity: Record<string, unknown> | null
  entityId: string | null
  profileCustomFields: Record<string, unknown>
  entityCustomFields: Record<string, unknown>
  entityOnlyCustomFields: Record<string, unknown>
}

async function hydrateProfileContext(ctx: SearchContext, kind: CustomerProfileKind): Promise<HydratedProfileContext> {
  const profileCustomFields = ctx.customFields ?? {}
  const loaded = await loadCustomerEntityForProfile(ctx, kind)
  let entity = loaded?.entity ?? getInlineCustomerEntity(ctx.record)
  let entityCustomFields = loaded?.customFields ?? {}
  let entityId = (entity?.id as string | undefined) ?? resolveCustomerEntityId(ctx.record)
  if (!entity && entityId) {
    const fetched = await loadCustomerEntityById(ctx, entityId)
    entity = fetched?.entity ?? null
    if (fetched?.customFields) {
      entityCustomFields = Object.keys(entityCustomFields).length ? entityCustomFields : fetched.customFields
    }
  }
  if (!entity && !entityId) {
    entityId = resolveCustomerEntityId(ctx.record)
  }
  if (entity?.id && typeof entity.id === 'string') {
    entityId = entity.id
    ctx.record.entity_id ??= entity.id
    ctx.record.entityId ??= entity.id
    if (!ctx.record.entity) ctx.record.entity = entity
    if (!ctx.record.customer_entity) ctx.record.customer_entity = entity
  }
  const entityOnlyCustomFields = subtractCustomFields(profileCustomFields, entityCustomFields)
  return {
    entity: entity ?? null,
    entityId: entityId ?? null,
    profileCustomFields,
    entityCustomFields,
    entityOnlyCustomFields,
  }
}

async function loadProfileParentId(ctx: SearchContext, kind: CustomerProfileKind): Promise<string | null> {
  const profileId = ctx.record.id != null ? String(ctx.record.id) : ''
  if (!ctx.queryEngine || !profileId) return null
  const result = await ctx.queryEngine.query(`customers:customer_${kind}_profile`, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? undefined,
    accessSubject: searchAccessSubject(ctx),
    filters: { id: { $eq: profileId } },
    fields: ['id', 'entity_id'],
    page: { page: 1, pageSize: 1 },
  })
  const profile = result.items[0] as Record<string, unknown> | undefined
  return profile ? resolveCustomerEntityId(profile) : null
}

async function resolveProfileParentGone(ctx: SearchContext, kind: CustomerProfileKind): Promise<boolean> {
  if (isCustomerProfileParentVerifiedActive(ctx.record)) return false
  const preloaded = profileEntityCache.get(ctx)?.[kind]
  if (preloaded?.entity) return preloaded.entity.deleted_at != null
  if (!ctx.queryEngine) return false
  const entityId = resolveCustomerEntityId(ctx.record) ?? (await loadProfileParentId(ctx, kind))
  if (!entityId) return false
  const result = await ctx.queryEngine.query('customers:customer_entity', {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? undefined,
    accessSubject: searchAccessSubject(ctx),
    filters: { id: { $eq: entityId } },
    fields: ['id', 'deleted_at'],
    withDeleted: true,
    page: { page: 1, pageSize: 1 },
  })
  const parent = result.items[0] as Record<string, unknown> | undefined
  return !parent || parent.deleted_at != null
}

async function isProfileParentGone(ctx: SearchBuildContext, kind: CustomerProfileKind): Promise<boolean> {
  assertTenantContext(ctx)
  let cache = profileParentGoneCache.get(ctx.record)
  if (!cache) {
    cache = {}
    profileParentGoneCache.set(ctx.record, cache)
  }
  const cached = cache[kind]
  if (cached !== undefined) return cached
  const gone = await resolveProfileParentGone(ctx, kind)
  cache[kind] = gone
  return gone
}

async function shouldSkipProfileSource(ctx: SearchBuildContext, kind: CustomerProfileKind): Promise<boolean> {
  try {
    return await isProfileParentGone(ctx, kind)
  } catch (error) {
    logger.warn('Failed to check the parent customer entity of a profile; not building its search source', {
      component: 'search',
      kind,
      recordId: ctx.record.id,
      err: error,
    })
    getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.search_profile_parent_check_failed', attributes: { kind } })
    throw error
  }
}

async function loadRecord(ctx: SearchContext, entityId: string, recordId?: string | null) {
  if (!recordId || !ctx.queryEngine) return null
  const res = await ctx.queryEngine.query(entityId, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? undefined,
    accessSubject: searchAccessSubject(ctx),
    filters: { id: recordId },
    includeCustomFields: true,
    page: { page: 1, pageSize: 1 },
  })
  return res.items[0] as Record<string, unknown> | undefined
}

function resolveCustomerEntityId(record: Record<string, unknown>): string | null {
  const direct =
    record.customer_entity_id ??
    record.entityId ??
    record.entity_id ??
    record.customerEntityId ??
    record.customerEntityID ??
    (typeof record.entity === 'object' && record.entity ? (record.entity as Record<string, unknown>).id : undefined) ??
    (typeof record.customer_entity === 'object' && record.customer_entity ? (record.customer_entity as Record<string, unknown>).id : undefined)
  const value = typeof direct === 'string' && direct.length ? direct : null
  return value
}

function getInlineCustomerEntity(record: Record<string, unknown>): Record<string, unknown> | null {
  const inline =
    (typeof record.entity === 'object' && record.entity) ||
    (typeof record.customer_entity === 'object' && record.customer_entity) ||
    null
  return inline as Record<string, unknown> | null
}

async function getLinkedTodo(ctx: SearchContext) {
  if (todoCache.has(ctx.record)) {
    return todoCache.get(ctx.record)
  }
  const sourceRaw = typeof ctx.record.todo_source === 'string' ? ctx.record.todo_source : EXAMPLE_TODO_SOURCE
  const [moduleId, entityName] = sourceRaw.split(':')
  const entityId = moduleId && entityName ? `${moduleId}:${entityName}` : CUSTOMER_INTERACTION_TASK_SOURCE
  const todo = await loadRecord(ctx, entityId, ctx.record.todo_id as string ?? ctx.record.todoId as string)
  todoCache.set(ctx.record, todo ?? null)
  return todo ?? null
}

// =============================================================================
// URL and Formatting Helpers
// =============================================================================

function formatDealValue(record: Record<string, unknown>): string | undefined {
  const amount = record.value_amount ?? record.valueAmount
  if (!amount) return undefined
  const currency = record.value_currency ?? record.valueCurrency ?? ''
  const parsedAmount = parseDecimal(amount)
  const amountText = parsedAmount ? decimalToString(parsedAmount) : String(amount)
  return currency ? `${amountText} ${currency}` : amountText
}

function snippet(text: unknown, max = 140): string | undefined {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (!trimmed.length) return undefined
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max - 3)}...`
}

function appendLine(lines: string[], label: string, value: unknown) {
  if (value === null || value === undefined) return
  const text = Array.isArray(value)
    ? value.map((item) => (item === null || item === undefined ? '' : String(item))).filter(Boolean).join(', ')
    : (typeof value === 'object' ? JSON.stringify(value) : String(value))
  if (!text.trim()) return
  lines.push(`${label}: ${text}`)
}

function friendlyLabel(input: string): string {
  return input
    .replace(/^cf:/, '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, (_, a, b) => `${a} ${b}`)
    .replace(/\b\w/g, (char) => char.toUpperCase())
}

function appendCustomFieldLines(lines: string[], customFields: Record<string, unknown>, prefix: string) {
  for (const [key, value] of Object.entries(customFields)) {
    if (value === null || value === undefined) continue
    const label = prefix ? `${prefix} ${friendlyLabel(key)}` : friendlyLabel(key)
    appendLine(lines, label, value)
  }
}

function normalizeSearchFieldKey(key: string): string {
  return key.replace(/^cf[:_]/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

async function resolveProfileEncryptedFields(ctx: SearchContext, kind: CustomerProfileKind, entity: Record<string, unknown> | null): Promise<string[]> {
  if (!isTenantDataEncryptionEnabled()) {
    throw new Error('[internal] Customer vector indexing requires available encryption declarations')
  }
  const container = ctx.container as { resolve?: (name: string) => unknown } | undefined
  if (typeof container?.resolve !== 'function') {
    throw new Error('[internal] Customer search encryption policy container is unavailable')
  }
  const service = container.resolve('tenantEncryptionService') as Pick<TenantDataEncryptionService, 'getEncryptedFieldNames'> | undefined
  if (typeof service?.getEncryptedFieldNames !== 'function') {
    throw new Error('[internal] Customer search encryption policy service is unavailable')
  }
  const organizationIds = new Set([ctx.organizationId])
  for (const record of [ctx.record, entity]) {
    const organizationId = record?.organization_id ?? record?.organizationId
    if (typeof organizationId === 'string' && organizationId) organizationIds.add(organizationId)
  }
  const fields = await Promise.all(Array.from(organizationIds).flatMap((organizationId) => [
    `customers:customer_${kind}_profile`,
    'customers:customer_entity',
  ].map((entityId) => service.getEncryptedFieldNames(entityId, ctx.tenantId, organizationId, { ignoreRuntimeHealth: true }))))
  return fields.flat()
}

function selectProfileSearchFields(
  source: Record<string, unknown> | null,
  kind: CustomerProfileKind,
  options: { forEmbedding?: boolean; customerEntity?: boolean; encryptedFields?: string[] } = {},
): Record<string, unknown> {
  const entityId = `customers:customer_${kind}_profile`
  const policy = searchConfig.entities.find((entry) => entry.entityId === entityId)?.fieldPolicy
  const allowed = new Set((options.customerEntity
    ? ['display_name', 'description', 'status', 'lifecycle_stage']
    : policy?.searchable ?? []).map(normalizeSearchFieldKey))
  const excluded = new Set([...(policy?.hashOnly ?? []), ...(policy?.excluded ?? [])].map(normalizeSearchFieldKey))
  if (options.forEmbedding) {
    for (const field of options.encryptedFields ?? []) excluded.add(normalizeSearchFieldKey(field))
    for (const map of defaultEncryptionMaps) {
      if (map.entityId !== entityId && map.entityId !== 'customers:customer_entity') continue
      for (const entry of map.fields) excluded.add(normalizeSearchFieldKey(entry.field))
    }
  }
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value !== null && typeof value === 'object') continue
    const field = normalizeSearchFieldKey(key)
    if (allowed.has(field) && !excluded.has(field)) fields[field] = value
  }
  return fields
}

function pickValue(source: Record<string, unknown> | null | undefined, ...keys: string[]): unknown {
  if (!source) return undefined
  for (const key of keys) {
    if (key in source && source[key] != null) return source[key]
  }
  return undefined
}

function pickString(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length) {
      return candidate.trim()
    }
  }
  return null
}

function pickLabel(...candidates: Array<unknown>): string | null {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue
    const value = typeof candidate === 'string' ? candidate : String(candidate)
    const trimmed = value.trim()
    if (trimmed.length) return trimmed
  }
  return null
}

function appendCustomerEntityLines(
  lines: string[],
  entity: Record<string, unknown> | null,
) {
  if (!entity) return
  appendLine(lines, 'Lifecycle stage', pickValue(entity, 'lifecycle_stage', 'lifecycleStage'))
  appendLine(lines, 'Status', pickValue(entity, 'status'))
}

function ensureFallbackLines(lines: string[], record: Record<string, unknown>, options: { includeId?: boolean } = {}) {
  if (lines.length) return
  const excluded = new Set(['tenant_id', 'organization_id', 'created_at', 'updated_at', 'deleted_at'])
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) continue
    if (excluded.has(key)) continue
    if (key === 'id') continue
    appendLine(lines, friendlyLabel(key), value)
  }
  if (!lines.length && options.includeId !== false) {
    const fallbackId =
      record.id ??
      record.entity_id ??
      record.customer_entity_id ??
      record.entityId ??
      record.customerEntityId ??
      null
    if (fallbackId) {
      appendLine(lines, 'Record ID', fallbackId)
    }
  }
}

// =============================================================================
// Presenter Functions
// =============================================================================

function resolvePersonPresenter(
  translate: TranslateFn,
  record: Record<string, unknown>,
  entity: Record<string, unknown> | null,
  customFields: Record<string, unknown>,
): SearchResultPresenter {
  const fallbackEntityId = resolveCustomerEntityId(record)
  record = { id: record.id, ...selectProfileSearchFields(record, 'person') }
  entity = entity ? { id: entity.id, ...selectProfileSearchFields(entity, 'person', { customerEntity: true }) } : null
  customFields = selectProfileSearchFields(customFields, 'person')
  const firstName = record.first_name ?? record.firstName ?? customFields.first_name ?? customFields.firstName ?? ''
  const lastName = record.last_name ?? record.lastName ?? customFields.last_name ?? customFields.lastName ?? ''
  const title =
    buildPersonCitationLabel({
      display_name: pickValue(entity, 'display_name', 'displayName'),
      preferred_name: record.preferred_name ?? record.preferredName,
      first_name: firstName,
      last_name: lastName,
    }) ??
    fallbackEntityId ??
    (record.id as string | undefined) ??
    translate('customers.search.fallback.person', 'Person')
  const subtitlePieces: string[] = []
  const jobTitle = record.job_title ?? record.jobTitle ?? customFields.job_title ?? customFields.jobTitle
  if (jobTitle) subtitlePieces.push(String(jobTitle))
  const department = record.department ?? customFields.department
  if (department) subtitlePieces.push(String(department))
  const summary = snippet(
    (pickValue(entity, 'description') as string | undefined) ??
      (customFields.summary as string | undefined) ??
      (customFields.description as string | undefined),
  )
  if (summary) subtitlePieces.push(summary)
  return {
    title: String(title),
    subtitle: subtitlePieces.length ? subtitlePieces.join(', ') : undefined,
    icon: 'user',
    badge: pickValue(entity, 'display_name', 'displayName')
      ? translate('customers.search.badge.person', 'Person')
      : undefined,
  }
}

function resolveCompanyPresenter(
  translate: TranslateFn,
  record: Record<string, unknown>,
  entity: Record<string, unknown> | null,
  customFields: Record<string, unknown>,
): SearchResultPresenter {
  const fallbackEntityId = resolveCustomerEntityId(record)
  record = { id: record.id, ...selectProfileSearchFields(record, 'company') }
  entity = entity ? { id: entity.id, ...selectProfileSearchFields(entity, 'company', { customerEntity: true }) } : null
  customFields = selectProfileSearchFields(customFields, 'company')
  const title =
    buildCompanyCitationLabel({
      display_name: pickValue(entity, 'display_name', 'displayName') ?? customFields.display_name,
      displayName: customFields.displayName,
      brand_name: record.brand_name,
      legal_name: record.legal_name,
      domain: record.domain,
      brandName: record.brandName,
      legalName: record.legalName,
    }) ??
    fallbackEntityId ??
    (record.id as string | undefined) ??
    translate('customers.search.fallback.company', 'Company')
  const subtitlePieces: string[] = []
  const industry = record.industry
  if (industry) subtitlePieces.push(String(industry))
  const sizeBucket = record.size_bucket ?? record.sizeBucket
  if (sizeBucket) subtitlePieces.push(String(sizeBucket))
  const summary = snippet(
    (pickValue(entity, 'description') as string | undefined) ??
      (customFields.summary as string | undefined) ??
      (customFields.description as string | undefined) ??
      (record.summary as string | undefined) ??
      (record.description as string | undefined),
  )
  if (summary) subtitlePieces.push(summary)
  if (!entity && (!title || title === fallbackEntityId)) {
    logger.warn('Missing customer entity during company presenter build', {
      component: 'search',
      recordId: record.id ?? null,
      entityId: fallbackEntityId,
      recordKeys: Object.keys(record),
    })
  }
  return {
    title: String(title),
    subtitle: subtitlePieces.length ? subtitlePieces.join(', ') : undefined,
    icon: 'building',
    badge: pickValue(entity, 'display_name', 'displayName')
      ? translate('customers.search.badge.company', 'Company')
      : undefined,
  }
}

function logMissingPresenterTitle(
  kind: 'person' | 'company',
  record: Record<string, unknown>,
  entity: Record<string, unknown> | null,
  presenter: SearchResultPresenter,
) {
  const fallbackId = record.id ?? record.entity_id ?? resolveCustomerEntityId(record)
  if (!fallbackId) return
  if (presenter.title && presenter.title !== String(fallbackId)) return
  logger.warn('Presenter fell back to record id', {
    component: 'search',
    kind,
    recordId: fallbackId,
    entityId: resolveCustomerEntityId(record),
    hasEntityDisplayName: entity?.display_name != null,
  })
}

// =============================================================================
// Search Module Configuration
// =============================================================================

export const searchConfig: SearchModuleConfig = {
  entities: [
    // =========================================================================
    // Person Profile
    // =========================================================================
    {
      entityId: 'customers:customer_person_profile',
      enabled: true,
      strategies: ['fulltext', 'tokens'],
      priority: 10,

      shouldIndex: async (ctx: SearchBuildContext) => !(await isProfileParentGone(ctx, 'person')),

      buildSource: async (ctx: SearchBuildContext): Promise<SearchIndexSource | null> => {
        assertTenantContext(ctx)
        if (await shouldSkipProfileSource(ctx, 'person')) return null
        const { t } = await resolveTranslations()
        const lines: string[] = []
        const record = ctx.record

        const { entity, entityId, profileCustomFields, entityOnlyCustomFields } =
          await hydrateProfileContext(ctx, 'person')
        const embeddingOptions = { forEmbedding: true, encryptedFields: await resolveProfileEncryptedFields(ctx, 'person', entity) }
        appendCustomFieldLines(lines, selectProfileSearchFields(record, 'person', embeddingOptions), '')
        appendCustomFieldLines(lines, selectProfileSearchFields(profileCustomFields, 'person', embeddingOptions), 'Person custom')
        if (Object.keys(entityOnlyCustomFields).length) {
          appendCustomFieldLines(lines, selectProfileSearchFields(entityOnlyCustomFields, 'person', embeddingOptions), 'Customer custom')
        }
        if (!entity) {
          logger.warn('Failed to load customer entity for person profile', {
            component: 'search',
            recordId: record.id,
            entityId,
            recordKeys: Object.keys(record),
          })
        }
        appendCustomerEntityLines(lines, selectProfileSearchFields(entity, 'person', { ...embeddingOptions, customerEntity: true }))
        ensureFallbackLines(lines, { id: record.id ?? entityId ?? 'customers:customer_person_profile' })
        if (!lines.length) return null

        if (!entityId) {
          logger.warn('Person profile missing entity id', {
            component: 'search',
            recordId: record.id,
            recordKeys: Object.keys(record),
          })
        }

        const presenter = resolvePersonPresenter(t, record, entity, ctx.customFields)
        logMissingPresenterTitle('person', record, entity, presenter)
        const presenterLabel = pickLabel(presenter.title) ?? t('customers.search.link.openPerson', 'Open person')
        const links: SearchResultLink[] = []
        if (entityId) {
          const href = buildCustomerHref('person', entityId)
          if (href) {
            links.push({ href, label: presenterLabel, kind: 'primary' })
          }
        }

        return {
          text: lines,
          presenter,
          links,
          checksumSource: { text: lines, presenter, links },
        }
      },

      formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
        assertTenantContext(ctx)
        const { t } = await resolveTranslations()
        const entity = await getCustomerEntity(ctx, resolveCustomerEntityId(ctx.record))
        return resolvePersonPresenter(t, ctx.record, entity, ctx.customFields)
      },

      resolveUrl: async (ctx: SearchBuildContext): Promise<string | null> => {
        const entityId = resolveCustomerEntityId(ctx.record)
        return buildCustomerHref('person', entityId)
      },

      resolveLinks: async (ctx: SearchBuildContext): Promise<SearchResultLink[] | null> => {
        const { t } = await resolveTranslations()
        const entityId = resolveCustomerEntityId(ctx.record)
        if (!entityId) return null
        const href = buildCustomerHref('person', entityId)
        if (!href) return null
        return [{ href: `${href}/edit`, label: t('customers.search.link.edit', 'Edit'), kind: 'secondary' }]
      },

      fieldPolicy: {
        searchable: [
          'preferred_name',
          'first_name',
          'last_name',
          'job_title',
          'department',
          'seniority',
          'timezone',
          'linked_in_url',
          'twitter_url',
        ],
        hashOnly: ['primary_email', 'primary_phone', 'personal_email'],
        excluded: ['date_of_birth', 'government_id', 'ssn', 'tax_id'],
        enumFields: ['kind', 'status', 'lifecycle_stage', 'source', 'temperature'],
        longTextFields: ['description'],
        nonSearchableMetadataFields: ['next_interaction_icon', 'next_interaction_color'],
      },
      tokenParentSource: {
        entityId: 'customers:customer_entity',
        joinTable: 'customer_people',
        profileIdColumn: 'id',
        parentIdColumn: 'entity_id',
        parentFields: [
          'kind',
          'display_name',
          'description',
          'primary_email',
          'primary_phone',
          'status',
          'lifecycle_stage',
          'source',
          'temperature',
          'renewal_quarter',
          'next_interaction_name',
          'next_interaction_icon',
          'next_interaction_color',
        ],
      },
      aclFeatures: ['customers.people.view'],
    },

    // =========================================================================
    // Company Profile
    // =========================================================================
    {
      entityId: 'customers:customer_company_profile',
      enabled: true,
      strategies: ['fulltext', 'tokens'],
      priority: 10,

      shouldIndex: async (ctx: SearchBuildContext) => !(await isProfileParentGone(ctx, 'company')),

      buildSource: async (ctx: SearchBuildContext): Promise<SearchIndexSource | null> => {
        assertTenantContext(ctx)
        if (await shouldSkipProfileSource(ctx, 'company')) return null
        const { t } = await resolveTranslations()
        const lines: string[] = []
        const record = ctx.record

        const { entity, entityId, profileCustomFields, entityOnlyCustomFields } =
          await hydrateProfileContext(ctx, 'company')
        const embeddingOptions = { forEmbedding: true, encryptedFields: await resolveProfileEncryptedFields(ctx, 'company', entity) }
        appendCustomFieldLines(lines, selectProfileSearchFields(record, 'company', embeddingOptions), '')
        appendCustomFieldLines(lines, selectProfileSearchFields(profileCustomFields, 'company', embeddingOptions), 'Company custom')
        if (Object.keys(entityOnlyCustomFields).length) {
          appendCustomFieldLines(lines, selectProfileSearchFields(entityOnlyCustomFields, 'company', embeddingOptions), 'Customer custom')
        }
        appendCustomerEntityLines(lines, selectProfileSearchFields(entity, 'company', { ...embeddingOptions, customerEntity: true }))
        ensureFallbackLines(lines, { id: record.id ?? entityId ?? 'customers:customer_company_profile' })
        if (!lines.length) return null

        const presenter = resolveCompanyPresenter(t, record, entity, ctx.customFields)
        logMissingPresenterTitle('company', record, entity, presenter)
        const primaryLabel = pickLabel(presenter.title) ?? t('customers.search.link.openCompany', 'Open company')
        const links: SearchResultLink[] = []
        if (entityId) {
          const href = buildCustomerHref('company', entityId)
          if (href) {
            links.push({ href, label: primaryLabel, kind: 'primary' })
          }
        }

        return {
          text: lines,
          presenter,
          links,
          checksumSource: { text: lines, presenter, links },
        }
      },

      formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
        assertTenantContext(ctx)
        const { t } = await resolveTranslations()
        const entity = await getCustomerEntity(ctx, resolveCustomerEntityId(ctx.record))
        return resolveCompanyPresenter(t, ctx.record, entity, ctx.customFields)
      },

      resolveUrl: async (ctx: SearchBuildContext): Promise<string | null> => {
        const entityId = resolveCustomerEntityId(ctx.record)
        return buildCustomerHref('company', entityId)
      },

      resolveLinks: async (ctx: SearchBuildContext): Promise<SearchResultLink[] | null> => {
        const { t } = await resolveTranslations()
        const entityId = resolveCustomerEntityId(ctx.record)
        if (!entityId) return null
        const href = buildCustomerHref('company', entityId)
        if (!href) return null
        return [{ href: `${href}/edit`, label: t('customers.search.link.edit', 'Edit'), kind: 'secondary' }]
      },

      fieldPolicy: {
        searchable: [
          'legal_name',
          'brand_name',
          'display_name',
          'domain',
          'website_url',
          'industry',
          'size_bucket',
          'description',
        ],
        hashOnly: ['tax_id', 'registration_number'],
        excluded: ['bank_account', 'billing_info', 'credit_info'],
        enumFields: ['kind', 'status', 'lifecycle_stage', 'source', 'temperature'],
        longTextFields: ['description'],
        nonSearchableMetadataFields: ['next_interaction_icon', 'next_interaction_color'],
      },
      tokenParentSource: {
        entityId: 'customers:customer_entity',
        joinTable: 'customer_companies',
        profileIdColumn: 'id',
        parentIdColumn: 'entity_id',
        parentFields: [
          'kind',
          'display_name',
          'description',
          'primary_email',
          'primary_phone',
          'status',
          'lifecycle_stage',
          'source',
          'temperature',
          'renewal_quarter',
          'next_interaction_name',
          'next_interaction_icon',
          'next_interaction_color',
        ],
      },
      aclFeatures: ['customers.companies.view'],
    },

    // =========================================================================
    // Customer Comment
    // =========================================================================
    {
      entityId: 'customers:customer_comment',
      enabled: true,
      priority: 6,

      buildSource: async (ctx: SearchBuildContext): Promise<SearchIndexSource | null> => {
        assertTenantContext(ctx)
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const lines: string[] = []
        if (parent?.display_name) lines.push(`Customer: ${parent.display_name}`)
        lines.push(`Note: ${ctx.record.body ?? ''}`)

        const presenter: SearchResultPresenter | undefined = parent?.display_name
          ? {
              title: parent.display_name as string,
              subtitle: snippet(ctx.record.body),
              icon: parent.kind === 'person' ? 'user' : 'building',
            }
          : undefined

        return {
          text: lines,
          presenter,
          checksumSource: {
            body: ctx.record.body,
            entityId: ctx.record.entity_id ?? null,
            updatedAt: ctx.record.updated_at ?? ctx.record.updatedAt ?? null,
          },
        }
      },

      formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
        assertTenantContext(ctx)
        const { t } = await resolveTranslations()
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const title = (parent?.display_name as string | undefined) ?? t('customers.search.fallback.customerNote', 'Customer note')
        return {
          title,
          subtitle: snippet(ctx.record.body),
          icon: 'sticky-note',
        }
      },

      resolveUrl: async (ctx: SearchBuildContext): Promise<string | null> => {
        assertTenantContext(ctx)
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const base = buildCustomerHref(parent?.kind as string ?? null, (parent?.id ?? ctx.record.entity_id ?? ctx.record.entityId) as string)
        return base ? `${base}#notes` : null
      },

      resolveLinks: async (ctx: SearchBuildContext): Promise<SearchResultLink[] | null> => {
        assertTenantContext(ctx)
        const { t } = await resolveTranslations()
        const links: SearchResultLink[] = []
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const parentUrl = buildCustomerHref(parent?.kind as string ?? null, (parent?.id ?? ctx.record.entity_id ?? ctx.record.entityId) as string)
        if (parentUrl) {
          links.push({ href: parentUrl, label: (parent?.display_name as string | undefined) ?? t('customers.search.link.viewCustomer', 'View customer'), kind: 'primary' })
        }
        if (ctx.record.deal_id) {
          const dealUrl = buildDealHref(ctx.record.deal_id as string) as string
          links.push({ href: dealUrl, label: t('customers.search.link.openDeal', 'Open deal'), kind: 'secondary' })
        }
        return links.length ? links : null
      },

      fieldPolicy: {
        searchable: ['body'],
        hashOnly: [],
        excluded: [],
        longTextFields: ['body'],
        nonSearchableMetadataFields: ['appearance_icon', 'appearance_color'],
      },
      aclFeatures: ['customers.activities.view'],
    },

    // =========================================================================
    // Customer Deal
    // =========================================================================
    {
      entityId: 'customers:customer_deal',
      enabled: true,
      priority: 8,

      buildSource: async (ctx: SearchBuildContext): Promise<SearchIndexSource | null> => {
        const { t } = await resolveTranslations()
        const lines: string[] = []
        const record = ctx.record
        appendLine(lines, 'Title', record.title)
        appendLine(lines, 'Stage', record.pipeline_stage)
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Source', record.source)
        const value = formatDealValue(record)
        if (value) appendLine(lines, 'Value', value)
        if (!lines.length) return null

        const subtitleParts: string[] = []
        if (record.pipeline_stage) subtitleParts.push(String(record.pipeline_stage))
        if (record.status) subtitleParts.push(String(record.status))
        if (value) subtitleParts.push(value)

        return {
          text: lines,
          presenter: {
            title: String(record.title ?? t('customers.search.fallback.deal', 'Deal')),
            subtitle: subtitleParts.join(', ') || undefined,
            icon: 'briefcase',
            badge: t('customers.search.badge.deal', 'Deal'),
          },
          checksumSource: {
            title: record.title,
            status: record.status,
            stage: record.pipeline_stage,
            value: value,
          },
        }
      },

      formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
        const { t } = await resolveTranslations()
        const { record } = ctx
        const title = buildDealCitationLabel(record) ?? pickString(t('customers.search.fallback.deal', 'Deal'))
        const subtitleParts: string[] = []
        if (record.pipeline_stage) subtitleParts.push(String(record.pipeline_stage))
        if (record.status) subtitleParts.push(String(record.status))
        const amount = record.value_amount ?? record.valueAmount
        const currency = record.value_currency ?? record.valueCurrency
        if (amount) {
          subtitleParts.push(currency ? `${amount} ${currency}` : String(amount))
        }

        return {
          title: title ?? t('customers.search.fallback.deal', 'Deal'),
          subtitle: subtitleParts.length ? subtitleParts.join(', ') : undefined,
          icon: 'briefcase',
          badge: t('customers.search.badge.deal', 'Deal'),
        }
      },

      resolveUrl: async (ctx: SearchBuildContext): Promise<string | null> => {
        const id = ctx.record.id
        if (!id) return null
        return buildDealHref(String(id))
      },

      resolveLinks: async (ctx: SearchBuildContext): Promise<SearchResultLink[] | null> => {
        const { t } = await resolveTranslations()
        const id = ctx.record.id
        if (!id) return null
        return [
          {
            href: buildDealEditHref(String(id)) as string,
            label: t('customers.search.link.edit', 'Edit'),
            kind: 'secondary',
          },
        ]
      },

      fieldPolicy: {
        searchable: ['title', 'description', 'pipeline_stage', 'status', 'source'],
        hashOnly: [],
        excluded: ['value_amount', 'value_currency'],
        enumFields: ['status', 'pipeline_stage', 'source', 'value_currency'],
        longTextFields: ['description', 'loss_notes'],
      },
      aclFeatures: ['customers.deals.view'],
    },

    // =========================================================================
    // Customer Activity
    // =========================================================================
    {
      entityId: 'customers:customer_activity',
      enabled: true,
      priority: 5,

      buildSource: async (ctx: SearchBuildContext): Promise<SearchIndexSource | null> => {
        assertTenantContext(ctx)
        const { t } = await resolveTranslations()
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const lines: string[] = []
        if (parent?.display_name) lines.push(`Customer: ${parent.display_name}`)
        if (ctx.record.activity_type) lines.push(`Type: ${ctx.record.activity_type}`)
        if (ctx.record.subject) lines.push(`Subject: ${ctx.record.subject}`)
        if (ctx.record.body) lines.push(`Body: ${ctx.record.body}`)

        const presenter: SearchResultPresenter = {
          title: ctx.record.subject
            ? String(ctx.record.subject)
            : t('customers.search.fallback.activity', 'Activity: {{type}}', {
                type: String(ctx.record.activity_type ?? t('customers.search.fallback.activityUpdate', 'update')),
              }),
          subtitle: (parent?.display_name as string | undefined) ?? snippet(ctx.record.body),
          icon: 'bolt',
        }

        return {
          text: lines,
          presenter,
          checksumSource: {
            subject: ctx.record.subject,
            body: ctx.record.body,
            entityId: ctx.record.entity_id ?? null,
            updatedAt: ctx.record.updated_at ?? ctx.record.updatedAt ?? null,
          },
        }
      },

      formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
        assertTenantContext(ctx)
        const { t } = await resolveTranslations()
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        return {
          title: ctx.record.subject
            ? String(ctx.record.subject)
            : t('customers.search.fallback.activity', 'Activity: {{type}}', {
                type: String(ctx.record.activity_type ?? t('customers.search.fallback.activityUpdate', 'update')),
              }),
          subtitle: (parent?.display_name as string | undefined) ?? snippet(ctx.record.body),
          icon: 'bolt',
          badge: t('customers.search.badge.activity', 'Activity'),
        }
      },

      resolveUrl: async (ctx: SearchBuildContext): Promise<string | null> => {
        assertTenantContext(ctx)
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const base = buildCustomerHref(parent?.kind as string ?? null, (parent?.id ?? ctx.record.entity_id ?? ctx.record.entityId) as string)
        return base ? `${base}#activity-${ctx.record.id ?? ctx.record.activity_id ?? ''}` : null
      },

      resolveLinks: async (ctx: SearchBuildContext): Promise<SearchResultLink[] | null> => {
        const { t } = await resolveTranslations()
        const links: SearchResultLink[] = []
        if (ctx.record.deal_id) {
          links.push({
            href: buildDealHref(ctx.record.deal_id as string) as string,
            label: t('customers.search.link.openDeal', 'Open deal'),
            kind: 'secondary',
          })
        }
        return links.length ? links : null
      },

      fieldPolicy: {
        searchable: ['subject', 'body', 'activity_type'],
        hashOnly: [],
        excluded: [],
        enumFields: ['activity_type'],
        longTextFields: ['body'],
        nonSearchableMetadataFields: ['appearance_icon', 'appearance_color'],
      },
      aclFeatures: ['customers.activities.view'],
    },

    // =========================================================================
    // Customer Todo Link
    // =========================================================================
    {
      entityId: 'customers:customer_todo_link',
      enabled: true,
      priority: 4,

      buildSource: async (ctx: SearchBuildContext): Promise<SearchIndexSource | null> => {
        assertTenantContext(ctx)
        const todo = await getLinkedTodo(ctx) as Record<string, unknown> | null
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const lines: string[] = []
        if (todo?.title) lines.push(`Todo: ${todo.title}`)
        if (todo?.is_done !== undefined) lines.push(`Status: ${todo.is_done ? 'Done' : 'Open'}`)
        if (parent?.display_name) lines.push(`Customer: ${parent.display_name}`)
        if (!lines.length) return null

        return {
          text: lines,
          presenter: todo?.title
            ? { title: todo.title as string, subtitle: parent?.display_name as string | undefined, icon: 'check-square' }
            : undefined,
          checksumSource: {
            todoId: ctx.record.todo_id ?? ctx.record.todoId,
            todoSource: ctx.record.todo_source ?? ctx.record.todoSource,
            entityId: ctx.record.entity_id ?? ctx.record.entityId,
          },
        }
      },

      formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
        assertTenantContext(ctx)
        const { t } = await resolveTranslations()
        const todo = await getLinkedTodo(ctx) as Record<string, unknown> | null
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        return {
          title: (todo?.title as string | undefined) ?? t('customers.search.fallback.customerTask', 'Customer task'),
          subtitle: parent?.display_name as string | undefined,
          icon: 'check-square',
        }
      },

      resolveUrl: async (ctx: SearchBuildContext): Promise<string | null> => {
        assertTenantContext(ctx)
        const parent = await getCustomerEntity(ctx, ctx.record.entity_id as string ?? ctx.record.entityId as string)
        const base = buildCustomerHref(parent?.kind as string ?? null, (parent?.id ?? ctx.record.entity_id ?? ctx.record.entityId) as string)
        return base ? `${base}#tasks` : null
      },

      resolveLinks: async (ctx: SearchBuildContext): Promise<SearchResultLink[] | null> => {
        const { t } = await resolveTranslations()
        const todoId = ctx.record.todo_id ?? ctx.record.todoId
        if (!todoId || (hasEnabledModulesRegistry() && !isModuleEnabled('example'))) return null
        return [{
          href: `/backend/todos/${encodeURIComponent(todoId as string)}/edit`,
          label: t('customers.search.link.openTodo', 'Open todo'),
          kind: 'secondary',
        }]
      },

      fieldPolicy: {
        searchable: [],
        hashOnly: [],
        excluded: [],
      },
      aclFeatures: ['customers.activities.view'],
    },

    // =========================================================================
    // Policy-Only Entities (excluded from global Cmd+K / fulltext / vector)
    // =========================================================================
    {
      entityId: 'customers:customer_company_identifier',
      enabled: false,
      shouldIndex: () => false,
      fieldPolicy: {
        excluded: ['value', 'raw_value', 'rawValue', 'value_hash', 'valueHash'],
      },
      aclFeatures: ['customers.companies.view'],
    },
    {
      entityId: 'customers:customer_deal_line_item',
      enabled: false,
      shouldIndex: () => false,
      fieldPolicy: {
        excluded: ['name', 'sku'],
      },
      aclFeatures: ['customers.deals.view'],
    },
    {
      entityId: 'customers:customer_deal_line_create_receipt',
      enabled: false,
      shouldIndex: () => false,
      fieldPolicy: {
        excluded: ['request', 'response'],
      },
      aclFeatures: ['customers.deals.view'],
    },
    {
      entityId: 'customers:customer_email_thread_summary',
      enabled: false,
      shouldIndex: () => false,
      fieldPolicy: {
        excluded: ['summary'],
      },
      aclFeatures: ['customers.interactions.view'],
    },
    {
      entityId: 'customers:customer_email_thread_summary_epoch',
      enabled: false,
      shouldIndex: () => false,
      aclFeatures: ['customers.interactions.view'],
    },
    {
      entityId: 'customers:customer_entity',
      enabled: false,
      fieldPolicy: {
        enumFields: ['kind', 'status', 'lifecycle_stage', 'source', 'temperature'],
        longTextFields: ['description'],
        nonSearchableMetadataFields: ['next_interaction_icon', 'next_interaction_color'],
      },
      aclFeatures: ['customers.people.view'],
    },
    {
      entityId: 'customers:customer_interaction',
      enabled: false,
      fieldPolicy: {
        enumFields: ['interaction_type', 'body_format', 'channel_provider_key', 'status', 'source', 'visibility'],
        longTextFields: ['body'],
        nonSearchableMetadataFields: ['appearance_icon', 'appearance_color'],
      },
      aclFeatures: ['customers.activities.view'],
    },
  ],
}

export default searchConfig
export const config = searchConfig
