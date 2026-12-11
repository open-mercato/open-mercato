import type { Configuration, ConnectionType } from '@mikro-orm/core'
import { PostgreSqlConnection, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { CompiledQuery } from 'kysely'
import { createLogger } from '../logger'
import {
  getTelemetryRuntime,
  recordTelemetryMetric,
  registerTelemetryMetricCollector,
} from '../telemetry/runtime'
import { classifyReplicaReadFailure, readPgSqlState, type ReplicaReadFailure } from './pg-errors'
<<<<<<< HEAD
import { instrumentDatabasePool } from './pool-instrumentation'
=======
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))
import {
  markPrimarySticky,
  currentReadReplicaModule,
  noteRoutedRead,
  registerReadReplicaRouter,
  replicaFallbackReason,
  unregisterReadReplicaRouter,
  resolveReadRoute,
  runOnPrimary,
  runOutsideReadRouting,
  tagReplicaFailure,
  type ReadReplicaRouter,
  type ReadRouteReason,
} from './read-routing'
import { runDetachedFromDatabaseExecutionContext, type DatabaseExecutionSource } from './runtime'

const logger = createLogger('shared').child({ component: 'orm-read-replicas' })

export const REPLICA_LAG_PROBE_INTERVAL_MS = 5_000

/**
 * Probes and timers may be started from inside a request; they must not keep
 * that request's tenant scope or replica-routing frame after it completes.
 */
function detached<T>(callback: () => T): T {
  return runOutsideReadRouting(() => runDetachedFromDatabaseExecutionContext(callback))
}

// undefined_function, feature_not_supported, insufficient_privilege: the lag functions are unusable here (e.g. Aurora).
const LAG_UNSUPPORTED_SQLSTATES = new Set(['42883', '0A000', '42501'])

const LAG_QUERY = 'select case when pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() then 0 '
  + 'else extract(epoch from now() - pg_last_xact_replay_timestamp()) * 1000 end as lag_ms'

export type ReplicaAwareDriverSettings = Readonly<{
  sources: ReadonlySet<DatabaseExecutionSource>
  failureCooldownMs: number
  maxLagMs?: number
  now?: () => number
  lagProbeIntervalMs?: number
  /**
   * Owning module of each configured replica, in `replicas` order. `undefined`
   * marks a shared (`DATABASE_READ_URL`) replica. Omitted: every replica is shared.
   */
  replicaModules?: readonly (string | undefined)[]
  /** Modules with their own replica list, even if it ended up empty; they never use the shared replicas. */
  dedicatedModules?: ReadonlySet<string>
}>

const SHARED_GROUP = ''

/** Pool id of a replica: `replica:<i>` for shared replicas, `replica:<module>:<i>` for a module's own. */
export function replicaPoolId(module: string | undefined, index: number): string {
  return module ? `replica:${module}:${index}` : `replica:${index}`
}

type HealthState = 'healthy' | 'cooling' | 'probing' | 'disabled'

type Verifier = () => Promise<void>

/**
 * Circuit breaker for one replica. A connection-class failure takes the replica
 * out of rotation for the cooldown; afterwards one probe (readiness re-check when
 * required, then `select 1`) must succeed before it serves again. A failed probe
 * restarts the cooldown. A replica can also be taken out while it lags.
 */
export class ReplicaHealth {
  readonly id: string
  private state: HealthState = 'healthy'
  private coolingUntil = 0
  private lastRecoveryConflictAt: number | undefined
  private verifier: Verifier | undefined
  private lagging = false
  private lagMs: number | undefined
  private probeInFlight: Promise<void> | undefined

  constructor(
    id: string,
    private readonly cooldownMs: number,
    private readonly now: () => number,
    private readonly ping: () => Promise<void>,
  ) {
    this.id = id
  }

  get status(): HealthState {
    return this.state
  }

  get currentLagMs(): number | undefined {
    return this.lagMs
  }

  /** True when the replica may serve a read now. May start a background recovery probe. */
  isAvailable(): boolean {
    if (this.state === 'healthy') return !this.lagging
    if (this.state === 'cooling' && this.now() >= this.coolingUntil) detached(() => { void this.probe() })
    return false
  }

  /** Requires `verify` to pass (e.g. runtime-adapter readiness) before the replica serves again. */
  requireVerification(verify: Verifier): void {
    this.verifier = verify
  }

