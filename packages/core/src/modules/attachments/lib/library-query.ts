import { IsolationLevel, TransactionContext, TransactionPropagation } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { sql, type RawBuilder } from 'kysely'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Attachment, type AttachmentPartition } from '../data/entities'
import { attachmentAccessRequirementsSchema } from '../data/validators'
import { checkAttachmentAccess } from './access'
import { attachmentAccessErrorBody, throwAttachmentAccessError } from './access-errors'
import { scanAuthorizedAttachments } from './access-query'
import { getAttachmentAccessRegistry, matchesAttachmentAccessSelector } from './access-registry'
import { projectAttachmentAccessSubject, type AttachmentAccessContext } from './access-runner'
import {
  evaluateAttachmentParentEntityAccess,
  isPolymorphicAttachmentParentEntity,
} from './parent-entity-access'
import { indexAttachmentPartitions } from './partitionScope'

export type LibrarySortColumn = 'a.file_name' | 'a.file_size' | 'a.created_at'
export type LibrarySortDir = 'asc' | 'desc'

export type LibraryPartitionProtectionRule = Readonly<{
  partitionCode: string
  exactEntities: readonly string[]
  prefixSelectors: readonly string[]
}>

export type LibraryProtectionPlan =
  | {
      mode: 'scan'
      reason: 'invalid_registry' | 'missing_scope' | 'invalid_requirements' | 'wildcard_owner'
    }
  | { mode: 'empty' }
  | { mode: 'unprotected'; visiblePartitionCodes: readonly string[] }
  | {
      mode: 'conditional'
      visiblePartitionCodes: readonly string[]
      rules: readonly LibraryPartitionProtectionRule[]
    }

export type LibraryExecutionMode = 'fast_path' | 'scan' | 'empty'

export type LibraryQueryResult = {
  records: Attachment[]
  total: number
  tags: string[]
  executionPath: {
    page: LibraryExecutionMode
    facets: LibraryExecutionMode | 'reused'
  }
}

export type ListAuthorizedLibraryAttachmentsInput = {
  em: EntityManager
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  scope: { tenantId: string; organizationId: string | null }
  partitions: readonly AttachmentPartition[]
  excludedEntityIds: readonly string[]
  filters: {
    search?: string
    partition?: string
    tags: readonly string[]
  }
  pagination: {
    offset: number
    limit: number
  }
  sort: {
    column: LibrarySortColumn
    dir: LibrarySortDir
  }
  context: AttachmentAccessContext
  deadline?: number
}

interface AttachmentLibraryDatabase {
  attachments: {
    id: string
    entity_id: string
    record_id: string
    tenant_id: string | null
    organization_id: string | null
    partition_code: string
    file_name: string
    mime_type: string
    file_size: number
    storage_metadata: unknown
    created_at: Date
  }
}

// Mirrors ECMAScript String.prototype.trim() whitespace code points so PostgreSQL
// btrim() never misses a protected owner target carrying leading/trailing whitespace.
const JS_WHITESPACE_TRIM_CHARS =
  ' \t\r\n\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

const DEFAULT_LIBRARY_BUDGET_MS = 15_000
const MAX_STATEMENT_TIMEOUT_MS = 60_000

/**
 * Classifies whether a library candidate query can safely evaluate via SQL fast path
 * based solely on active registry declarations and durable partition requirements.
 *
 * Fail-closed boundaries:
 * - Invalid registry or malformed durable requirements -> always `scan`.
 * - Missing concrete tenant + organization scope -> always `scan`.
 * - Any wildcard (`*`) owner selector on a candidate partition -> always `scan`.
 * - Specific exact/prefix selectors on candidate partitions -> `conditional` (requires
 *   a snapshot-isolated SQL probe proving zero candidate rows match before fast path).
 * - Zero declarations and zero durable requirements on candidate partitions -> `unprotected`.
 */
