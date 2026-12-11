import 'dotenv/config'
import 'reflect-metadata'
import { MikroORM } from '@mikro-orm/core'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { PostgreSqlDriver, type EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { performance } from 'node:perf_hooks'
import { getSslConfig } from './ssl'
import { beginDatabaseInitialization, configureDatabasePool, currentDatabaseExecutionContext, registerDatabasePoolExecutor, resolveDatabaseConnectionUrl, type DatabasePoolLifecycle, type DatabaseTableMetadata } from './runtime'
import { transactionCommitSubscriber } from './afterCommit'
import { countPoolStatementsPerRequest } from './requestCost'
import { createLogger } from '../logger'
import {
  getTelemetryRuntime,
  recordTelemetryMetric,
  registerTelemetryMetricCollector,
} from '../telemetry/runtime'
import { findDuplicateRegisteredEntityClassNames } from './duplicateEntities'
import { classifyReplicaReadFailure } from './pg-errors'
import { redactDatabaseUrl, resolveReadReplicaConfig, type ReadReplicaConfig } from './read-replica-config'
import { createReplicaAwareDriver, ReplicaAwarePostgreSqlDriver, replicaPoolId } from './replica-driver'
import {
  toDuplicateEntityClassNameFields,
  type DuplicateEntityClassNameGroup,
} from './duplicateEntityClassNames'

const logger = createLogger('shared').child({ component: 'orm' })

export type AppMikroORM = MikroORM<PostgreSqlDriver, PostgreSqlEntityManager<PostgreSqlDriver>>

type OrmPurpose = 'runtime' | 'maintenance'
type OrmState = {
  instance?: AppMikroORM
  initialization?: Promise<AppMikroORM>
  disposeInstrumentation?: () => void
  lifecycle?: DatabasePoolLifecycle
  disposeReplicaPools?: () => void
}
const GLOBAL_ORM_STATES_KEY = Symbol.for('@open-mercato/shared.ormStates')

function getOrmStates(): Record<OrmPurpose, OrmState> {
  const globalStore = globalThis as unknown as Record<
    symbol,
    Partial<Record<OrmPurpose, OrmState>> | undefined
  >
  const existing = globalStore[GLOBAL_ORM_STATES_KEY]
  if (existing && typeof existing === 'object') {
    if (!existing.runtime) existing.runtime = {}
    if (!existing.maintenance) existing.maintenance = {}
    return existing as Record<OrmPurpose, OrmState>
  }
  const created: Record<OrmPurpose, OrmState> = { runtime: {}, maintenance: {} }
  globalStore[GLOBAL_ORM_STATES_KEY] = created
  return created
}

// Use globalThis so standalone apps survive duplicated shared package module instances.
const GLOBAL_ENTITIES_KEY = '__openMercatoOrmEntities__'
// Same reason, plus HMR: a module-level map would reset on the very reloads it exists to
// deduplicate across.
const GLOBAL_REPORTED_DUPLICATE_ENTITY_NAMES_KEY = '__openMercatoReportedDuplicateEntityClassNames__'

function getReportedDuplicateEntityClassNames(): Map<string, string> {
  const globals = globalThis as Record<string, unknown>
  const existing = globals[GLOBAL_REPORTED_DUPLICATE_ENTITY_NAMES_KEY]
  if (existing instanceof Map) return existing as Map<string, string>
  const created = new Map<string, string>()
  globals[GLOBAL_REPORTED_DUPLICATE_ENTITY_NAMES_KEY] = created
  return created
}

/**
 * Identifies a collision by the modules and files that contribute to it, so a
 * re-registration reporting the same name from a different pair of modules is a new
 * collision rather than a repeat.
 */
function fingerprintCollision(group: DuplicateEntityClassNameGroup): string {
  return group.sources
    .map((source) => `${source.moduleId ?? ''}|${source.sourcePath ?? ''}`)
    .sort((left, right) => left.localeCompare(right))
    .join(',')
}

function getRegisteredEntities(): any[] | null {
  return (globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY] as any[] | null ?? null
}

function setRegisteredEntities(entities: any[]): void {
  (globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY] = entities
}

/**
 * A duplicate entity class name across modules corrupts entity resolution silently, and
 * no build step catches it. Report it here — the one point every registration path goes
 * through — so the logs name the cause instead of only its distant symptoms.
 */
function warnOnDuplicateEntityClassNames(entities: readonly unknown[]): void {
  try {
    const duplicates = findDuplicateRegisteredEntityClassNames(entities)
    // Development re-runs registration on every HMR reload, so report a collision only
    // when it appears or its contributing modules change. Reprinting the same warning on
    // every reload buries it, while tracking the previous registration rather than every
    // name ever seen keeps a collision that was fixed and reintroduced reportable.
    const reported = getReportedDuplicateEntityClassNames()
    const current = new Map(duplicates.map((group) => [group.className, fingerprintCollision(group)]))
    const fresh = duplicates.filter((group) => reported.get(group.className) !== current.get(group.className))
    reported.clear()
    for (const [className, fingerprint] of current) reported.set(className, fingerprint)
    if (fresh.length === 0) return
    logger.warn('Duplicate entity class names across enabled modules', toDuplicateEntityClassNameFields(fresh))
  } catch (err) {
    // This check is a diagnostic. It must never be the reason a bootstrap fails.
    logger.debug('Duplicate entity class name check skipped', { err })
  }
}

export function registerOrmEntities(entities: any[]) {
  warnOnDuplicateEntityClassNames(entities)
  if (getRegisteredEntities() !== null && process.env.NODE_ENV === 'development') {
    logger.debug('ORM entities re-registered (this may occur during HMR)')
  }
  setRegisteredEntities(entities)
}

export function getOrmEntities(): any[] {
  const entities = getRegisteredEntities()
  if (!entities) {
    throw new Error('[Bootstrap] ORM entities not registered. Call registerOrmEntities() at bootstrap.')
  }
  return entities
}

export type ResolvedPoolConfig = {
  poolMin: number
  poolMax: number
  poolIdleTimeout: number
  poolAcquireTimeout: number
  idleSessionTimeoutMs: number | undefined
  idleInTransactionTimeoutMs: number | undefined
  statementTimeoutMs: number | undefined
  lockTimeoutMs: number | undefined
}

// Parse an optional positive-millisecond env var. Returns undefined when unset,
// non-numeric, or non-positive so callers treat "no value" as "no timeout".
function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  const parsed = parseInt(raw || '')
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export function resolvePoolConfig(env: NodeJS.ProcessEnv = process.env): ResolvedPoolConfig {
  const idleSessionTimeoutEnv = parseInt(env.DB_IDLE_SESSION_TIMEOUT_MS || '')
  const idleInTxTimeoutEnv = parseInt(env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS || '')
  return {
    poolMin: parseInt(env.DB_POOL_MIN || '2'),
    poolMax: parseInt(env.DB_POOL_MAX || '20'),
    poolIdleTimeout: parseInt(env.DB_POOL_IDLE_TIMEOUT || '30000'),
    poolAcquireTimeout: parseInt(env.DB_POOL_ACQUIRE_TIMEOUT || '6000'),
    idleSessionTimeoutMs: Number.isFinite(idleSessionTimeoutEnv)
      ? idleSessionTimeoutEnv
      : env.NODE_ENV === 'production'
        ? undefined
        : 600_000,
    // Finite default in every environment (including production) so a leaked or idle
    // open transaction cannot pin a pool connection indefinitely and exhaust the pool.
    // Mirrors the long-standing dev value; override (incl. 0 to disable) via env.
    idleInTransactionTimeoutMs: Number.isFinite(idleInTxTimeoutEnv) ? idleInTxTimeoutEnv : 120_000,
    // Opt-in guards against runaway statements and lock waits. No timeout when unset.
    statementTimeoutMs: parsePositiveIntEnv(env.DB_STATEMENT_TIMEOUT_MS),
    lockTimeoutMs: parsePositiveIntEnv(env.DB_LOCK_TIMEOUT_MS),
  }
}

export type DriverOptionsKind = 'primary' | 'replica'

export type SharedDriverOptions = {
  connectionTimeoutMillis: number
  idle_in_transaction_session_timeout: number | undefined
  statement_timeout: number | undefined
  lock_timeout: number | undefined
  options: string | undefined
  ssl: { rejectUnauthorized: boolean } | undefined
}

const READ_ONLY_SESSION_OPTION = '-c default_transaction_read_only=on'

/**
 * The pg pool/session settings every ORM connection uses. MikroORM replaces a
 * replica's `driverOptions` wholesale instead of merging them with the primary's,
 * so both kinds are built here to keep timeouts, TLS and session options in step.
 * Replica sessions are additionally forced read-only (defense in depth).
 */
export function buildDriverOptions(
  kind: DriverOptionsKind,
  poolConfig: ResolvedPoolConfig,
  connectionUrl?: string,
): SharedDriverOptions {
  const sessionOptions = [
    poolConfig.idleSessionTimeoutMs && poolConfig.idleSessionTimeoutMs > 0
      ? `-c idle_session_timeout=${poolConfig.idleSessionTimeoutMs}`
      : undefined,
    kind === 'replica' ? READ_ONLY_SESSION_OPTION : undefined,
  ].filter((value): value is string => Boolean(value))
  return {
    connectionTimeoutMillis: poolConfig.poolAcquireTimeout,
    idle_in_transaction_session_timeout: poolConfig.idleInTransactionTimeoutMs,
    statement_timeout: poolConfig.statementTimeoutMs,
    lock_timeout: poolConfig.lockTimeoutMs,
    options: sessionOptions.length > 0 ? sessionOptions.join(' ') : undefined,
    ssl: kind === 'replica' && connectionUrl ? getSslConfig(connectionUrl) : getSslConfig(),
  }
}

type PoolEventSource = {
  on(event: 'error', listener: (err: unknown) => void): unknown
  on(event: 'connect', listener: (client: { on(event: 'error', listener: (err: unknown) => void): unknown }) => void): unknown
  options?: Record<string, unknown>
}

type PoolRelease = (release?: unknown) => void
type PoolConnectCallback = (
  err: Error | undefined,
  client: unknown,
  done: PoolRelease,
) => void

type PoolConnect = {
  (): Promise<unknown>
  (callback: PoolConnectCallback): void
}
type PromisePoolConnect = () => Promise<unknown>
type CallbackPoolConnect = (callback: PoolConnectCallback) => void

export type ObservablePool = PoolEventSource & {
  totalCount: number
  idleCount: number
  waitingCount: number
  connect: PoolConnect
  ended?: boolean
}

type RecoverablePoolClient = {
  on(event: 'error', listener: (err: unknown) => void): unknown
  release?: PoolRelease
}

type PrimaryPool = Omit<ObservablePool, 'on'> & {
  ended?: boolean
  end(): Promise<void>
  on(event: 'error', listener: (err: unknown) => void): unknown
  on(event: 'acquire' | 'connect', listener: (client: RecoverablePoolClient) => void): unknown
  on(event: 'release', listener: (err: unknown, client: RecoverablePoolClient) => void): unknown
}

const GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY = Symbol.for(
  '@open-mercato/shared.primaryPoolInstrumentation',
)

type PrimaryPoolInstrumentation = {
  dispose(): void
}

type PrimaryPoolInstrumentationStore = {
  entries: Map<ObservablePool, PrimaryPoolInstrumentation>
  collector?: () => void
  disposeCollector?: () => void
}

function primaryPoolInstrumentationStore(): PrimaryPoolInstrumentationStore {
  const globalStore = globalThis as unknown as Record<
    symbol,
    (Partial<PrimaryPoolInstrumentationStore> & { active?: PrimaryPoolInstrumentation }) | undefined
  >
  const existing = globalStore[GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY]
  if (existing) {
    if (!(existing.entries instanceof Map)) {
      existing.entries = new Map()
    }
    return existing as PrimaryPoolInstrumentationStore
  }
  const created: PrimaryPoolInstrumentationStore = { entries: new Map() }
  globalStore[GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY] = created
  return created
}

// Postgres can terminate a connection at any moment (admin termination, network
// drop, and — most relevantly for long-running daemons — the
// `idle_in_transaction_session_timeout` configured above, FATAL 25P03). Where
// node-postgres surfaces that depends on the client's state:
// - IDLE (checked into the pool): pg-pool re-emits on the pool's 'error' event.
// - CHECKED OUT (e.g. a connection pinned by an open transaction while the app
//   awaits non-DB work): pg-pool removes its idle listener, so the FATAL emits
//   on the Client itself.
// Either way an unlistened 'error' event crashes the whole process ("Scheduler
// polling engine exited unexpectedly with exit code 1"). The pool discards dead
// idle clients. The primary pool also releases checked-out dead clients below.
// The per-client listener is deliberately attached once on 'connect' and never
// removed: it is a last-resort sink whose only job is to guarantee the 'error'
// event always has a listener, in every client state. It is not error handling
// and must not be "cleaned up" — removing it reintroduces the process crash.
// A reaped IDLE client therefore logs twice (once here, once via the pool-level
// handler that pg-pool's own idle listener re-emits); the pool-level line is the
// one that identifies the client as idle.
export function attachPoolErrorHandlers(pool: PoolEventSource): void {
  pool.on('error', (err: unknown) => {
    logger.warn('Idle pg pool client error (connection reaped/terminated)', { err })
  })
  pool.on('connect', (client) => {
    client.on('error', (err: unknown) => {
      logger.warn('pg client error (connection reaped/terminated)', { err })
    })
  })
}

function attachPrimaryPoolClientRecovery(pool: PrimaryPool): void {
  const checkedOut = new WeakSet<RecoverablePoolClient>()
  pool.on('acquire', (client) => { checkedOut.add(client) })
  pool.on('release', (_error, client) => { checkedOut.delete(client) })
  pool.on('connect', (client) => {
    client.on('error', (error) => {
      if (!checkedOut.delete(client) || !client.release) return
      const release = client.release
      client.release = () => undefined

      try {
        release(error)
      } catch (releaseError) {
        logger.warn('Failed to release disconnected pg pool client', { err: releaseError })
        getTelemetryRuntime()?.reportError(releaseError, { module: 'shared', code: 'db.pool.release_failed' })
      }
    })
  })
}

function readPoolMaximum(pool: ObservablePool): number | undefined {
  const maximum = pool.options?.max
  return typeof maximum === 'number' && Number.isFinite(maximum)
    ? maximum
    : undefined
}

/**
 * Sampled primary-pool view under the app-owned `om.db.pool.*` namespace. The
 * semantic-convention `db.client.connection.*` names are left to
 * `@opentelemetry/instrumentation-pg`, which emits them as UpDownCounters in
 * OTLP mode; reusing them here would export two conflicting streams per name.
 *
 * Aggregates across all currently active (non-ended) instrumented primary pools
 * in the process so duplicated Next.js App Router production chunks cannot
 * silence another chunk's active pool by overwriting a single global slot.
 */
function recordPrimaryPoolsState(instrumentationStore: PrimaryPoolInstrumentationStore): void {
  let idle = 0
  let used = 0
  let pending = 0
  let maximumTotal = 0
  let hasMaximum = false
  let activePools = 0

  for (const [pool, instrumentation] of Array.from(instrumentationStore.entries.entries())) {
    if (pool.ended) {
      instrumentation.dispose()
      continue
    }
    activePools += 1
    const poolIdle = Math.max(0, pool.idleCount)
    const poolUsed = Math.max(0, pool.totalCount - poolIdle)
    idle += poolIdle
    used += poolUsed
    pending += Math.max(0, pool.waitingCount)

    const maximum = readPoolMaximum(pool)
    if (maximum !== undefined) {
      hasMaximum = true
      maximumTotal += maximum
    }
  }

  if (activePools === 0) return

  recordTelemetryMetric({
    kind: 'gauge',
    name: 'om.db.pool.connections',
    value: idle,
    labels: { pool: 'primary', state: 'idle' },
    unit: '{connection}',
  })
  recordTelemetryMetric({
    kind: 'gauge',
    name: 'om.db.pool.connections',
    value: used,
    labels: { pool: 'primary', state: 'used' },
    unit: '{connection}',
  })
  recordTelemetryMetric({
    kind: 'gauge',
    name: 'om.db.pool.pending_requests',
    value: pending,
    labels: { pool: 'primary' },
    unit: '{request}',
  })

  if (hasMaximum) {
    recordTelemetryMetric({
      kind: 'gauge',
      name: 'om.db.pool.max',
      value: maximumTotal,
      labels: { pool: 'primary' },
      unit: '{connection}',
    })
  }
}

function ensurePrimaryPoolCollector(instrumentationStore: PrimaryPoolInstrumentationStore): void {
  if (!instrumentationStore.collector) {
    instrumentationStore.collector = () => recordPrimaryPoolsState(instrumentationStore)
  }
  instrumentationStore.disposeCollector = registerTelemetryMetricCollector(
    instrumentationStore.collector,
  )
}

export function instrumentPrimaryPool(
  pool: ObservablePool,
  now: () => number = () => performance.now(),
): () => void {
  const instrumentationStore = primaryPoolInstrumentationStore()
  instrumentationStore.entries.get(pool)?.dispose()
  if (pool.ended) {
    return () => {}
  }

  const originalConnect = pool.connect
  let metricFailureLogged = false

  const recordWait = (startedAt: number) => {
    try {
      recordTelemetryMetric({
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        value: Math.max(0, now() - startedAt) / 1_000,
        labels: { pool: 'primary' },
        unit: 's',
      })
    } catch (err) {
      try {
        getTelemetryRuntime()?.reportError(err, {
          module: 'telemetry',
          code: 'telemetry.pool_wait_metric_failed',
        })
      } catch {}
      if (metricFailureLogged) return
      metricFailureLogged = true
      logger.warn('Failed to record pg pool acquisition wait metric', { err })
    }
  }

  const instrumentedConnect = function (
    this: ObservablePool,
    callback?: PoolConnectCallback,
  ): Promise<unknown> | void {
    const startedAt = now()
    if (typeof callback === 'function') {
      return (originalConnect as CallbackPoolConnect).call(this, (err, client, done) => {
        recordWait(startedAt)
        callback(err, client, done)
      })
    }

    try {
      return (originalConnect as PromisePoolConnect).call(this).then(
        (client: unknown) => {
          recordWait(startedAt)
          return client
        },
        (err: unknown) => {
          recordWait(startedAt)
          throw err
        },
      )
    } catch (err) {
      recordWait(startedAt)
      throw err
    }
  } as PoolConnect

  pool.connect = instrumentedConnect
  let disposed = false
  const instrumentation: PrimaryPoolInstrumentation = { dispose: () => {} }
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (pool.connect === instrumentedConnect) pool.connect = originalConnect
    if (instrumentationStore.entries.get(pool) === instrumentation) {
      instrumentationStore.entries.delete(pool)
    }
    if (instrumentationStore.entries.size === 0) {
      instrumentationStore.disposeCollector?.()
      instrumentationStore.disposeCollector = undefined
    }
  }
  instrumentation.dispose = dispose
  instrumentationStore.entries.set(pool, instrumentation)
  ensurePrimaryPoolCollector(instrumentationStore)
  return dispose
}

