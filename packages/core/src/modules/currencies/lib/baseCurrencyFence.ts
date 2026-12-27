// Base-currency fence: an extension point owned by the currencies module.
//
// Every currency write that can change which currency is an organization's
// live base runs under the scope's exclusive advisory lock
// (`currencies:base:<tenant>:<organization>`), reads the live base before and
// after its changes, and — when the base changed — asks every registered
// `BaseCurrencyChangeGuard` inside the same transaction. The first refusal
// aborts the write (the transaction rolls back) with the guard's status, code
// and localized message.
//
// Other modules register guards; this module never imports them. Writers in
// other modules that depend on the base staying put while they run (e.g. a
// ledger posting) take the shared form of the same lock with
// `lockBaseCurrencyScopeShared`, so a base change and such a write are
// serialized and a guard decides on committed state.
//
// The registry lives on `globalThis` under a `Symbol.for` key so every copy
// of this module in one process (route bundles, CLI, workers) sees the same
// guards.

import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export type BaseCurrencyScope = { tenantId: string; organizationId: string }

export type BaseCurrencyChangeOperation =
  | 'create'
  | 'create.undo'
  | 'create.redo'
  | 'update'
  | 'update.undo'
  | 'delete'
  | 'delete.undo'
  | 'seed'

export type BaseCurrencyChange = BaseCurrencyScope & {
  operation: BaseCurrencyChangeOperation
  /** Live base currency ids before the write (sorted; normally one). */
  before: string[]
  /** Live base currency ids after the write, inside the same transaction. */
  after: string[]
}

export type BaseCurrencyChangeRefusal = {
  status: number
  code: string
  messageKey: string
  messageFallback: string
}

export type BaseCurrencyChangeGuard = {
  id: string
  /** Under the same exclusive lock, before a code/precision change or retirement. */
  checkReference?(em: EntityManager, currency: BaseCurrencyScope & { id: string; isBase: boolean }): Promise<BaseCurrencyChangeRefusal | null>
  /**
   * Runs inside the currency write's transaction (`em`), after its changes are
   * flushed and while the exclusive base lock is held. Return a refusal to
   * abort the write, or null to allow it. A guard that must leave a durable
   * trace of a refusal (the write itself rolls back) writes it in its own
   * transaction on `em.fork()` before returning.
   */
  check(em: EntityManager, change: BaseCurrencyChange): Promise<BaseCurrencyChangeRefusal | null>
}

const REGISTRY_KEY = Symbol.for('open-mercato.currencies.base-currency-change-guards')

function registry(): Map<string, BaseCurrencyChangeGuard> {
  const holder = globalThis as unknown as Record<symbol, Map<string, BaseCurrencyChangeGuard> | undefined>
  if (!holder[REGISTRY_KEY]) holder[REGISTRY_KEY] = new Map()
  return holder[REGISTRY_KEY] as Map<string, BaseCurrencyChangeGuard>
}

/** Registers (or replaces, by id) a guard. Idempotent; safe to call on every container build. */
export function registerBaseCurrencyChangeGuard(guard: BaseCurrencyChangeGuard): void {
  registry().set(guard.id, guard)
}

export function unregisterBaseCurrencyChangeGuard(id: string): void {
  registry().delete(id)
}

export function listBaseCurrencyChangeGuards(): BaseCurrencyChangeGuard[] {
  return [...registry().values()].sort((left, right) => left.id.localeCompare(right.id))
}

export function baseCurrencyLockKey(scope: BaseCurrencyScope): string {
  return `currencies:base:${scope.tenantId.toLowerCase()}:${scope.organizationId.toLowerCase()}`
}

function requireTransaction(em: EntityManager): void {
  if (!em.isInTransaction()) {
    throw new Error('[internal] Currency base lock requires an active transaction')
  }
}

/** Exclusive base lock: every currency write in the scope takes it. */
export async function lockBaseCurrencyScope(em: EntityManager, scope: BaseCurrencyScope): Promise<void> {
  requireTransaction(em)
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [baseCurrencyLockKey(scope)])
}

/**
 * Shared base lock for writers outside this module whose correctness depends
 * on the base not changing until they commit. Held to the end of the caller's
 * transaction; blocks, and is blocked by, base changes in the same scope.
 */
export async function lockBaseCurrencyScopeShared(em: EntityManager, scope: BaseCurrencyScope): Promise<void> {
  requireTransaction(em)
  await em.execute('select pg_advisory_xact_lock_shared(hashtextextended(?, 0))', [baseCurrencyLockKey(scope)])
}

/** Live base currency ids of the scope, sorted, read on `em` (inside the caller's transaction). */
export async function readLiveBaseCurrencyIds(em: EntityManager, scope: BaseCurrencyScope): Promise<string[]> {
  const rows = await em.execute<Array<{ id: string }>>(
    `select id::text as id from currencies
      where tenant_id = ? and organization_id = ? and is_base = true and deleted_at is null
      order by id`,
    [scope.tenantId, scope.organizationId],
  )
  return rows.map((row) => row.id)
}

const sameIds = (left: string[], right: string[]) => left.length === right.length && left.every((id, index) => id === right[index])

async function rejectCurrencyChange(refusal: BaseCurrencyChangeRefusal): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(refusal.status, {
    error: translate(refusal.messageKey, refusal.messageFallback),
    code: refusal.code,
  })
}

export async function enforceCurrencyReferenceFence(
  em: EntityManager,
  currency: BaseCurrencyScope & { id: string; isBase: boolean },
): Promise<void> {
  requireTransaction(em)
  const { id, isBase, tenantId, organizationId } = currency
  for (const guard of listBaseCurrencyChangeGuards()) {
    const refusal = await guard.checkReference?.(em, { id, isBase, tenantId, organizationId })
    if (refusal) await rejectCurrencyChange(refusal)
  }
}

/**
 * Compares the live base after the write with `before` and, if it changed,
 * consults every guard. Throws the first refusal as a CrudHttpError so the
 * surrounding transaction rolls back.
 */
export async function enforceBaseCurrencyFence(
  em: EntityManager,
  scope: BaseCurrencyScope,
  before: string[],
  operation: BaseCurrencyChangeOperation,
): Promise<void> {
  const after = await readLiveBaseCurrencyIds(em, scope)
  if (sameIds(before, after)) return
  const change: BaseCurrencyChange = { ...scope, operation, before, after }
  for (const guard of listBaseCurrencyChangeGuards()) {
    const refusal = await guard.check(em, change)
    if (refusal) await rejectCurrencyChange(refusal)
  }
}