export function resolveLibraryProtectionPlan(input: {
  partitions: readonly AttachmentPartition[]
  scope: { tenantId: string | null; organizationId: string | null }
  partitionFilter?: string
}): LibraryProtectionPlan {
  const registry = getAttachmentAccessRegistry()
  if (registry.invalid) {
    return { mode: 'scan', reason: 'invalid_registry' }
  }
  if (!input.scope.tenantId || !input.scope.organizationId) {
    return { mode: 'scan', reason: 'missing_scope' }
  }
  const partitionFor = indexAttachmentPartitions(input.partitions)
  const trimmedFilter = input.partitionFilter?.trim() || ''
  const candidateCodes = trimmedFilter
    ? (partitionFor(trimmedFilter, input.scope) ? [trimmedFilter] : [])
    : [...new Set(input.partitions.map((partition) => partition.code))].filter((code) =>
        Boolean(partitionFor(code, input.scope)),
      )

  if (candidateCodes.length === 0) {
    return { mode: 'empty' }
  }

  const rules: LibraryPartitionProtectionRule[] = []
  for (const code of candidateCodes) {
    const partition = partitionFor(code, input.scope)
    if (!partition) continue
    const parsedRequirements = attachmentAccessRequirementsSchema.safeParse(partition.accessResolverRequirements ?? [])
    if (!parsedRequirements.success) {
      return { mode: 'scan', reason: 'invalid_requirements' }
    }

    const selectors = new Set<string>()
    for (const requirement of parsedRequirements.data) {
      selectors.add(requirement.targetEntity)
    }
    for (const target of registry.protectedTargets) {
      if (matchesAttachmentAccessSelector(target.targetPartition, code)) {
        selectors.add(target.targetEntity)
      }
    }
    for (const resolver of registry.resolvers) {
      if (
        matchesAttachmentAccessSelector(resolver.targetPartition, code)
        && (!resolver.actions || resolver.actions.includes('metadata'))
      ) {
        selectors.add(resolver.targetEntity ?? '*')
      }
    }

    if (selectors.has('*')) {
      return { mode: 'scan', reason: 'wildcard_owner' }
    }
    if (selectors.size === 0) continue

    const exactEntities: string[] = []
    const prefixSelectors: string[] = []
    for (const selector of selectors) {
      if (selector.endsWith('.*')) {
        prefixSelectors.push(selector.slice(0, -1))
      } else {
        exactEntities.push(selector)
      }
    }
    rules.push(Object.freeze({
      partitionCode: code,
      exactEntities: Object.freeze(exactEntities),
      prefixSelectors: Object.freeze(prefixSelectors),
    }))
  }

  if (rules.length === 0) {
    return { mode: 'unprotected', visiblePartitionCodes: Object.freeze(candidateCodes) }
  }
  return {
    mode: 'conditional',
    visiblePartitionCodes: Object.freeze(candidateCodes),
    rules: Object.freeze(rules),
  }
}

export function isLibraryFastPathSupported(em: EntityManager): boolean {
  const candidate = em as Partial<{
    transactional: unknown
    createQueryBuilder: unknown
    getKysely: unknown
    getConnection: () => { execute?: unknown }
  }>
  return (
    typeof candidate.transactional === 'function'
    && typeof candidate.createQueryBuilder === 'function'
    && typeof candidate.getKysely === 'function'
    && typeof candidate.getConnection === 'function'
    && typeof candidate.getConnection()?.execute === 'function'
  )
}

function isPgQueryCanceledError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { code?: unknown; cause?: unknown; previous?: unknown }
    if (record.code === '57014') return true
    current = record.cause ?? record.previous
  }
  return false
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && error === signal.reason) return true
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { name?: unknown; code?: unknown; cause?: unknown; previous?: unknown }
    if (record.name === 'AbortError' || record.code === 'ABORT_ERR') return true
    current = record.cause ?? record.previous
  }
  return false
}

function buildEntitySelectorPredicate(
  expr: RawBuilder<unknown>,
  rule: LibraryPartitionProtectionRule,
): RawBuilder<unknown> {
  const trimmedExpr = sql`btrim(${expr}, ${JS_WHITESPACE_TRIM_CHARS})`
  const parts: RawBuilder<unknown>[] = []
  if (rule.exactEntities.length > 0) {
    parts.push(sql`${trimmedExpr} = any(${[...rule.exactEntities]}::text[])`)
  }
  for (const prefixWithDot of rule.prefixSelectors) {
    parts.push(sql`starts_with(${trimmedExpr}, ${prefixWithDot})`)
  }
  return sql`(${sql.join(parts, sql` or `)})`
}

