import { sql, type Kysely } from 'kysely'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve } from '../di/tryResolve'
import { AccessHookContractError, AccessSubjectRequiredError } from './errors'
import { accessSubjectFingerprint } from './subject'
import { assertAccessIdentifier, compileRowAccessTermsSql } from './terms'
import {
  ACCESS_SCOPE_FIELD_HOOK_DI_KEY,
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  type AccessScopeFieldHook,
  type AccessScopeQueryHook,
  type AccessSubject,
  type RowAccessDecision,
  fieldHookAppliesTo,
} from './types'

export type RecordAccessIdQuery = {
  entityId: string
  ids: string[]
  decision: Extract<RowAccessDecision, { kind: 'terms' }>
}

export type RecordAccessIdQueryRunner = (query: RecordAccessIdQuery) => Promise<string[]>

export type RecordAccess = {
  queryHook: AccessScopeQueryHook | null
  fieldHook: AccessScopeFieldHook | null
  isActive: boolean
  decide(entityId: string, subject: AccessSubject | null | undefined): Promise<RowAccessDecision>
  assertReadable(entityId: string, subject: AccessSubject | null | undefined, ids: string | readonly string[]): Promise<boolean>
  filterReadableIds(entityId: string, subject: AccessSubject | null | undefined, ids: readonly string[]): Promise<string[]>
  projectRecord<T extends Record<string, unknown>>(entityId: string, subject: AccessSubject | null | undefined, record: T): Promise<T>
  projectRows<T extends Record<string, unknown>>(entityId: string, subject: AccessSubject | null | undefined, rows: T[]): Promise<T[]>
}

export type CreateRecordAccessOptions = {
  queryHook?: AccessScopeQueryHook | null
  fieldHook?: AccessScopeFieldHook | null
  runIdQuery?: RecordAccessIdQueryRunner
}

const UNRESTRICTED: RowAccessDecision = { kind: 'unrestricted' }

function isQueryHook(value: unknown): value is AccessScopeQueryHook {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<AccessScopeQueryHook>
  return typeof candidate.governs === 'function' && typeof candidate.decide === 'function'
}

function isFieldHook(value: unknown): value is AccessScopeFieldHook {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<AccessScopeFieldHook>
  return typeof candidate.validateQuery === 'function' && typeof candidate.projectRows === 'function'
}

function uniqueIds(ids: readonly string[]): string[] {
  return Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)))
}

function missingIdQueryRunner(): Promise<string[]> {
  throw new Error('[internal] record access id query runner is not configured')
}

export function createRecordAccess(options: CreateRecordAccessOptions = {}): RecordAccess {
  const queryHook = options.queryHook ?? null
  const fieldHook = options.fieldHook ?? null
  const runIdQuery = options.runIdQuery ?? missingIdQueryRunner
  const decisionCache = new Map<string, Promise<RowAccessDecision>>()

  const decide = async (entityId: string, subject: AccessSubject | null | undefined): Promise<RowAccessDecision> => {
    if (!queryHook || !queryHook.governs(entityId)) return UNRESTRICTED
    if (!subject) throw new AccessSubjectRequiredError(entityId)
    const cacheKey = `${entityId}\u0000${accessSubjectFingerprint(subject)}`
    const cached = decisionCache.get(cacheKey)
    if (cached) return cached
    const pending = queryHook.decide(entityId, subject)
    decisionCache.set(cacheKey, pending)
    try {
      return await pending
    } catch (error) {
      decisionCache.delete(cacheKey)
      throw error
    }
  }

  const filterReadableIds = async (
    entityId: string,
    subject: AccessSubject | null | undefined,
    ids: readonly string[],
  ): Promise<string[]> => {
    const decision = await decide(entityId, subject)
    if (decision.kind === 'unrestricted') return [...ids]
    if (decision.kind === 'deny') return []
    const candidates = uniqueIds(ids)
    if (candidates.length === 0) return []
    const readable = new Set(await runIdQuery({ entityId, ids: candidates, decision }))
    return ids.filter((id) => readable.has(id))
  }

  const projectRows = async <T extends Record<string, unknown>>(
    entityId: string,
    subject: AccessSubject | null | undefined,
    rows: T[],
  ): Promise<T[]> => {
    if (!fieldHook || rows.length === 0 || !fieldHookAppliesTo(fieldHook, entityId)) return rows
    if (!subject) throw new AccessSubjectRequiredError(entityId)
    return fieldHook.projectRows(entityId, subject, rows)
  }

  return {
    queryHook,
    fieldHook,
    isActive: queryHook !== null || fieldHook !== null,
    decide,
    async assertReadable(entityId, subject, ids) {
      const requested = uniqueIds(typeof ids === 'string' ? [ids] : ids)
      if (requested.length === 0) return false
      const readable = await filterReadableIds(entityId, subject, requested)
      return readable.length === requested.length
    },
    filterReadableIds,
    async projectRecord(entityId, subject, record) {
      const [projected] = await projectRows(entityId, subject, [record])
      return projected ?? record
    },
    projectRows,
  }
}

export type RecordAccessEntityManager = { getKysely?: () => Kysely<Record<string, Record<string, unknown>>> }

export function createKyselyIdQueryRunner(
  resolveEm: () => RecordAccessEntityManager | undefined,
  idColumn = 'id',
): RecordAccessIdQueryRunner {
  return async ({ entityId, ids, decision }) => {
    const em = resolveEm()
    if (!em || typeof em.getKysely !== 'function') {
      throw new Error('[internal] record access requires an EntityManager exposing getKysely()')
    }
    const { resolveRegisteredEntityTableName } = await import('../query/engine')
    const table = resolveRegisteredEntityTableName(em as unknown as EntityManager, entityId)
    if (!table) throw new Error(`[internal] record access cannot resolve table for ${entityId}`)
    const alias = '__ra_root'
    const idRef = sql.ref(`${alias}.${assertAccessIdentifier(idColumn)}`)
    const predicate = compileRowAccessTermsSql(decision.terms, { alias })
    const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `)
    const result = await sql<{ id: string }>`select ${idRef}::text as id from ${sql.table(table)} as ${sql.id(alias)} where ${idRef} in (${idList}) and ${predicate}`
      .execute(em.getKysely())
    return result.rows.map((row) => String(row.id))
  }
}

const facadeCache = new WeakMap<object, RecordAccess>()

function resolveRegisteredHook<T>(
  container: AwilixContainer,
  key: string,
  matchesContract: (value: unknown) => value is T,
): T | null {
  const registered = typeof container.hasRegistration === 'function' && container.hasRegistration(key)
  if (!registered) {
    const raw = tryResolve<unknown>(container, key)
    return matchesContract(raw) ? raw : null
  }
  const raw = container.resolve<unknown>(key)
  if (raw === null || raw === undefined) return null
  if (matchesContract(raw)) return raw
  throw new AccessHookContractError(key)
}

export function getRecordAccess(container: AwilixContainer): RecordAccess {
  const cached = facadeCache.get(container)
  if (cached) return cached
  const facade = createRecordAccess({
    queryHook: resolveRegisteredHook(container, ACCESS_SCOPE_QUERY_HOOK_DI_KEY, isQueryHook),
    fieldHook: resolveRegisteredHook(container, ACCESS_SCOPE_FIELD_HOOK_DI_KEY, isFieldHook),
    runIdQuery: createKyselyIdQueryRunner(() => tryResolve<RecordAccessEntityManager>(container, 'em')),
  })
  facadeCache.set(container, facade)
  return facade
}
