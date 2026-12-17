export type DatabaseExecutionSource = 'identity' | 'api' | 'page' | 'portal' | 'public-token' | 'worker' | 'event' | 'scheduler' | 'cli' | 'maintenance'

export type DatabaseExecutionContext =
  | Readonly<{ kind: 'tenant'; tenantId: string; source: DatabaseExecutionSource; operation?: string }>
  | Readonly<{ kind: 'identity'; tenantId: string | null; source: 'identity'; operation?: string }>
  | Readonly<{ kind: 'maintenance'; tenantId: null; source: 'maintenance' | 'cli' | 'scheduler'; operation: string }>

export type DatabaseInvocation = Readonly<{ token: symbol; isActive(): boolean }>

const invalidContextKey = Symbol.for('@open-mercato/shared.invalidDatabaseExecutionContext.v1')

export class InvalidDatabaseExecutionContextError extends Error {
  readonly [invalidContextKey] = true
  constructor(message: string) {
    super(message)
    this.name = 'InvalidDatabaseExecutionContextError'
  }
}

export function isInvalidDatabaseExecutionContextError(value: unknown): value is InvalidDatabaseExecutionContextError {
  return value instanceof Error && invalidContextKey in value && value[invalidContextKey] === true
}

export type DatabaseContextResolution =
  | Readonly<{ status: 'resolved'; context: DatabaseExecutionContext; invocation: DatabaseInvocation }>
  | Readonly<{ status: 'absent' }>
  | Readonly<{ status: 'unavailable'; error: Error }>

export type DatabaseStorageDescriptor = Readonly<{
  kind: string
  schema: string
  tables: readonly string[]
  configuration: Readonly<Record<string, string | number | boolean>>
}>

export type DatabasePoolDescriptor = Readonly<{
  id: string
  purpose: 'runtime' | 'maintenance' | 'transport'
  tables: readonly string[] | 'primary'
  metadata?(): readonly DatabaseTableMetadata[] | undefined
}>

export type DatabaseTransportDescriptor = Readonly<{ id: string; kind: 'pool' | 'client'; mode: 'publish' | 'listen'; channel: string }>

export type DatabaseTableMetadata = Readonly<{
  schema: string
  table: string
  tenantColumn: string | null
  tenantType: string | null
  tenantNullable: boolean | null
}>

export type DatabasePoolLifecycle = Readonly<{
  ready(): Promise<void>
  dispose(): void
}>

export type DatabaseRuntimeAdapter = Readonly<{
  id: string
  version: string
  configurationKey: string
  configurePool(pool: object, descriptor: DatabasePoolDescriptor): DatabasePoolLifecycle
  configureTransport?(connection: object, descriptor: DatabaseTransportDescriptor): DatabasePoolLifecycle
  run<Result>(context: DatabaseExecutionContext, callback: () => Result): Result
  runFresh?<Result>(context: DatabaseExecutionContext, callback: () => Result): Result
  currentContext?(): DatabaseExecutionContext | undefined
  /** Runs `callback` outside any execution context (background infrastructure work such as pool health probes). */
  runDetached?<Result>(callback: () => Result): Result
  /** Equal keys guarantee equal row visibility on the same pooled executor. Undefined opts out. */
  currentReadVisibilityKey?(): string | undefined
  connectionUrl?(purpose: 'runtime' | 'maintenance', defaultUrl: string): string
  beforeMigrate?(): Promise<void>
  afterMigrate?(): Promise<void>
  recoverMigrationReindex?: boolean
  storageMode?(descriptor: DatabaseStorageDescriptor): 'provision' | 'validate'
}>

export type DatabaseExecutionContextResolver = () => Promise<DatabaseContextResolution>

type RegisteredPool = {
  descriptor: DatabasePoolDescriptor
  lifecycle: DatabasePoolLifecycle
}