function buildProtectedCandidatePredicate(rules: readonly LibraryPartitionProtectionRule[]): RawBuilder<unknown> {
  const clauses = rules.map((rule) => {
    const primaryMatch = buildEntitySelectorPredicate(sql`"a"."entity_id"`, rule)
    const singleAssignmentMatch = buildEntitySelectorPredicate(
      sql`"a"."storage_metadata"->'assignments'->>'type'`,
      rule,
    )
    const arrayAssignmentMatch = buildEntitySelectorPredicate(
      sql`"assignment_elem"->>'type'`,
      rule,
    )
    return sql`(
      "a"."partition_code" = ${rule.partitionCode}
      and (
        ${primaryMatch}
        or (
          jsonb_typeof("a"."storage_metadata") = 'object'
          and (
            (
              jsonb_typeof("a"."storage_metadata"->'assignments') = 'object'
              and jsonb_typeof("a"."storage_metadata"->'assignments'->'type') = 'string'
              and ${singleAssignmentMatch}
            )
            or exists (
              select 1
              from jsonb_array_elements(
                case
                  when jsonb_typeof("a"."storage_metadata") = 'object'
                    and jsonb_typeof("a"."storage_metadata"->'assignments') = 'array'
                  then "a"."storage_metadata"->'assignments'
                  else '[]'::jsonb
                end
              ) as "assignment_elem"
              where jsonb_typeof("assignment_elem") = 'object'
                and jsonb_typeof("assignment_elem"->'type') = 'string'
                and ${arrayAssignmentMatch}
            )
          )
        )
      )
    )`
  })
  return sql`(${sql.join(clauses, sql` or `)})`
}

type SqlCandidateFilter = {
  tenantId: string
  organizationId: string
  visiblePartitionCodes: readonly string[]
  excludedEntityIds: readonly string[]
  search?: string
  partition?: string
  tags: readonly string[]
  allowedEntityIds?: readonly string[]
}

function buildCandidateWhereSql(filter: SqlCandidateFilter): RawBuilder<unknown> {
  const clauses: RawBuilder<unknown>[] = [
    sql`"a"."tenant_id" = ${filter.tenantId}`,
    sql`"a"."organization_id" = ${filter.organizationId}`,
    sql`"a"."partition_code" = any(${[...filter.visiblePartitionCodes]}::text[])`,
  ]
  if (filter.excludedEntityIds.length > 0) {
    clauses.push(sql`not ("a"."entity_id" = any(${[...filter.excludedEntityIds]}::text[]))`)
  }
  if (filter.allowedEntityIds && filter.allowedEntityIds.length > 0) {
    clauses.push(sql`"a"."entity_id" = any(${[...filter.allowedEntityIds]}::text[])`)
  }
  if (filter.search) {
    clauses.push(sql`"a"."file_name" ilike ${buildIlikeTerm(filter.search)}`)
  }
  if (filter.partition) {
    clauses.push(sql`"a"."partition_code" = ${filter.partition}`)
  }
  if (filter.tags.length > 0) {
    clauses.push(sql`coalesce("a"."storage_metadata"->'tags', '[]'::jsonb) @> ${JSON.stringify(filter.tags)}::jsonb`)
  }
  return sql.join(clauses, sql` and `)
}

type StatementTimeoutGuard = () => Promise<void>

function createStatementTimeoutGuard(
  tx: EntityManager,
  deadline: number,
  onTimeout: () => void,
): StatementTimeoutGuard {
  let lastConfiguredAt = 0
  return async () => {
    const now = Date.now()
    const remainingMs = deadline - now
    if (remainingMs <= 0) {
      onTimeout()
      await throwAttachmentAccessError(504)
    }
    if (lastConfiguredAt > 0 && remainingMs > 1_000 && now - lastConfiguredAt < 250) return
    const boundedMs = Math.max(1, Math.min(Math.floor(remainingMs), MAX_STATEMENT_TIMEOUT_MS))
    await sql`select set_config('statement_timeout', ${String(boundedMs)}, true)`.execute(
      tx.getKysely<AttachmentLibraryDatabase>(),
    )
    lastConfiguredAt = Date.now()
  }
}

type FastPathPhaseOutcome =
  | { kind: 'fallback' }
  | { kind: 'denied' }
  | { kind: 'done'; records: Attachment[]; total: number; tags: string[] }

type NormalizedPagination = {
  offset: number
  limit: number
  skipPageRows: boolean
}

function normalizePagination(input: { offset: number; limit: number }): NormalizedPagination {
  const limit = Number.isFinite(input.limit)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(input.limit)))
    : 0
  if (!Number.isFinite(input.offset) || input.offset > Number.MAX_SAFE_INTEGER) {
    return { offset: 0, limit: 0, skipPageRows: true }
  }
  const offset = Math.max(0, Math.floor(input.offset))
  return { offset, limit, skipPageRows: limit === 0 }
}