type ReplicaPoolEntry = {
  pool?: object
  lifecycle?: DatabasePoolLifecycle
}

type ReplicaPoolRegistry = {
  readonly entries: ReplicaPoolEntry[]
  register(index: number, pool: object): void
  dispose(): void
}

type ReplicaPlan = Readonly<{ url: string; module: string | undefined; poolId: string }>

/**
 * One entry per replica pool, in the order MikroORM receives them: the shared
 * `DATABASE_READ_URL` replicas first, then each module's own replicas.
 */
function planReplicas(config: ReadReplicaConfig | null): ReplicaPlan[] {
  if (!config) return []
  const plans: ReplicaPlan[] = config.urls.map((url, index) => ({ url, module: undefined, poolId: replicaPoolId(undefined, index) }))
  for (const [module, urls] of config.moduleUrls) {
    urls.forEach((url, index) => plans.push({ url, module, poolId: replicaPoolId(module, index) }))
  }
  return plans
}

function createReplicaPoolRegistry(
  plans: readonly ReplicaPlan[],
  metadata: () => readonly DatabaseTableMetadata[] | undefined,
): ReplicaPoolRegistry {
  const entries: ReplicaPoolEntry[] = plans.map(() => ({}))
  const descriptor = (index: number) => ({
    id: plans[index].poolId,
    purpose: 'runtime' as const,
    tables: 'primary' as const,
    metadata,
  })
  return {
    entries,
    register(index, pool) {
      const entry = entries[index]
      entry.lifecycle?.dispose()
      entry.pool = pool
      entry.lifecycle = configureDatabasePool(pool, descriptor(index))
    },
    dispose() {
      for (const entry of entries) {
        entry.lifecycle?.dispose()
        entry.lifecycle = undefined
      }
    },
  }
}