type DatabaseRuntimeState = {
  adapter?: DatabaseRuntimeAdapter
  pools: WeakMap<object, RegisteredPool>
  poolExecutors?: WeakMap<object, object>
  transports?: WeakMap<object, Readonly<{ descriptor: DatabaseTransportDescriptor; lifecycle: DatabasePoolLifecycle }>>
  activePools: number
  initializationStarted: boolean
  resolvers: Map<string, DatabaseExecutionContextResolver>
}

const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')

function state(): DatabaseRuntimeState {
  const globals = globalThis as typeof globalThis & { [runtimeKey]?: DatabaseRuntimeState }
  globals[runtimeKey] ??= { pools: new WeakMap(), activePools: 0, initializationStarted: false, resolvers: new Map() }
  return globals[runtimeKey]
}

export function registerDatabaseRuntimeAdapter(adapter: DatabaseRuntimeAdapter): void {
  const current = state()
  if (current.adapter) {
    if (
      current.adapter.id === adapter.id
      && current.adapter.version === adapter.version
      && current.adapter.configurationKey === adapter.configurationKey
    ) return
    throw new Error('[internal] Database runtime configuration changed; drain pools and restart')
  }
  if (current.initializationStarted || current.activePools > 0) {
    throw new Error('[internal] Database runtime must be registered before connection pools initialize')
  }
  current.adapter = Object.freeze({ ...adapter })
}

export function beginDatabaseInitialization(): boolean {
  const current = state()
  current.initializationStarted = true
  return current.adapter !== undefined
}

export function registerDatabaseExecutionContextResolver(
  id: string,
  resolver: DatabaseExecutionContextResolver,
): void {
  if (!id.trim()) throw new Error('[internal] Database execution context resolver requires an id')
  const resolvers = state().resolvers
  if (!resolvers.has(id)) resolvers.set(id, resolver)
}

export async function resolveDatabaseExecutionContext(): Promise<Exclude<DatabaseContextResolution, { status: 'unavailable' }>> {
  for (const resolver of state().resolvers.values()) {
    const resolution = await resolver()
    if (resolution.status === 'unavailable') throw resolution.error
    if (resolution.status === 'resolved') {
      return Object.freeze({
        ...resolution,
        context: Object.freeze({ ...resolution.context }),
      })
    }
  }
  return Object.freeze({ status: 'absent' })
}

export function currentDatabaseExecutionContext(): DatabaseExecutionContext | undefined {
  return state().adapter?.currentContext?.()
}

export async function resolveCurrentDatabaseExecutionContext(): Promise<DatabaseExecutionContext | undefined> {
  const current = currentDatabaseExecutionContext()
  if (current) return current
  if (!state().adapter) return undefined
  const resolution = await resolveDatabaseExecutionContext()
  if (resolution.status === 'absent') return undefined
  if (!resolution.invocation.isActive()) throw new Error('[internal] Database invocation has completed')
  return resolution.context
}

export function isDatabaseRuntimeEnabled(): boolean {
  return Boolean(state().adapter)
}

export function registerDatabasePoolExecutor(pool: object, executor: object): void {
  const current = state()
  if (!current.pools.has(pool)) throw new Error('[internal] Database executor requires a configured pool')
  const executors = current.poolExecutors ??= new WeakMap()
  const existing = executors.get(executor)
  if (existing && existing !== pool) throw new Error('[internal] Database executor was registered with conflicting pools')
  executors.set(executor, pool)
}

export function currentDatabaseReadVisibilityKey(executor: object): string | undefined {
  const current = state()
  const pool = current.poolExecutors?.get(executor)
  if (!pool || current.pools.get(pool)?.descriptor.purpose !== 'runtime') return undefined
  const adapter = current.adapter
  return adapter ? adapter.currentReadVisibilityKey?.() : ''
}

export function runWithDatabaseExecutionContext<Result>(
  context: DatabaseExecutionContext,
  callback: () => Result,
): Result {
  const adapter = state().adapter
  return adapter ? adapter.run(Object.freeze({ ...context }), callback) : callback()
}

