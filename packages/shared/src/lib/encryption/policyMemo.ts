import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryExecutorProvider } from 'kysely'
import { getRequestScopeSlot } from '../di/request-scope'
import { parseNumberWithDefault } from '../number'
import type { EncryptedFieldRule, EncryptionMapRecord } from './tenantDataEncryptionService'

export type KyselyPolicyExecutor = QueryExecutorProvider & {
  readonly isTransaction?: boolean
}

export type KyselyPolicyTransaction = KyselyPolicyExecutor & {
  readonly isTransaction: true
}

export function isKyselyTransaction(executor: unknown): executor is KyselyPolicyTransaction {
  return Boolean(
    executor
    && typeof executor === 'object'
    && typeof (executor as Partial<QueryExecutorProvider>).getExecutor === 'function'
    && (executor as { isTransaction?: unknown }).isTransaction === true,
  )
}

export type ResolvedEncryptionPolicy = {
  map: EncryptionMapRecord | null
  fields: EncryptedFieldRule[]
  organizationFields?: EncryptedFieldRule[]
}

export type EncryptionMapRows = Record<string, unknown>[]

type PolicyMemo = {
  generation: number
  entries: Map<string, Promise<ResolvedEncryptionPolicy>>
}

type RequestPolicyGroup = {
  openedAt: number
  entries: Map<string, Promise<unknown>>
}

type RequestPolicyMemo = {
  generation: number
  maxAgeMs: number
  groups: Map<string, RequestPolicyGroup>
}

type EncryptionPolicyMemoState = {
  policyMemos: WeakMap<object, PolicyMemo>
  generation: number
}

const ENCRYPTION_POLICY_MEMO_STATE_KEY = Symbol.for('@open-mercato/shared.encryptionPolicyMemoState')

type GlobalWithEncryptionPolicyMemoState = typeof globalThis & {
  [ENCRYPTION_POLICY_MEMO_STATE_KEY]?: EncryptionPolicyMemoState
}

function getEncryptionPolicyMemoState(): EncryptionPolicyMemoState {
  const scope = globalThis as GlobalWithEncryptionPolicyMemoState
  let state = scope[ENCRYPTION_POLICY_MEMO_STATE_KEY]
  if (!state) {
    state = {
      policyMemos: new WeakMap<object, PolicyMemo>(),
      generation: 0,
    }
    scope[ENCRYPTION_POLICY_MEMO_STATE_KEY] = state
  }
  return state
}

const REQUEST_POLICY_MEMO_SLOT = Symbol.for('open-mercato.encryption.requestPolicyGroups')
const DEFAULT_REQUEST_POLICY_MEMO_MS = 5_000

function readOpenTransaction(em: EntityManager): object | null {
  const candidate = em as unknown as { getTransactionContext?: () => unknown }
  const context = typeof candidate.getTransactionContext === 'function'
    ? candidate.getTransactionContext()
    : undefined
  return context && typeof context === 'object' ? context : null
}

function resolvePolicyMemoOwners(em?: EntityManager, trx?: KyselyPolicyExecutor): object[] {
  if (isKyselyTransaction(trx)) return [trx]
  if (!em) return []
  const transaction = readOpenTransaction(em)
  return transaction ? [transaction, em] : [em]
}

/** The resolved policies of an EntityManager or its open transaction (including a Kysely `trx`). */
export function getEncryptionPolicyMemo(
  em: EntityManager | undefined,
  trx?: KyselyPolicyExecutor,
): Map<string, Promise<ResolvedEncryptionPolicy>> {
  const [owner] = resolvePolicyMemoOwners(em, trx)
  if (!owner) return new Map()
  const state = getEncryptionPolicyMemoState()
  const existing = state.policyMemos.get(owner)
  if (existing && existing.generation === state.generation) return existing.entries
  const memo: PolicyMemo = { generation: state.generation, entries: new Map() }
  state.policyMemos.set(owner, memo)
  return memo.entries
}

/** Maximum age of a request-scoped policy read; `0` turns the request memo off. */
export function resolveRequestPolicyMemoMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseNumberWithDefault(env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS, DEFAULT_REQUEST_POLICY_MEMO_MS, { min: 0 })
}

function currentRequestPolicyMemo(): RequestPolicyMemo | null {
  const state = getEncryptionPolicyMemoState()
  const memo = getRequestScopeSlot<RequestPolicyMemo>(REQUEST_POLICY_MEMO_SLOT, () => ({
    generation: state.generation,
    maxAgeMs: resolveRequestPolicyMemoMaxAgeMs(),
    groups: new Map(),
  }))
  if (!memo) return null
  if (memo.generation !== state.generation) {
    memo.groups = new Map()
    memo.generation = state.generation
  }
  return memo
}

export type MemoizedEncryptionReadOptions = {
  requestScopeKey?: string
  memoizeNonTransactionalEntityManager?: boolean
  /** Publish the read only once it succeeds, so concurrent callers never share a failing read. */
  cacheOnlyOnSuccess?: boolean
  /** Optional Kysely executor; when `isTransaction === true`, isolates memo on `trx` and bypasses request memo. */
  trx?: KyselyPolicyExecutor
}