/**
 * Replica readiness at boot. An unreachable replica never fails boot: it starts
 * out of rotation and its runtime-adapter readiness is re-checked by the
 * recovery probe before it serves. A replica that is reachable but fails
 * readiness for any other reason (e.g. a tenant-boundary role or policy check)
 * fails boot, because a replica that fails tenant isolation must never serve.
 */
async function verifyReplicaReadiness(orm: AppMikroORM, registry: ReplicaPoolRegistry): Promise<void> {
  const driver = orm.driver
  if (!(driver instanceof ReplicaAwarePostgreSqlDriver)) return
  const replicas = driver.readReplicas()
  await Promise.all(replicas.map(async (replica, index) => {
    const reverify = async () => {
      await replica.recycle()
      const lifecycle = registry.entries[index]?.lifecycle
      if (!lifecycle) throw new Error('[internal] Read replica pool was not registered')
      await lifecycle.ready()
    }
    try {
      replica.getClient()
    } catch (error) {
      logger.warn('Read replica pool could not be created', { replica: replica.health.id, err: error })
    }
    const lifecycle = registry.entries[index]?.lifecycle
    if (!lifecycle) {
      replica.health.reportFailure('connection', new Error(`[internal] Read replica ${replica.health.id} did not open its pool`))
      replica.health.requireVerification(reverify)
      return
    }
    try {
      await lifecycle.ready()
    } catch (error) {
      if (classifyReplicaReadFailure(error) !== 'connection') throw error
      replica.health.reportFailure('connection', error)
      replica.health.requireVerification(reverify)
    }
  }))
}