  /** Permanently removes the replica from rotation (e.g. it failed a tenant-isolation check). */
  disable(error: unknown): void {
    if (this.state === 'disabled') return
    this.state = 'disabled'
    logger.error('Read replica disabled', { replica: this.id, err: error })
    reportReplicaError(error)
  }

  reportFailure(kind: ReplicaReadFailure, error: unknown): void {
    if (kind === 'read-only') return
    if (kind === 'recovery-conflict') {
      const at = this.now()
      const repeated = this.lastRecoveryConflictAt !== undefined && at - this.lastRecoveryConflictAt < this.cooldownMs
      this.lastRecoveryConflictAt = at
      if (!repeated) return
    }
    this.open(error)
  }

  setLag(lagMs: number | undefined, maxLagMs: number): void {
    this.lagMs = lagMs
    const lagging = lagMs !== undefined && lagMs > maxLagMs
    if (lagging === this.lagging) return
    this.lagging = lagging
    if (lagging) logger.warn('Read replica lag above limit; out of rotation', { replica: this.id, lagMs, maxLagMs })
    else logger.info('Read replica lag back under limit', { replica: this.id, lagMs, maxLagMs })
  }

  private restartCooldown(): void {
    this.state = 'cooling'
    this.coolingUntil = this.now() + this.cooldownMs
  }

  private open(error: unknown): void {
    if (this.state === 'disabled') return
    const wasServing = this.state === 'healthy'
    this.state = 'cooling'
    this.coolingUntil = this.now() + this.cooldownMs
    if (!wasServing) return
    logger.warn('Read replica unavailable; reads fall back to the primary', {
      replica: this.id,
      cooldownMs: this.cooldownMs,
      err: error,
    })
    reportReplicaError(error)
  }

  probe(): Promise<void> {
    if (this.probeInFlight) return this.probeInFlight
    if (this.state !== 'cooling') return Promise.resolve()
    this.state = 'probing'
    this.probeInFlight = (async () => {
      try {
        if (this.verifier) {
          try {
            await this.verifier()
          } catch (error) {
            if (this.state !== 'probing') return
            if (classifyReplicaReadFailure(error) === 'connection') this.restartCooldown()
            else this.disable(error)
            return
          }
          this.verifier = undefined
        }
        await this.ping()
        if (this.state !== 'probing') return
        this.state = 'healthy'
        logger.info('Read replica back in rotation', { replica: this.id })
      } catch {
        if (this.state === 'probing') this.restartCooldown()
      } finally {
        this.probeInFlight = undefined
      }
    })()
    return this.probeInFlight
  }
}

function reportReplicaError(error: unknown): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'shared', code: 'db.replica.unavailable' })
  } catch {}
}

type QueryCallback = (...args: unknown[]) => void

type ReplicaPoolClient = {
  query: (...args: unknown[]) => unknown
  on(event: 'error', listener: (err: unknown) => void): unknown
}

type ReplicaPool = {
  connect: (...args: unknown[]) => unknown
  on(event: 'connect', listener: (client: ReplicaPoolClient) => void): unknown
  totalCount?: number
  idleCount?: number
  waitingCount?: number
<<<<<<< HEAD
  options?: { max?: unknown }
  ended?: boolean
=======
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))
}

function isThenable(value: unknown): value is Promise<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === 'function'
}

/**
 * Observes every statement and acquire on a replica pool, so ORM and Kysely
 * traffic alike feed the replica's health and carry a tag that lets callers
 * retry on the primary.
 */
export function instrumentReplicaPool(pool: ReplicaPool, health: ReplicaHealth): void {
  const observe = (error: unknown) => {
    tagReplicaFailure(error, health.id)
    const kind = classifyReplicaReadFailure(error)
    if (kind) health.reportFailure(kind, error)
  }
  const wrap = (original: (...args: unknown[]) => unknown) => function (this: unknown, ...args: unknown[]): unknown {
    const last = args[args.length - 1]
    if (typeof last === 'function') {
      const callback = last as QueryCallback
      args[args.length - 1] = (error: unknown, ...rest: unknown[]) => {
        if (error) observe(error)
        callback(error, ...rest)
      }
      return original.apply(this, args)
    }
    let result: unknown
    try {
      result = original.apply(this, args)
    } catch (error) {
      observe(error)
      throw error
    }
    if (!isThenable(result)) return result
    return result.then(undefined, (error: unknown) => {
      observe(error)
      throw error
    })
  }
  pool.connect = wrap(pool.connect)
  pool.on('connect', (client) => {
    client.query = wrap(client.query)
  })
}