function rememberUntilRejected<T>(entries: Map<string, T>, key: string, entry: T, policy: Promise<unknown>): void {
  entries.set(key, entry)
  policy.catch(() => {
    if (entries.get(key) === entry) entries.delete(key)
  })
}

/**
 * Resolve one encryption-policy read (or the map rows a policy is resolved from) through the
 * narrowest memo that is safe for the caller:
 *
 * 1. an EntityManager inside an open transaction keeps the transaction-keyed memo, so a map written
 *    in that transaction is visible to it and never reaches anyone else before it commits;
 * 2. inside an owned request scope, every container, fork and EntityManager-less call of the
 *    request shares one read per scope for at most `OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS`;
 * 3. otherwise the per-EntityManager memo, or no memo when no EntityManager was handed in.
 *
 * Map writers and flushes that write encryption maps drop both memos (`forgetEncryptionPolicyMemo`),
 * and an in-process map invalidation retires all of them (`invalidateEncryptionPolicyMemos`).
 */
function resolveMemoizedRead<T>(
  key: string,
  em: EntityManager | undefined,
  load: (requestScoped: boolean) => Promise<T>,
  getMemo: ((em: EntityManager | undefined, trx?: KyselyPolicyExecutor) => Map<string, Promise<T>>) | undefined,
  options?: MemoizedEncryptionReadOptions,
): Promise<T> {
  const kyselyTrx = isKyselyTransaction(options?.trx) ? options.trx : undefined
  const inTransaction = kyselyTrx !== undefined || (em ? readOpenTransaction(em) !== null : false)
  const requestMemo = inTransaction ? null : currentRequestPolicyMemo()
  if (requestMemo && requestMemo.maxAgeMs > 0) {
    const maxAgeMs = requestMemo.maxAgeMs
    const now = Date.now()
    const groupKey = options?.requestScopeKey ?? key
    let group = requestMemo.groups.get(groupKey)
    if (!group || now - group.openedAt > maxAgeMs) {
      group = { openedAt: now, entries: new Map() }
      requestMemo.groups.set(groupKey, group)
    }
    const entries = group.entries
    const cached = entries.get(key)
    if (cached) return cached as Promise<T>
    const policy = load(true)
    if (options?.cacheOnlyOnSuccess) {
      return policy.then((value) => {
        if (!entries.has(key)) entries.set(key, Promise.resolve(value))
        return value
      })
    }
    rememberUntilRejected(entries, key, policy, policy)
    return policy
  }
  if (!getMemo) return load(false)
  if (!kyselyTrx && (!em || options?.memoizeNonTransactionalEntityManager === false)) return load(false)
  const memo = getMemo(em, kyselyTrx)
  const pending = memo.get(key)
  if (pending) return pending
  const policy = load(false)
  if (options?.cacheOnlyOnSuccess) {
    return policy.then((value) => {
      if (getMemo(em, kyselyTrx) === memo && !memo.has(key)) memo.set(key, Promise.resolve(value))
      return value
    })
  }
  rememberUntilRejected(memo, key, policy, policy)
  return policy
}

export function resolveMemoizedEncryptionScopeRows(
  key: string,
  em: EntityManager | undefined,
  load: () => Promise<EncryptionMapRows | null>,
  options?: MemoizedEncryptionReadOptions,
): Promise<EncryptionMapRows | null> {
  return resolveMemoizedRead(key, em, load, undefined, options)
}

export function resolveMemoizedEncryptionPolicy(
  key: string,
  em: EntityManager | undefined,
  load: (requestScoped: boolean) => Promise<ResolvedEncryptionPolicy>,
  options?: MemoizedEncryptionReadOptions,
): Promise<ResolvedEncryptionPolicy> {
  return resolveMemoizedRead(key, em, load, getEncryptionPolicyMemo, options)
}

/** Retire every policy memo of this process; called after an encryption map is invalidated. */
export function invalidateEncryptionPolicyMemos(): void {
  getEncryptionPolicyMemoState().generation += 1
}

/** Retire the unit-of-work memo on every flush, including when a request memo survives. */
export function forgetUnitOfWorkEncryptionPolicyMemo(
  em: EntityManager | null | undefined,
  trx?: KyselyPolicyExecutor,
): void {
  if (!em && !isKyselyTransaction(trx)) return
  const { policyMemos } = getEncryptionPolicyMemoState()
  for (const owner of resolvePolicyMemoOwners(em ?? undefined, trx)) policyMemos.delete(owner)
}

/** A map write also retires the bounded request memo shared across EntityManagers. */
export function forgetEncryptionPolicyMemo(
  em: EntityManager | null | undefined,
  trx?: KyselyPolicyExecutor,
): void {
  forgetUnitOfWorkEncryptionPolicyMemo(em, trx)
  currentRequestPolicyMemo()?.groups.clear()
}