function resolveRuntimeReadReplicas(purpose: OrmPurpose, poolMax: number): ReadReplicaConfig | null {
  if (purpose !== 'runtime') return null
  const config = resolveReadReplicaConfig(process.env, poolMax)
  if (!config) return null
  if (config.droppedPrimaryDuplicate) {
    logger.warn('Ignoring a read-replica URL that equals DATABASE_URL')
  }
  if (config.urls.length === 0 && [...config.moduleUrls.values()].every((urls) => urls.length === 0)) return null
  logger.info('Read replicas enabled', {
    replicas: config.urls.map(redactDatabaseUrl),
    moduleReplicas: Object.fromEntries([...config.moduleUrls].map(([module, urls]) => [module, urls.map(redactDatabaseUrl)])),
    sources: [...config.sources],
    poolMax: config.poolMax,
    maxLagMs: config.maxLagMs,
  })
  return config
}

export async function getOrm() {
  const purpose = currentDatabaseExecutionContext()?.kind === 'maintenance' ? 'maintenance' : 'runtime'
  const state = getOrmStates()[purpose]
  if (state.instance) return state.instance
  if (state.initialization) return state.initialization
  state.initialization = initializeOrm(purpose, state).finally(() => { state.initialization = undefined })
  return state.initialization
}

async function initializeOrm(purpose: OrmPurpose, state: OrmState): Promise<AppMikroORM> {
  let disposePoolInstrumentation: (() => void) | undefined
  let databasePoolLifecycle: DatabasePoolLifecycle | undefined
  const entities = getOrmEntities()
  const defaultClientUrl = process.env.DATABASE_URL
  if (!defaultClientUrl) {
    throw new Error('DATABASE_URL is not set')
  }
  const clientUrl = resolveDatabaseConnectionUrl(purpose, defaultClientUrl)
  const requiresRuntimeValidation = beginDatabaseInitialization()
  let createdPool: PrimaryPool | undefined
  let runtimeTables: readonly DatabaseTableMetadata[] | undefined

  // Parse connection pool settings from environment
  const poolConfig = resolvePoolConfig()
  const {
    poolMin,
    poolMax,
    poolIdleTimeout,
    poolAcquireTimeout,
    idleSessionTimeoutMs,
    idleInTransactionTimeoutMs,
    statementTimeoutMs,
    lockTimeoutMs,
  } = poolConfig

  const readReplicas = resolveRuntimeReadReplicas(purpose, poolMax)
  const replicaPlans = planReplicas(readReplicas)
  const replicaRegistry = createReplicaPoolRegistry(replicaPlans, () => runtimeTables)

  if (process.env.OM_DB_POOL_DEBUG === '1' || process.env.OM_INTEGRATION_TEST === 'true') {
    logger.info('Pool config', {
      poolMin,
      poolMax,
      poolIdleTimeout,
      poolAcquireTimeout,
      idleSessionTimeoutMs,
      idleInTransactionTimeoutMs,
      statementTimeoutMs,
      lockTimeoutMs,
      nodeEnv: process.env.NODE_ENV,
    })
  }

  const initialized = await MikroORM.init<PostgreSqlDriver, PostgreSqlEntityManager<PostgreSqlDriver>>({
    driver: readReplicas
      ? createReplicaAwareDriver({
          sources: readReplicas.sources,
          failureCooldownMs: readReplicas.failureCooldownMs,
          maxLagMs: readReplicas.maxLagMs,
          replicaModules: replicaPlans.map((plan) => plan.module),
          dedicatedModules: new Set(readReplicas.moduleUrls.keys()),
        })
      : PostgreSqlDriver,
    clientUrl,
    ...(readReplicas
      ? {
          // The replica-aware driver makes every routing decision; MikroORM only has to
          // ask for a `read` connection on plain reads.
          preferReadReplicas: true,
          // MikroORM replaces (never merges) a replica's driverOptions, so each replica
          // restates the complete set.
          replicas: replicaPlans.map((plan, index) => {
            const replicaUrl = resolveDatabaseConnectionUrl('runtime', plan.url)
            return {
              name: plan.poolId,
              clientUrl: replicaUrl,
              driverOptions: {
                ...buildDriverOptions('replica', poolConfig, replicaUrl),
                max: readReplicas.poolMax,
                min: readReplicas.poolMin,
                idleTimeoutMillis: poolIdleTimeout,
                onPoolCreated: (pool: PoolEventSource) => {
                  attachPoolErrorHandlers(pool)
                  replicaRegistry.register(index, pool)
                },
              },
            }
          }),
        }
      : {}),
    entities,
    subscribers: [transactionCommitSubscriber],
    debug: false,
    // v7 no longer defaults to ReflectMetadataProvider. Entities in this repo use
    // `@mikro-orm/decorators/legacy`, which relies on TypeScript `emitDecoratorMetadata`
    // + reflect-metadata for type inference (nullability, column types). Without this,
    // inferred types are silently wrong at runtime.
    metadataProvider: ReflectMetadataProvider,
    // MikroORM v7 pool shape (min/max/idleTimeoutMillis). Knex-era `acquireTimeoutMillis` /
    // `destroyTimeoutMillis` were removed; acquire wait maps to pg `connectionTimeoutMillis`
    // below under `driverOptions`. Mirror `connectionTimeoutMillis` here too — older Mikro
    // versions read it from `pool`; v7 reads from `driverOptions` but accepting both
    // costs nothing and protects us from upstream config-merge regressions.
    pool: {
      min: poolMin,
      max: poolMax,
      idleTimeoutMillis: poolIdleTimeout,
      acquireTimeoutMillis: poolAcquireTimeout,
    } as any,
    // Driver options are merged into pg.PoolConfig (ClientConfig + pg-pool).
    driverOptions: {
      ...buildDriverOptions('primary', poolConfig),
      onPoolCreated: (pool: PrimaryPool) => {
        createdPool = pool
        disposePoolInstrumentation?.()
        attachPoolErrorHandlers(pool)
        attachPrimaryPoolClientRecovery(pool)
        disposePoolInstrumentation = purpose === 'runtime' ? instrumentPrimaryPool(pool) : undefined
        if (purpose === 'runtime') countPoolStatementsPerRequest(pool)
        databasePoolLifecycle = configureDatabasePool(pool, {
          id: purpose === 'runtime' ? 'primary' : 'primary-maintenance', purpose, tables: 'primary',
          metadata: () => runtimeTables,
        })
        if (process.env.OM_DB_POOL_DEBUG === '1' || process.env.OM_INTEGRATION_TEST === 'true') {
          logger.info('pg pool created with options', {
            max: pool.options?.max,
            min: pool.options?.min,
            idleTimeoutMillis: pool.options?.idleTimeoutMillis,
            connectionTimeoutMillis: pool.options?.connectionTimeoutMillis,
          })
        }
      },
    },
  })

  try {
    if (requiresRuntimeValidation) {
      runtimeTables = Object.freeze([...initialized.getMetadata().getAll().values()].flatMap((metadata) => {
        if (!metadata.tableName || metadata.embeddable || metadata.abstract) return []
        const tenant = Object.values(metadata.properties).find((property) => property.fieldNames?.includes('tenant_id'))
        return [Object.freeze({
          schema: metadata.schema ?? initialized.config.get('schema') ?? 'public',
          table: metadata.tableName,
          tenantColumn: tenant ? 'tenant_id' : null,
          tenantType: tenant?.columnTypes?.[0] ?? null,
          tenantNullable: tenant ? Boolean(tenant.nullable) : null,
        })]
      }))
    }
    // MikroORM initializes the pool lazily. Materialize its client before the
    // readiness check and executor registration without checking out a connection.
    const executor = initialized.em.getConnection().getClient()
    if (requiresRuntimeValidation && !databasePoolLifecycle) {
      throw new Error('[internal] Database driver did not register its runtime pool')
    }
    await databasePoolLifecycle?.ready()
    if (createdPool && purpose === 'runtime') {
      registerDatabasePoolExecutor(createdPool, executor)
    }
    await verifyReplicaReadiness(initialized, replicaRegistry)
  } catch (error) {
    try {
      await initialized.close(true)
      if (createdPool && !createdPool.ended) await createdPool.end()
      replicaRegistry.dispose()
      databasePoolLifecycle?.dispose()
      databasePoolLifecycle = undefined
      disposePoolInstrumentation?.()
      disposePoolInstrumentation = undefined
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], '[internal] Database runtime initialization and cleanup failed')
    }
    throw error
  }
  state.instance = initialized
  state.lifecycle = databasePoolLifecycle
  state.disposeInstrumentation = disposePoolInstrumentation
  state.disposeReplicaPools = () => replicaRegistry.dispose()
  return initialized
}

// ormStates lives on globalThis so Next.js server chunks and dev HMR reloads
// reuse the existing ORM/pool instead of opening duplicate pools or closing a
// live shared pool on module re-evaluation.