async function executeFastPathPhase(input: {
  tx: EntityManager
  parentLookupEm: EntityManager
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  context: AttachmentAccessContext
  plan: Extract<LibraryProtectionPlan, { mode: 'unprotected' | 'conditional' }>
  filter: SqlCandidateFilter
  includePage: boolean
  includeTags: boolean
  pagination: NormalizedPagination
  sort: { column: LibrarySortColumn; dir: LibrarySortDir }
  deadline: number
  isAborted: () => boolean
  onTimeout: () => void
  ensureStatementTimeout: StatementTimeoutGuard
}): Promise<FastPathPhaseOutcome> {
  const {
    tx,
    parentLookupEm,
    container,
    auth,
    context,
    plan,
    filter,
    includePage,
    includeTags,
    pagination,
    sort,
    deadline,
    isAborted,
    onTimeout,
    ensureStatementTimeout,
  } = input
  const db = tx.getKysely<AttachmentLibraryDatabase>()
  const baseWhere = buildCandidateWhereSql(filter)
  const checkDeadline = async () => {
    if (isAborted() || Date.now() >= deadline) {
      onTimeout()
      await throwAttachmentAccessError(504)
    }
  }

  await checkDeadline()
  await ensureStatementTimeout()

  // 1. For conditional plans, prove inside this REPEATABLE READ snapshot that zero
  //    candidate rows match any active declaration or durable requirement.
  if (plan.mode === 'conditional') {
    const protectedPredicate = buildProtectedCandidatePredicate(plan.rules)
    const probe = await sql<{ matched: number }>`
      select 1 as "matched"
      from "attachments" as "a"
      where ${baseWhere}
        and ${protectedPredicate}
      limit 1
    `.execute(db)
    await checkDeadline()
    if (probe.rows.length > 0) {
      return { kind: 'fallback' }
    }
  }

  // 2. Inspect distinct candidate primary entities to evaluate live parent-entity ACL.
  await ensureStatementTimeout()
  const distinctEntitiesResult = await sql<{ entityId: string }>`
    select distinct "a"."entity_id" as "entityId"
    from "attachments" as "a"
    where ${baseWhere}
  `.execute(db)
  await checkDeadline()
  const rawEntityIds = distinctEntitiesResult.rows.map((row) => row.entityId)
  if (rawEntityIds.length === 0) {
    return { kind: 'done', records: [], total: 0, tags: [] }
  }

  // 3. Enforce pre-projection baseline scope parity with evaluateAttachmentAccess,
  //    then project the live subject once (shared with accessContext.subjects) inside
  //    a detached TransactionContext so services holding a useContext=true request EM
  //    cannot bind to `tx` or leave `tx` in aborted 25P02 state on DB/timeout errors.
  const initialBaseline = checkAttachmentAccess(
    auth,
    { tenantId: filter.tenantId, organizationId: filter.organizationId } as Attachment,
    { isPublic: false } as AttachmentPartition,
    { requireAuthForPublic: true },
  )
  if (!initialBaseline.ok) {
    return { kind: 'denied' }
  }

  const projected = await TransactionContext.create(parentLookupEm, () =>
    projectAttachmentAccessSubject(
      context,
      auth,
      { tenantId: filter.tenantId, organizationId: filter.organizationId },
      { deadline, action: 'metadata' },
    ),
  )
  await checkDeadline()
  if (!projected.ok) {
    if (projected.status === 504) {
      onTimeout()
      await throwAttachmentAccessError(504)
    }
    return { kind: 'denied' }
  }

  const liveBaseline = checkAttachmentAccess(
    { ...auth, roles: [], isSuperAdmin: projected.subject.isSuperAdmin },
    { tenantId: filter.tenantId, organizationId: filter.organizationId } as Attachment,
    { isPublic: false } as AttachmentPartition,
    { requireAuthForPublic: true },
  )
  if (!liveBaseline.ok) {
    return { kind: 'denied' }
  }

  // 4. Evaluate parent-entity authorization per distinct entity_id. Superadmins pass every
  //    parent-entity branch unconditionally; non-superadmin polymorphic owners require
  //    per-record parent lookup and fall back to the live scan. Run custom-entity lookups on
  //    `parentLookupEm` inside its own TransactionContext so neither direct EM calls nor
  //    container-resolved services holding a useContext=true EM can abort `tx` (25P02).
  const allowedEntityIds: string[] = []
  let hasDeniedEntities = false
  if (projected.subject.isSuperAdmin) {
    allowedEntityIds.push(...rawEntityIds)
  } else {
    for (const rawEntityId of rawEntityIds) {
      await checkDeadline()
      const normalized = typeof rawEntityId === 'string' ? rawEntityId.trim() : ''
      if (isPolymorphicAttachmentParentEntity(normalized)) {
        return { kind: 'fallback' }
      }
      const decision = await TransactionContext.create(parentLookupEm, () =>
        evaluateAttachmentParentEntityAccess({
          entityId: normalized,
          recordId: null,
          action: 'view',
          subject: projected.subject,
          em: parentLookupEm,
          container,
          cache: context.parentEntityCache,
          featureCache: context.parentFeatureCache,
        }),
      )
      await checkDeadline()
      if (decision.ok) allowedEntityIds.push(rawEntityId)
      else hasDeniedEntities = true
    }
  }

  if (allowedEntityIds.length === 0) {
    return { kind: 'done', records: [], total: 0, tags: [] }
  }

  const authorizedFilter: SqlCandidateFilter = hasDeniedEntities
    ? { ...filter, allowedEntityIds }
    : filter
  const authorizedWhere = buildCandidateWhereSql(authorizedFilter)

  await ensureStatementTimeout()

  let records: Attachment[] = []
  let total = 0
  if (includePage) {
    if (!pagination.skipPageRows) {
      const pageQb = tx.createQueryBuilder(Attachment, 'a')
      const ormWhere: Record<string, unknown> = {
        tenantId: authorizedFilter.tenantId,
        organizationId: authorizedFilter.organizationId,
        partitionCode: { $in: [...authorizedFilter.visiblePartitionCodes] },
      }
      if (authorizedFilter.excludedEntityIds.length > 0) {
        ormWhere.entityId = { $nin: [...authorizedFilter.excludedEntityIds] }
      }
      pageQb.where(ormWhere)
      if (authorizedFilter.allowedEntityIds && authorizedFilter.allowedEntityIds.length > 0) {
        pageQb.andWhere({ entityId: { $in: [...authorizedFilter.allowedEntityIds] } })
      }
      if (authorizedFilter.search) {
        pageQb.andWhere({ fileName: { $ilike: buildIlikeTerm(authorizedFilter.search) } })
      }
      if (authorizedFilter.partition) {
        pageQb.andWhere({ partitionCode: authorizedFilter.partition })
      }
      if (authorizedFilter.tags.length > 0) {
        pageQb.andWhere(`coalesce(a.storage_metadata->'tags', '[]'::jsonb) @> ?::jsonb`, [
          JSON.stringify(authorizedFilter.tags),
        ])
      }
      pageQb
        .orderBy({ [sort.column]: sort.dir, 'a.id': 'asc' })
        .limit(pagination.limit)
        .offset(pagination.offset)

      records = await pageQb.getResultList()
      await checkDeadline()
    }

    await ensureStatementTimeout()
    const countResult = await sql<{ count: number }>`
      select count(*)::int as "count"
      from "attachments" as "a"
      where ${authorizedWhere}
    `.execute(db)
    await checkDeadline()
    total = Number(countResult.rows[0]?.count ?? 0)
  }

  let tags: string[] = []
  if (includeTags) {
    await ensureStatementTimeout()
    const tagResult = await sql<{ tag: string | null }>`
      select distinct "extracted"."elem_tag" as "tag"
      from "attachments" as "a",
      lateral (
        select btrim("elem" #>> '{}', ${JS_WHITESPACE_TRIM_CHARS}) as "elem_tag"
        from jsonb_array_elements(
          case
            when jsonb_typeof("a"."storage_metadata") = 'object'
              and jsonb_typeof("a"."storage_metadata"->'tags') = 'array'
            then "a"."storage_metadata"->'tags'
            else '[]'::jsonb
          end
        ) as "elem"
        where jsonb_typeof("elem") = 'string'
        union all
        select btrim("part", ${JS_WHITESPACE_TRIM_CHARS}) as "elem_tag"
        from unnest(
          case
            when jsonb_typeof("a"."storage_metadata") = 'object'
              and jsonb_typeof("a"."storage_metadata"->'tags') = 'string'
            then string_to_array("a"."storage_metadata"->>'tags', ',')
            else array[]::text[]
          end
        ) as "part"
      ) as "extracted"
      where ${authorizedWhere}
        and "extracted"."elem_tag" <> ''
    `.execute(db)
    await checkDeadline()
    tags = [...new Set(
      tagResult.rows
        .map((row) => (typeof row.tag === 'string' ? row.tag.trim() : ''))
        .filter((tag) => tag.length > 0),
    )].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  }

  return { kind: 'done', records, total, tags }
}

