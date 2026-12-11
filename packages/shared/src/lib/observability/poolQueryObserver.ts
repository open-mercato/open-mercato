/**
 * Registration seam for an in-process pool query observer (perf/apm-variants
 * branch). `@open-mercato/shared` owns the pool, so it owns the wrapper; an
 * observer living in another package registers itself here at bootstrap.
 *
 * With nothing registered `observePoolQueries` returns before touching the pool:
 * no `connect` listener, no wrapped `client.query`, no per-query allocation.
 * State lives on `globalThis` so every server chunk shares one registration.
 */
export type PoolQueryObserver<Token> = {
  queryStarted(startedAt: number): Token
  queryFinished(token: Token, text: string | null, startedAt: number, finishedAt: number, failed: boolean): void
}

type ErasedPoolQueryObserver = PoolQueryObserver<unknown>

type PoolQueryObserverState = {
  observer: ErasedPoolQueryObserver | null
  observerErrors: number
}

type QueryFunction = (...args: unknown[]) => unknown
type QueryableClient = { query: QueryFunction }
type ClientSource = { on(event: 'connect', listener: (client: object) => void): unknown }
type SubmittableQuery = {
  submit: QueryFunction
  handleError?: unknown
  handleReadyForQuery?: unknown
}

const STATE_KEY = Symbol.for('open-mercato.observability.poolQueryObserver')
const OBSERVED_CLIENT = Symbol.for('open-mercato.observability.poolQueryObserver.client')

type GlobalWithPoolQueryObserver = typeof globalThis & {
  [STATE_KEY]?: PoolQueryObserverState
}

function readState(): PoolQueryObserverState | undefined {
  return (globalThis as GlobalWithPoolQueryObserver)[STATE_KEY]
}

function ensureState(): PoolQueryObserverState {
  const scope = globalThis as GlobalWithPoolQueryObserver
  scope[STATE_KEY] ??= { observer: null, observerErrors: 0 }
  return scope[STATE_KEY]
}

export function registerPoolQueryObserver<Token>(observer: PoolQueryObserver<Token>): () => void {
  const state = ensureState()
  const erased: ErasedPoolQueryObserver = {
    queryStarted: (startedAt) => observer.queryStarted(startedAt),
    queryFinished: (token, text, startedAt, finishedAt, failed) =>
      observer.queryFinished(token as Token, text, startedAt, finishedAt, failed),
  }
  state.observer = erased
  return () => {
    if (state.observer === erased) state.observer = null
  }
}

export function hasPoolQueryObserver(): boolean {
  return Boolean(readState()?.observer)
}

export function readPoolQueryObserverErrorCount(): number {
  return readState()?.observerErrors ?? 0
}

export function readStatementText(args: readonly unknown[]): string | null {
  const [first] = args
  if (typeof first === 'string') return first
  if (first && typeof first === 'object') {
    const text = (first as { text?: unknown }).text
    if (typeof text === 'string') return text
  }
  return null
}

function isSubmittable(value: unknown): value is SubmittableQuery {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { submit?: unknown }).submit === 'function'
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
}

function createFinisher(
  state: PoolQueryObserverState,
  observer: ErasedPoolQueryObserver,
  token: unknown,
  text: string | null,
  startedAt: number,
): (failed: boolean) => void {
  let settled = false
  return (failed) => {
    if (settled) return
    settled = true
    const finishedAt = performance.now()
    try {
      observer.queryFinished(token, text, startedAt, finishedAt, failed)
    } catch {
      state.observerErrors += 1
    }
  }
}

function hookSubmittable(submittable: SubmittableQuery, finish: (failed: boolean) => void): boolean {
  const handleReadyForQuery = submittable.handleReadyForQuery
  if (typeof handleReadyForQuery !== 'function') return false
  const handleError = submittable.handleError
  if (typeof handleError === 'function') {
    const originalHandleError = handleError as QueryFunction
    submittable.handleError = function observedHandleError(this: unknown, ...args: unknown[]) {
      finish(true)
      return originalHandleError.apply(this, args)
    }
  }
  const originalHandleReadyForQuery = handleReadyForQuery as QueryFunction
  submittable.handleReadyForQuery = function observedHandleReadyForQuery(this: unknown, ...args: unknown[]) {
    finish(false)
    return originalHandleReadyForQuery.apply(this, args)
  }
  return true
}

function callObserved(
  query: QueryFunction,
  receiver: unknown,
  args: unknown[],
  finish: (failed: boolean) => void,
): unknown {
  try {
    return query.apply(receiver, args)
  } catch (error) {
    finish(true)
    throw error
  }
}

function runObservedQuery(
  state: PoolQueryObserverState,
  observer: ErasedPoolQueryObserver,
  query: QueryFunction,
  receiver: unknown,
  args: unknown[],
): unknown {
  const startedAt = performance.now()
  let token: unknown
  try {
    token = observer.queryStarted(startedAt)
  } catch {
    state.observerErrors += 1
    return query.apply(receiver, args)
  }
  const finish = createFinisher(state, observer, token, readStatementText(args), startedAt)
  const [first] = args

  if (isSubmittable(first)) {
    let hooked = false
    try {
      hooked = hookSubmittable(first, finish)
    } catch {
      state.observerErrors += 1
    }
    const submitted = callObserved(query, receiver, args, finish)
    if (!hooked) finish(false)
    return submitted
  }

  const lastIndex = args.length - 1
  const callback = lastIndex >= 0 ? args[lastIndex] : undefined
  if (typeof callback === 'function') {
    const originalCallback = callback as QueryFunction
    args[lastIndex] = function observedCallback(this: unknown, ...callbackArgs: unknown[]) {
      finish(callbackArgs[0] !== null && callbackArgs[0] !== undefined)
      return originalCallback.apply(this, callbackArgs)
    }
    return callObserved(query, receiver, args, finish)
  }

  const result = callObserved(query, receiver, args, finish)
  if (!isThenable(result)) {
    finish(false)
    return result
  }
  return result.then(
    (value) => {
      finish(false)
      return value
    },
    (error: unknown) => {
      finish(true)
      throw error
    },
  )
}

export function instrumentClientQueries(client: object, state: PoolQueryObserverState = ensureState()): void {
  const marked = client as QueryableClient & { [OBSERVED_CLIENT]?: true }
  if (marked[OBSERVED_CLIENT] || typeof marked.query !== 'function') return
  marked[OBSERVED_CLIENT] = true
  const query = marked.query
  marked.query = function observedQuery(this: unknown, ...args: unknown[]) {
    const observer = state.observer
    if (!observer) return query.apply(this, args)
    return runObservedQuery(state, observer, query, this, args)
  }
}

/**
 * Wrap every client the pool hands out. Must run before `configureDatabasePool`,
 * which (with Enterprise RLS) freezes the pool facade. Returns whether a wrapper
 * was installed.
 */
export function observePoolQueries(pool: ClientSource): boolean {
  const state = readState()
  if (!state?.observer) return false
  pool.on('connect', (client) => instrumentClientQueries(client, state))
  return true
}