type ConnectionExecuteArgs = Parameters<PostgreSqlConnection['execute']>
type ConnectionExecuteResult = Awaited<ReturnType<PostgreSqlConnection['execute']>>

type PoolConfig = Parameters<PostgreSqlConnection['createKyselyDialect']>[0]

type DialectOverrides = PoolConfig & { onPoolCreated?: (pool: ReplicaPool) => unknown }

/**
 * A read-replica connection. A statement it fails for a replica reason
 * (connection, recovery conflict, read-only rejection) is re-run once on the
 * primary; statements are only routed here outside transactions.
 */
export class ReplicaPostgreSqlConnection extends PostgreSqlConnection {
  health!: ReplicaHealth
  primary!: PostgreSqlConnection
  module: string | undefined
  pool: ReplicaPool | undefined
<<<<<<< HEAD
  private disposePoolInstrumentation: (() => void) | undefined
=======
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))

  override createKyselyDialect(overrides: PoolConfig) {
    const { onPoolCreated, ...rest } = (overrides ?? {}) as DialectOverrides
    return super.createKyselyDialect({
      ...rest,
      onPoolCreated: (pool: ReplicaPool) => {
        this.pool = pool
<<<<<<< HEAD
        this.disposePoolInstrumentation?.()
        instrumentReplicaPool(pool, this.health)
        const disposeInstrumentation = instrumentDatabasePool(pool, this.health.id)
        this.disposePoolInstrumentation = disposeInstrumentation
        try {
          return onPoolCreated?.(pool)
        } catch (error) {
          disposeInstrumentation()
          if (this.disposePoolInstrumentation === disposeInstrumentation) {
            this.disposePoolInstrumentation = undefined
          }
          throw error
        }
=======
        instrumentReplicaPool(pool, this.health)
        return onPoolCreated?.(pool)
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))
      },
    } as PoolConfig)
  }

<<<<<<< HEAD
  override async close(force?: boolean): Promise<void> {
    try {
      await super.close(force)
    } finally {
      this.disposePoolInstrumentation?.()
      this.disposePoolInstrumentation = undefined
    }
  }

=======
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))
  override async execute<T extends ConnectionExecuteResult = ConnectionExecuteResult>(
    query: ConnectionExecuteArgs[0],
    params?: ConnectionExecuteArgs[1],
    method?: ConnectionExecuteArgs[2],
    ctx?: ConnectionExecuteArgs[3],
    loggerContext?: ConnectionExecuteArgs[4],
  ): Promise<T> {
    try {
      return await super.execute<T>(query, params, method, ctx, loggerContext)
    } catch (error) {
      if (ctx) throw error
      const reason = replicaFallbackReason(error)
      if (!reason) throw error
      if (reason === 'read-only') markPrimarySticky()
      recordDecision('primary', 'unhealthy')
      return runOnPrimary(() => this.primary.execute<T>(query, params, method, ctx, loggerContext))
    }
  }

  /**
   * Replaces the replica's pool with a fresh one, so a runtime adapter whose
   * readiness check failed (and is memoized per pool) verifies it again.
   */
  async recycle(): Promise<void> {
    const options = { ...this.options }
<<<<<<< HEAD
    await this.close(true)
=======
    await super.close(true)
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))
    Object.assign(this.options, options)
    await this.connect()
  }

  async ping(): Promise<void> {
    await this.ensureConnection()
    await this.getClient().executeQuery(CompiledQuery.raw('select 1'))
  }

  async readLagMs(): Promise<number | undefined> {
    await this.ensureConnection()
    const result = await this.getClient().executeQuery<{ lag_ms: string | number | null }>(CompiledQuery.raw(LAG_QUERY))
    const raw = result.rows[0]?.lag_ms
    if (raw === null || raw === undefined) return 0
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? Math.max(0, parsed) : undefined
  }
}

function recordDecision(target: 'primary' | 'replica', reason: ReadRouteReason): void {
  recordTelemetryMetric({
    kind: 'counter',
    name: 'om.db.read_routing.decisions',
    value: 1,
    labels: { target, reason },
  })
}