async function runSnapshotTransaction<Result>(
  em: EntityManager,
  deadline: number,
  work: (
    tx: EntityManager,
    parentLookupEm: EntityManager,
    isAborted: () => boolean,
    reportTimeoutOnce: () => void,
  ) => Promise<Result>,
): Promise<Result> {
  const timeoutBody = await attachmentAccessErrorBody(504)
  let timeoutReported = false
  const reportTimeoutOnce = () => {
    if (timeoutReported) return
    timeoutReported = true
    getTelemetryRuntime()?.reportError(
      new Error('[internal] Attachment library fast-path query exceeded its time budget'),
      { module: 'attachments', code: 'attachments.library_query_timeout' },
    )
  }
  if (Date.now() >= deadline) {
    reportTimeoutOnce()
    throw new CrudHttpError(504, timeoutBody)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let aborted = false
  const controller = new AbortController()
  const canFork = typeof (em as Partial<{ fork: unknown }>).fork === 'function'
  // Fork without ambient transaction context so REPEATABLE READ READ ONLY never downgrades to a nested SAVEPOINT.
  const snapshotEm = canFork
    ? em.fork({ clear: true, useContext: false, disableContextResolution: true })
    : em
  // Fork detached from TransactionContext ALS and ambient transactions so swallowed DB errors in classifyRecordsEntity cannot abort tx (25P02).
  const parentLookupEm = canFork
    ? em.fork({ clear: true, useContext: false, disableContextResolution: true, signal: controller.signal })
    : em
  const txPromise = snapshotEm.transactional(
    (tx) => work(tx, parentLookupEm, () => aborted, reportTimeoutOnce),
    {
      isolationLevel: IsolationLevel.REPEATABLE_READ,
      propagation: TransactionPropagation.REQUIRES_NEW,
      readOnly: true,
      clear: true,
      signal: controller.signal,
    },
  )
  // Observe late unexpected rejections after the deadline timer wins Promise.race;
  // expected aborts, timeouts, and pre-abort errors are handled on the main path.
  txPromise.catch((error) => {
    if (
      !aborted
      || isCrudHttpError(error)
      || isPgQueryCanceledError(error)
      || isAbortError(error, controller.signal)
    ) {
      return
    }
    getTelemetryRuntime()?.reportError(
      new Error('[internal] Attachment library fast-path query failed after timeout'),
      {
        module: 'attachments',
        code: 'attachments.library_query_late_error',
      },
    )
  })
  try {
    return await Promise.race([
      txPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          aborted = true
          controller.abort()
          reportTimeoutOnce()
          reject(new CrudHttpError(504, timeoutBody))
        }, Math.max(1, deadline - Date.now()))
      }),
    ])
  } catch (error) {
    if (isCrudHttpError(error)) throw error
    if (aborted || isPgQueryCanceledError(error) || isAbortError(error, controller.signal)) {
      reportTimeoutOnce()
      throw new CrudHttpError(504, timeoutBody)
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function buildOrmBaseFilter(
  scope: { tenantId: string; organizationId: string | null },
  excludedEntityIds: readonly string[],
): Record<string, unknown> {
  const baseFilter: Record<string, unknown> = { tenantId: scope.tenantId }
  if (scope.organizationId) {
    baseFilter.organizationId = scope.organizationId
  }
  if (excludedEntityIds.length > 0) {
    baseFilter.entityId = { $nin: [...excludedEntityIds] }
  }
  return baseFilter
}

export async function listAuthorizedLibraryAttachments(
  input: ListAuthorizedLibraryAttachmentsInput,
): Promise<LibraryQueryResult> {
  const deadline = input.deadline ?? Date.now() + DEFAULT_LIBRARY_BUDGET_MS
  if (Date.now() >= deadline) {
    getTelemetryRuntime()?.reportError(
      new Error('[internal] Attachment library query exceeded its time budget'),
      { module: 'attachments', code: 'attachments.library_query_timeout' },
    )
    await throwAttachmentAccessError(504)
  }

  const trimmedSearch = input.filters.search?.trim() || ''
  const trimmedPartition = input.filters.partition?.trim() || ''
  const tagList = input.filters.tags
    .map((tag) => (typeof tag === 'string' ? tag.trim() : ''))
    .filter((tag) => tag.length > 0)
  const hasActiveFilter = trimmedSearch.length > 0 || trimmedPartition.length > 0 || tagList.length > 0
  const normalizedPagination = normalizePagination(input.pagination)

  if (input.partitions.length === 0) {
    return {
      records: [],
      total: 0,
      tags: [],
      executionPath: { page: 'empty', facets: hasActiveFilter ? 'empty' : 'reused' },
    }
  }

  const pagePlan = resolveLibraryProtectionPlan({
    partitions: input.partitions,
    scope: input.scope,
    partitionFilter: trimmedPartition || undefined,
  })
  const facetPlan = hasActiveFilter
    ? resolveLibraryProtectionPlan({ partitions: input.partitions, scope: input.scope })
    : pagePlan

  const fastPathAvailable = isLibraryFastPathSupported(input.em)
  const canTryPageFastPath = fastPathAvailable && (pagePlan.mode === 'unprotected' || pagePlan.mode === 'conditional')
  const canTryFacetFastPath =
    hasActiveFilter && fastPathAvailable && (facetPlan.mode === 'unprotected' || facetPlan.mode === 'conditional')

  let pageOutcome: { records: Attachment[]; total: number; tags?: string[]; mode: LibraryExecutionMode } | null =
    pagePlan.mode === 'empty'
      ? { records: [], total: 0, ...(hasActiveFilter ? {} : { tags: [] }), mode: 'empty' }
      : null
  let facetOutcome: { tags: string[]; mode: LibraryExecutionMode | 'reused' } | null =
    !hasActiveFilter && pageOutcome
      ? { tags: pageOutcome.tags ?? [], mode: 'reused' }
      : facetPlan.mode === 'empty'
        ? { tags: [], mode: 'empty' }
        : null

  if ((canTryPageFastPath || canTryFacetFastPath) && input.scope.organizationId) {
    const organizationId = input.scope.organizationId
    const txResults = await runSnapshotTransaction(
      input.em,
      deadline,
      async (tx, parentLookupEm, isAborted, reportTimeoutOnce) => {
        const ensureStatementTimeout = createStatementTimeoutGuard(tx, deadline, reportTimeoutOnce)
        let pageFast: FastPathPhaseOutcome | null = null
        let facetFast: FastPathPhaseOutcome | null = null

        if (canTryPageFastPath && (pagePlan.mode === 'unprotected' || pagePlan.mode === 'conditional')) {
          pageFast = await executeFastPathPhase({
            tx,
            parentLookupEm,
            container: input.container,
            auth: input.auth,
            context: input.context,
            plan: pagePlan,
            filter: {
              tenantId: input.scope.tenantId,
              organizationId,
              visiblePartitionCodes: pagePlan.visiblePartitionCodes,
              excludedEntityIds: input.excludedEntityIds,
              search: trimmedSearch || undefined,
              partition: trimmedPartition || undefined,
              tags: tagList,
            },
            includePage: true,
            includeTags: !hasActiveFilter,
            pagination: normalizedPagination,
            sort: input.sort,
            deadline,
            isAborted,
            onTimeout: reportTimeoutOnce,
            ensureStatementTimeout,
          })
        }

        // Skip redundant unfiltered facet fast-path probing when the filtered page probe
        // already fell back (protected candidate / polymorphic parent) or failed whole-scope auth.
        if (
          canTryFacetFastPath
          && pageFast?.kind !== 'fallback'
          && pageFast?.kind !== 'denied'
          && (facetPlan.mode === 'unprotected' || facetPlan.mode === 'conditional')
        ) {
          facetFast = await executeFastPathPhase({
            tx,
            parentLookupEm,
            container: input.container,
            auth: input.auth,
            context: input.context,
            plan: facetPlan,
            filter: {
              tenantId: input.scope.tenantId,
              organizationId,
              visiblePartitionCodes: facetPlan.visiblePartitionCodes,
              excludedEntityIds: input.excludedEntityIds,
              tags: [],
            },
            includePage: false,
            includeTags: true,
            pagination: { offset: 0, limit: 0, skipPageRows: true },
            sort: { column: 'a.created_at', dir: 'desc' },
            deadline,
            isAborted,
            onTimeout: reportTimeoutOnce,
            ensureStatementTimeout,
          })
        }

        return { pageFast, facetFast }
      },
    )

    if (txResults.pageFast?.kind === 'denied') {
      pageOutcome = {
        records: [],
        total: 0,
        ...(hasActiveFilter ? {} : { tags: [] }),
        mode: 'fast_path',
      }
      facetOutcome = { tags: [], mode: hasActiveFilter ? 'fast_path' : 'reused' }
    } else if (txResults.pageFast?.kind === 'done') {
      pageOutcome = {
        records: txResults.pageFast.records,
        total: txResults.pageFast.total,
        ...(hasActiveFilter ? {} : { tags: txResults.pageFast.tags }),
        mode: 'fast_path',
      }
      if (!hasActiveFilter) {
        facetOutcome = { tags: txResults.pageFast.tags, mode: 'reused' }
      }
    }
    if (txResults.facetFast?.kind === 'denied') {
      facetOutcome = { tags: [], mode: 'fast_path' }
    } else if (txResults.facetFast?.kind === 'done') {
      facetOutcome = { tags: txResults.facetFast.tags, mode: 'fast_path' }
    }
  }

  // Fallback to live owner-authorization scanning for any phase that could not prove safety.
  if (!pageOutcome || !facetOutcome) {
    const baseFilter = buildOrmBaseFilter(input.scope, input.excludedEntityIds)
    const canForkScanEm = typeof (input.em as Partial<{ fork: unknown }>).fork === 'function'
    // Fork an isolated EM so clearing each 100-row scan batch keeps off-page entities out of the request identity map.
    const scanEm = canForkScanEm ? input.em.fork({ clear: true }) : input.em
    const clearScanEm = () => {
      if (canForkScanEm && typeof scanEm.clear === 'function') scanEm.clear()
    }

    if (!pageOutcome) {
      const qb = scanEm.createQueryBuilder(Attachment, 'a').where(baseFilter)
      if (trimmedSearch.length > 0) {
        qb.andWhere({ fileName: { $ilike: buildIlikeTerm(trimmedSearch) } })
      }
      if (trimmedPartition.length > 0) {
        qb.andWhere({ partitionCode: trimmedPartition })
      }
      if (tagList.length > 0) {
        qb.andWhere(`coalesce(a.storage_metadata->'tags', '[]'::jsonb) @> ?::jsonb`, [JSON.stringify(tagList)])
      }
      qb.orderBy({ [input.sort.column]: input.sort.dir, 'a.id': 'asc' })

      const scanned = await scanAuthorizedAttachments({
        auth: input.auth,
        context: input.context,
        partitions: input.partitions,
        offset: normalizedPagination.skipPageRows ? 0 : normalizedPagination.offset,
        limit: normalizedPagination.skipPageRows ? 0 : normalizedPagination.limit,
        collectTags: !hasActiveFilter,
        deadline,
        loadBatch: async (batchOffset, limit) => {
          const batch = await qb.clone().limit(limit).offset(batchOffset).getResultList()
          clearScanEm()
          return batch
        },
      })
      pageOutcome = {
        records: scanned.records,
        total: scanned.total,
        ...(hasActiveFilter ? {} : { tags: scanned.tags }),
        mode: 'scan',
      }
      if (!hasActiveFilter) {
        facetOutcome = { tags: scanned.tags, mode: 'reused' }
      }
    }

    if (!facetOutcome) {
      const facetQuery = scanEm.createQueryBuilder(Attachment, 'a').where(baseFilter).orderBy({ 'a.id': 'asc' })
      let lastFacetId: string | null = null
      const useKeysetCursor = fastPathAvailable
      const facets = await scanAuthorizedAttachments({
        auth: input.auth,
        context: input.context,
        partitions: input.partitions,
        limit: 0,
        collectTags: true,
        deadline,
        loadBatch: async (batchOffset, limit) => {
          if (batchOffset === 0) lastFacetId = null
          const batchQuery = facetQuery.clone().limit(limit)
          if (useKeysetCursor && lastFacetId !== null) {
            batchQuery.andWhere({ id: { $gt: lastFacetId } })
          } else {
            batchQuery.offset(batchOffset)
          }
          const batch = await batchQuery.getResultList()
          if (useKeysetCursor && batch.length === limit) {
            lastFacetId = batch[batch.length - 1]?.id ?? null
          }
          clearScanEm()
          return batch
        },
      })
      facetOutcome = { tags: facets.tags, mode: 'scan' }
    }
  }

  return {
    records: pageOutcome.records,
    total: pageOutcome.total,
    tags: facetOutcome.tags,
    executionPath: {
      page: pageOutcome.mode,
      facets: facetOutcome.mode,
    },
  }
}
