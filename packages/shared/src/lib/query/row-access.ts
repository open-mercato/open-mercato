import type { RawBuilder, SqlBool } from 'kysely'
import { compileRowAccessDecisionSql, narrowRowAccessDecision } from '../access/terms'
import { AccessSubjectRequiredError } from '../access/errors'
import type { AccessScopeQueryHook, AccessSubject, RowAccessDecision } from '../access/types'
import type { QueryOptions, QueryResult } from './types'

export type AccessScopeQueryHookResolver = () => AccessScopeQueryHook | null | undefined

export type QueryRowAccess = {
  readonly rootDecision: RowAccessDecision | null
  readonly rootDenied: boolean
  rootPredicate(alias: string): RawBuilder<SqlBool> | null
  predicateFor(entityId: string | null | undefined, alias: string): Promise<RawBuilder<SqlBool> | null>
}

export class AccessScopeOptOutError extends Error {
  readonly entityId: string

  constructor(entityId: string) {
    super(`[internal] omitAutomaticTenantOrgScope requires a system access subject for ${entityId}`)
    this.name = 'AccessScopeOptOutError'
    this.entityId = entityId
  }
}

export function resolveAccessScopeQueryHook(resolver?: AccessScopeQueryHookResolver): AccessScopeQueryHook | null {
  if (!resolver) return null
  return resolver() ?? null
}

function requireSubject(entityId: string, opts: Pick<QueryOptions, 'accessSubject' | 'omitAutomaticTenantOrgScope'>): AccessSubject {
  const subject = opts.accessSubject
  if (!subject) throw new AccessSubjectRequiredError(entityId)
  if (opts.omitAutomaticTenantOrgScope === true && subject.kind !== 'system') {
    throw new AccessScopeOptOutError(entityId)
  }
  return subject
}

export async function prepareQueryRowAccess(
  hook: AccessScopeQueryHook | null,
  entityId: string,
  opts: Pick<QueryOptions, 'accessSubject' | 'accessTerms' | 'omitAutomaticTenantOrgScope'>,
): Promise<QueryRowAccess | null> {
  const extraTerms = opts.accessTerms
  if (!hook && !(extraTerms && extraTerms.length > 0)) return null
  const decisions = new Map<string, Promise<RowAccessDecision | null>>()
  const decisionFor = (targetEntityId: string): Promise<RowAccessDecision | null> => {
    const cached = decisions.get(targetEntityId)
    if (cached) return cached
    const pending = hook?.governs(targetEntityId)
      ? hook.decide(targetEntityId, requireSubject(targetEntityId, opts))
      : Promise.resolve(null)
    decisions.set(targetEntityId, pending)
    return pending
  }
  const rootDecision = narrowRowAccessDecision(await decisionFor(entityId), extraTerms)
  return {
    rootDecision,
    rootDenied: rootDecision?.kind === 'deny',
    rootPredicate(alias) {
      return rootDecision ? compileRowAccessDecisionSql(rootDecision, { alias }) : null
    },
    async predicateFor(targetEntityId, alias) {
      if (!targetEntityId) return null
      const decision = targetEntityId === entityId ? rootDecision : await decisionFor(targetEntityId)
      return decision ? compileRowAccessDecisionSql(decision, { alias }) : null
    },
  }
}

export function emptyQueryResult<T>(opts: Pick<QueryOptions, 'page'>): QueryResult<T> {
  return {
    items: [],
    page: opts.page?.page ?? 1,
    pageSize: opts.page?.pageSize ?? 20,
    total: 0,
  }
}