function recordReplicaPoolState(connection: ReplicaPostgreSqlConnection): void {
  const healthy = connection.health.status === 'healthy'
  recordTelemetryMetric({
    kind: 'gauge',
    name: 'om.db.replica.healthy',
    value: healthy ? 1 : 0,
    labels: { pool: connection.health.id },
  })
  const lagMs = connection.health.currentLagMs
  if (lagMs !== undefined) {
    recordTelemetryMetric({
      kind: 'gauge',
      name: 'om.db.replica.lag_ms',
      value: lagMs,
      labels: { pool: connection.health.id },
      unit: 'ms',
    })
  }
<<<<<<< HEAD
=======
  const pool = connection.pool
  if (!pool) return
  const idle = Math.max(0, pool.idleCount ?? 0)
  recordTelemetryMetric({
    kind: 'gauge',
    name: 'om.db.pool.connections',
    value: idle,
    labels: { pool: connection.health.id, state: 'idle' },
    unit: '{connection}',
  })
  recordTelemetryMetric({
    kind: 'gauge',
    name: 'om.db.pool.connections',
    value: Math.max(0, (pool.totalCount ?? 0) - idle),
    labels: { pool: connection.health.id, state: 'used' },
    unit: '{connection}',
  })
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))
}

export type ReplicaAwareDriverClass = new (config: Configuration) => ReplicaAwarePostgreSqlDriver

/**
 * PostgreSQL driver that serves eligible reads from read replicas. It is
 * registered with `preferReadReplicas: true` so MikroORM asks for a `read`
 * connection on plain reads; this driver then decides. Without an eligible
 * `withReadReplica` scope the answer is always the primary.
 */
export class ReplicaAwarePostgreSqlDriver extends PostgreSqlDriver {
  protected readonly replicaSettings: ReplicaAwareDriverSettings
  private readonly groups = new Map<string, ReplicaPostgreSqlConnection[]>()
  private readonly cursors = new Map<string, number>()
  private lagTimer: ReturnType<typeof setInterval> | undefined
  private lagProbeDisabled = false
  private disposeCollector: (() => void) | undefined
  private readonly router: ReadReplicaRouter

  constructor(config: Configuration, settings: ReplicaAwareDriverSettings) {
    super(config)
    this.replicaSettings = settings
    const now = settings.now ?? (() => Date.now())
    const replicas = this.createReplicas((options) => {
      const connection = new ReplicaPostgreSqlConnection(this.config, options, 'read')
      connection.primary = this.connection
      return connection
    }) as ReplicaPostgreSqlConnection[]
    replicas.forEach((replica, index) => {
      const module = settings.replicaModules?.[index]
      const group = module ?? SHARED_GROUP
      const members = this.groups.get(group) ?? []
      replica.module = module
      replica.health = new ReplicaHealth(replicaPoolId(module, members.length), settings.failureCooldownMs, now, () => replica.ping())
      members.push(replica)
      this.groups.set(group, members)
    })
    this.replicas.splice(0, this.replicas.length, ...replicas)
    this.router = Object.freeze({
      allowsSource: (source: DatabaseExecutionSource) => this.replicaSettings.sources.has(source),
      replicaAvailability: (module: string | undefined) => {
        const group = this.groupFor(module)
        if (group.length === 0) return 'none' as const
        return group.some((replica) => replica.health.isAvailable()) ? 'available' as const : 'unavailable' as const
      },
    })
    // MikroORM v7 opens connections lazily: `MikroORM.init` never calls `connect()`,
    // so routing must be live as soon as the driver exists.
    this.activate()
  }

  private activate(): void {
    registerReadReplicaRouter(this.router)
    this.startCollectors()
  }

  /** Every replica connection, in configuration order (shared first, then per module). */
  readReplicas(): ReplicaPostgreSqlConnection[] {
    return this.replicas as unknown as ReplicaPostgreSqlConnection[]
  }