export function runWithFreshDatabaseExecutionContext<Result>(
  context: DatabaseExecutionContext,
  callback: () => Result,
): Result {
  const adapter = state().adapter
  const captured = Object.freeze({ ...context })
  return adapter ? (adapter.runFresh ?? adapter.run)(captured, callback) : callback()
}

/**
 * Runs infrastructure work (e.g. read-replica health probes) outside whatever
 * database execution context the caller happens to be in, so it does not
 * outlive or borrow a request's tenant scope.
 */
export function runDetachedFromDatabaseExecutionContext<Result>(callback: () => Result): Result {
  const adapter = state().adapter
  return adapter?.runDetached ? adapter.runDetached(callback) : callback()
}

export function resolveDatabaseConnectionUrl(
  purpose: 'runtime' | 'maintenance',
  defaultUrl: string,
): string {
  return state().adapter?.connectionUrl?.(purpose, defaultUrl) ?? defaultUrl
}

export function configureDatabasePool(pool: object, descriptor: DatabasePoolDescriptor): DatabasePoolLifecycle {
  const current = state()
  const existing = current.pools.get(pool)
  if (existing) {
    if (
      existing.descriptor.id !== descriptor.id
      || existing.descriptor.purpose !== descriptor.purpose
      || JSON.stringify(existing.descriptor.tables) !== JSON.stringify(descriptor.tables)
    ) throw new Error('[internal] Database pool was registered with conflicting identities')
    return existing.lifecycle
  }
  const captured = Object.freeze({
    ...descriptor,
    tables: descriptor.tables === 'primary' ? 'primary' : Object.freeze([...descriptor.tables]),
  })
  const configured = current.adapter?.configurePool(pool, captured)
  let disposed = false
  let readiness: Promise<void> | undefined
  const lifecycle: DatabasePoolLifecycle = Object.freeze({
    ready: async () => {
      if (disposed) throw new Error('[internal] Database pool lifecycle is already disposed')
      readiness ??= Promise.resolve().then(() => configured?.ready())
      await readiness
    },
    dispose: () => {
      if (disposed) return
      configured?.dispose()
      disposed = true
      current.pools.delete(pool)
      current.activePools -= 1
    },
  })
  current.pools.set(pool, { descriptor: captured, lifecycle })
  current.activePools += 1
  return lifecycle
}

export async function beforeDatabaseMigrate(): Promise<void> {
  await state().adapter?.beforeMigrate?.()
}

export async function afterDatabaseMigrate(): Promise<void> {
  await state().adapter?.afterMigrate?.()
}

export function shouldRecoverDatabaseMigrationReindex(): boolean {
  return state().adapter?.recoverMigrationReindex === true
}

export function databaseStorageMode(descriptor: DatabaseStorageDescriptor): 'provision' | 'validate' {
  return state().adapter?.storageMode?.(descriptor) ?? 'provision'
}

export function configureDatabaseTransport(connection: object, descriptor: DatabaseTransportDescriptor): DatabasePoolLifecycle {
  const current = state()
  current.transports ??= new WeakMap()
  const existing = current.transports.get(connection)
  if (existing) {
    if (JSON.stringify(existing.descriptor) !== JSON.stringify(descriptor)) throw new Error('[internal] Database transport was registered with conflicting identities')
    return existing.lifecycle
  }
  if (current.adapter && !current.adapter.configureTransport) throw new Error('[internal] Active database runtime does not support transport connections')
  const captured = Object.freeze({ ...descriptor })
  const configured = current.adapter?.configureTransport?.(connection, captured)
  let disposed = false
  const lifecycle = Object.freeze({
    ready: async () => {
      if (disposed) throw new Error('[internal] Database transport is disposed')
      await configured?.ready()
    },
    dispose: () => {
      if (disposed) return
      configured?.dispose()
      disposed = true
      current.transports?.delete(connection)
      current.activePools -= 1
    },
  })
  current.transports.set(connection, { descriptor: captured, lifecycle })
  current.activePools += 1
  return lifecycle
}