  override async connect(options?: { skipOnConnect?: boolean }): Promise<PostgreSqlConnection> {
    await this.connection.connect(options)
    const results = await Promise.allSettled(this.readReplicas().map((replica) => replica.connect()))
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') return
      const replica = this.readReplicas()[index]
      replica.health.reportFailure('connection', result.reason)
    })
    this.activate()
    return this.connection
  }

  override async close(force?: boolean): Promise<void> {
    unregisterReadReplicaRouter(this.router)
    if (this.lagTimer) clearInterval(this.lagTimer)
    this.lagTimer = undefined
    this.disposeCollector?.()
    this.disposeCollector = undefined
    await super.close(force)
  }

  override getConnection(type: ConnectionType = 'write'): PostgreSqlConnection {
    if (type === 'write') {
      markPrimarySticky()
      return this.connection
    }
    const decision = resolveReadRoute()
    if (decision.target === 'primary') {
      recordDecision('primary', decision.reason)
      return this.connection
    }
    const replica = this.pickReplica(currentReadReplicaModule())
    if (!replica) {
      recordDecision('primary', 'unhealthy')
      return this.connection
    }
    noteRoutedRead()
    recordDecision('replica', 'routed')
    return replica
  }

  override async execute<T extends Awaited<ReturnType<PostgreSqlDriver['execute']>>>(
    ...args: Parameters<PostgreSqlDriver['execute']>
  ): Promise<T> {
    markPrimarySticky()
    return super.execute<T>(...args)
  }

  /**
   * The replicas a module reads from: its own when `DATABASE_READ_URL__<MODULE_ID>`
   * is set, otherwise the shared ones. A module with its own replicas never falls
   * back to the shared ones; when its replicas are out, it reads from the primary.
   */
  private groupKeyFor(module: string | undefined): string {
    if (!module) return SHARED_GROUP
    return this.groups.has(module) || this.replicaSettings.dedicatedModules?.has(module) ? module : SHARED_GROUP
  }

  private groupFor(module: string | undefined): ReplicaPostgreSqlConnection[] {
    return this.groups.get(this.groupKeyFor(module)) ?? []
  }

  private pickReplica(module: string | undefined): ReplicaPostgreSqlConnection | undefined {
    const groupKey = this.groupKeyFor(module)
    const replicas = this.groupFor(module)
    if (replicas.length === 0) return undefined
    if (replicas.length === 1) return replicas[0].health.isAvailable() ? replicas[0] : undefined
    const cursor = this.cursors.get(groupKey) ?? 0
    for (let offset = 0; offset < replicas.length; offset += 1) {
      const index = (cursor + offset) % replicas.length
      if (!replicas[index].health.isAvailable()) continue
      this.cursors.set(groupKey, (index + 1) % replicas.length)
      return replicas[index]
    }
    return undefined
  }

  private startCollectors(): void {
    this.disposeCollector?.()
    this.disposeCollector = registerTelemetryMetricCollector(() => {
      for (const replica of this.readReplicas()) recordReplicaPoolState(replica)
    })
    const maxLagMs = this.replicaSettings.maxLagMs
    if (maxLagMs === undefined || this.lagTimer || this.lagProbeDisabled) return
    const interval = this.replicaSettings.lagProbeIntervalMs ?? REPLICA_LAG_PROBE_INTERVAL_MS
    this.lagTimer = setInterval(() => { detached(() => { void this.probeLag(maxLagMs) }) }, interval)
    this.lagTimer.unref?.()
  }

  /** Runs one lag probe on every replica in rotation. Exposed for tests. */
  async probeLag(maxLagMs: number): Promise<void> {
    if (this.lagProbeDisabled) return
    await Promise.all(this.readReplicas().map(async (replica) => {
      if (replica.health.status !== 'healthy') return
      try {
        replica.health.setLag(await replica.readLagMs(), maxLagMs)
      } catch (error) {
        const sqlState = readPgSqlState(error)
        if (sqlState && LAG_UNSUPPORTED_SQLSTATES.has(sqlState)) this.disableLagProbe(error)
      }
    }))
  }

  private disableLagProbe(error: unknown): void {
    if (this.lagProbeDisabled) return
    this.lagProbeDisabled = true
    if (this.lagTimer) clearInterval(this.lagTimer)
    this.lagTimer = undefined
    for (const replica of this.readReplicas()) replica.health.setLag(undefined, Number.POSITIVE_INFINITY)
    logger.warn('Replica lag probe unavailable on this database (e.g. Aurora); lag gate disabled', { err: error })
  }
}

/**
 * MikroORM instantiates the driver class itself (`new driver(config)`), so the
 * replica settings are bound into a subclass per ORM initialization.
 */
export function createReplicaAwareDriver(settings: ReplicaAwareDriverSettings): ReplicaAwareDriverClass {
  return class BoundReplicaAwarePostgreSqlDriver extends ReplicaAwarePostgreSqlDriver {
    constructor(config: Configuration) {
      super(config, settings)
    }
  }
}
