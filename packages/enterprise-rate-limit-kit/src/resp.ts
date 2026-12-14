import { Cluster, Redis, type ClusterOptions, type RedisOptions } from 'ioredis'
import {
  RateLimitProviderError,
  defineRateLimitProvider,
  scrubRateLimitSecrets,
  type RateLimitProviderDefinition,
  type RateLimitProviderEnv,
  type RateLimitProviderHostContext,
  type RateLimitProviderSettingsSchema,
  type RateLimitStore,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  MANAGED_REAUTH_FLOOR_MS,
  createCachedCredentialsProvider,
  type CachedCredentialsProvider,
  type ManagedAccessTokenSource,
  type ManagedRespCredentials,
} from './credentials'
import {
  gateEnterpriseRateLimitProvider,
  type OfficialEnterpriseRateLimitProviderId,
} from './enterprise'
import {
  createLuaRateLimitStore,
  isNoScriptError,
  type RateLimitLuaScript,
} from './lua'

export type ManagedRespClient = Redis | Cluster

export type ManagedRespEndpointSettings =
  | {
    mode: 'standalone'
    host: string
    port: number
    tls: { ca?: string; servername?: string; rejectUnauthorized: true }
    connectTimeoutMs: number
    commandTimeoutMs: number
  }
  | {
    mode: 'cluster'
    nodes: ReadonlyArray<{ host: string; port: number }>
    tls: { ca?: string; servername?: string; rejectUnauthorized: true }
    connectTimeoutMs: number
    commandTimeoutMs: number
    dnsLookup?: ClusterOptions['dnsLookup']
  }

export type ManagedCredentialPlan = {
  source: ManagedAccessTokenSource
  sourceLabel: string
  refreshSkewMs: number
  reauthIntervalMs: number
}

export type ManagedRespRateLimitClientFactory = (
  endpoint: ManagedRespEndpointSettings,
  redisOptions: RedisOptions,
  clusterOptions?: Omit<ClusterOptions, 'redisOptions'>,
) => ManagedRespClient

export type ManagedRespRateLimitProviderOptions<TConfig> = {
  id: OfficialEnterpriseRateLimitProviderId
  settings: RateLimitProviderSettingsSchema<TConfig>
  toRespEndpoint(config: TConfig): ManagedRespEndpointSettings
  resolveNamespace?(config: TConfig, context: RateLimitProviderHostContext): string
  credentials(config: TConfig, context: RateLimitProviderHostContext): ManagedCredentialPlan
  redact(config: TConfig): Record<string, unknown>
  env?: RateLimitProviderEnv
  /** Test seam: replaces real ioredis construction in unit/fault-injection tests. */
  clientFactory?: ManagedRespRateLimitClientFactory
}

const RECONNECT_BASE_DELAY_MS = 100
const RECONNECT_MAX_DELAY_MS = 2_000

function reconnectDelay(attempt: number): number {
  return Math.min(RECONNECT_BASE_DELAY_MS * Math.max(1, attempt), RECONNECT_MAX_DELAY_MS)
}

function isCluster(client: ManagedRespClient): client is Cluster {
  return typeof (client as Cluster).nodes === 'function'
}

function applyCredentials(target: { options: RedisOptions }, credentials: ManagedRespCredentials): void {
  target.options.username = credentials.username
  target.options.password = credentials.password
}

async function authenticateConnection(connection: Redis, credentials: ManagedRespCredentials): Promise<void> {
  if (credentials.username !== undefined) {
    await connection.auth(credentials.username, credentials.password)
  } else {
    await connection.auth(credentials.password)
  }
}

async function reauthenticateAll(
  client: ManagedRespClient,
  credentials: ManagedRespCredentials,
  onFailure?: (error: unknown) => void,
): Promise<void> {
  const connections: Redis[] = isCluster(client) ? client.nodes('all') : [client]
  const results = await Promise.allSettled(
    connections.map(async (conn) => {
      if (conn.status !== 'ready') return
      await authenticateConnection(conn, credentials)
    }),
  )
  for (const result of results) {
    if (result.status === 'rejected') {
      onFailure?.(result.reason)
    }
  }
}

/**
 * Build zero-resend `RedisOptions` enforced on every Enterprise managed RESP rate-limit client:
 * - `autoResendUnfulfilledCommands: false` — never re-send in-flight writes after socket drop
 * - `maxRetriesPerRequest: 0` — never automatically retry uncertain mutations
 * - `enableOfflineQueue: false` — never buffer commands while disconnected
 */
export function buildZeroResendRedisOptions(
  endpoint: ManagedRespEndpointSettings,
  credentials?: ManagedRespCredentials,
): RedisOptions {
  return {
    lazyConnect: true,
    connectTimeout: endpoint.connectTimeoutMs,
    commandTimeout: endpoint.commandTimeoutMs,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    enableReadyCheck: false,
    autoResubscribe: false,
    retryStrategy: reconnectDelay,
    tls: endpoint.tls,
    ...(credentials?.username !== undefined ? { username: credentials.username } : {}),
    ...(credentials?.password !== undefined ? { password: credentials.password } : {}),
  }
}

/**
 * Build zero-resend `ClusterOptions` enforced on every Enterprise managed RESP Cluster client:
 * - `enableOfflineQueue: false` on BOTH `ClusterOptions` and `redisOptions`
 * - `scaleReads: 'master'` (never read rate-limit state from replicas)
 */
export function buildZeroResendClusterOptions(
  endpoint: Extract<ManagedRespEndpointSettings, { mode: 'cluster' }>,
): Omit<ClusterOptions, 'redisOptions'> {
  return {
    lazyConnect: true,
    scaleReads: 'master',
    enableOfflineQueue: false,
    slotsRefreshTimeout: endpoint.connectTimeoutMs,
    clusterRetryStrategy: reconnectDelay,
    ...(endpoint.dnsLookup ? { dnsLookup: endpoint.dnsLookup } : {}),
  }
}

function defaultClientFactory(
  endpoint: ManagedRespEndpointSettings,
  redisOptions: RedisOptions,
  clusterOptions?: Omit<ClusterOptions, 'redisOptions'>,
): ManagedRespClient {
  if (endpoint.mode === 'cluster') {
    return new Cluster(
      endpoint.nodes.map((n) => ({ host: n.host, port: n.port })),
      {
        ...buildZeroResendClusterOptions(endpoint),
        ...(clusterOptions ?? {}),
        redisOptions,
      },
    )
  }
  return new Redis({
    ...redisOptions,
    host: endpoint.host,
    port: endpoint.port,
    db: 0,
  })
}

export type ManagedRespStoreOptions = {
  providerId: OfficialEnterpriseRateLimitProviderId
  namespace: string
  endpoint: ManagedRespEndpointSettings
  credentialsProvider: CachedCredentialsProvider
  reauthIntervalMs: number
  onError?: (error: Error) => void
  clientFactory?: ManagedRespRateLimitClientFactory
}

/**
 * Create a managed RESP `RateLimitStore` with proactive credential refresh,
 * per-shard re-AUTH, strict zero-resend mutation semantics, and `EVALSHA` -> one-shot `NOSCRIPT` -> `EVAL`.
 */
export async function createManagedRespRateLimitStore(options: ManagedRespStoreOptions): Promise<RateLimitStore> {
  const { providerId, namespace, endpoint, credentialsProvider, reauthIntervalMs, onError } = options
  const initialCredentials = await credentialsProvider()
  const redisOptions = buildZeroResendRedisOptions(endpoint, initialCredentials)
  const clusterOptions = endpoint.mode === 'cluster' ? buildZeroResendClusterOptions(endpoint) : undefined

  const factory = options.clientFactory ?? defaultClientFactory
  const client = factory(endpoint, redisOptions, clusterOptions)

  const reportError = (error: unknown) => {
    const sanitized = scrubRateLimitSecrets(error instanceof Error ? error.message : String(error))
    onError?.(new Error(sanitized))
  }

  client.on('error', (err: Error) => reportError(err))

  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const applyToAllTargets = (credentials: ManagedRespCredentials) => {
    if (isCluster(client)) {
      for (const node of client.nodes('all')) applyCredentials(node, credentials)
      if (client.options.redisOptions) applyCredentials({ options: client.options.redisOptions }, credentials)
    } else {
      applyCredentials(client, credentials)
    }
  }

  const watched = new WeakSet<Redis>()
  const watchConnection = (conn: Redis) => {
    if (watched.has(conn)) return
    watched.add(conn)
    conn.on('reconnecting', () => {
      credentialsProvider().then((creds) => applyCredentials(conn, creds), reportError)
    })
    conn.on('ready', () => {
      credentialsProvider()
        .then(async (creds) => {
          applyCredentials(conn, creds)
          if (conn.status === 'ready') {
            await authenticateConnection(conn, creds)
          }
        })
        .catch(reportError)
    })
  }

  if (isCluster(client)) {
    client.on('+node', (node: Redis) => {
      watchConnection(node)
      credentialsProvider().then((creds) => applyCredentials(node, creds), reportError)
    })
    for (const node of client.nodes('all')) watchConnection(node)
  } else {
    watchConnection(client)
  }

  const scheduleRefresh = () => {
    if (disposed) return
    const delay = Math.max(MANAGED_REAUTH_FLOOR_MS, credentialsProvider.nextRefreshDelayMs(reauthIntervalMs))
    refreshTimer = setTimeout(async () => {
      refreshTimer = null
      if (disposed) return
      try {
        const creds = await credentialsProvider()
        applyToAllTargets(creds)
        await reauthenticateAll(client, creds, reportError)
      } catch (err) {
        reportError(err)
      } finally {
        scheduleRefresh()
      }
    }, delay)
    if (typeof refreshTimer.unref === 'function') refreshTimer.unref()
  }
  scheduleRefresh()

  const ensureConnected = async () => {
    if (client.status === 'wait') {
      await client.connect()
    }
  }

  const evalScript = async (
    script: RateLimitLuaScript,
    key: string,
    args: ReadonlyArray<string | number>,
  ): Promise<unknown> => {
    try {
      await ensureConnected()
      return await client.evalsha(script.sha1, 1, key, ...args)
    } catch (error) {
      if (isNoScriptError(error)) {
        try {
          return await client.eval(script.source, 1, key, ...args)
        } catch (evalError) {
          throw new RateLimitProviderError(
            'unavailable',
            `Rate-limit provider "${providerId}" failed executing ${script.name} after NOSCRIPT reload`,
            { providerId, cause: evalError },
          )
        }
      }
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${providerId}" failed executing ${script.name}`,
        { providerId, cause: error },
      )
    }
  }

  const healthcheck = async () => {
    const startedAt = Date.now()
    try {
      await ensureConnected()
      const pong = await client.ping()
      return {
        ok: pong === 'PONG',
        latencyMs: Date.now() - startedAt,
      }
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        detail: scrubRateLimitSecrets(error instanceof Error ? error.message : 'PING failed'),
      }
    }
  }

  const close = async () => {
    disposed = true
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    try {
      await client.quit()
    } catch {
      client.disconnect()
    }
  }

  return createLuaRateLimitStore({
    providerId,
    namespace,
    evalScript,
    healthcheck,
    close,
  })
}

export function createManagedRespRateLimitProvider<TConfig>(
  options: ManagedRespRateLimitProviderOptions<TConfig>,
): RateLimitProviderDefinition<TConfig> {
  const definition = defineRateLimitProvider<TConfig>({
    id: options.id,
    settings: options.settings,
    capability: () => ({ placement: 'shared' }),
    async create(config: TConfig, context: RateLimitProviderHostContext): Promise<RateLimitStore> {
      const endpoint = options.toRespEndpoint(config)
      const plan = options.credentials(config, context)
      const credentialsProvider = createCachedCredentialsProvider(plan.source, {
        providerId: options.id,
        sourceLabel: plan.sourceLabel,
        refreshSkewMs: plan.refreshSkewMs,
      })
      const namespace = options.resolveNamespace ? options.resolveNamespace(config, context) : context.namespace
      return createManagedRespRateLimitStore({
        providerId: options.id,
        namespace,
        endpoint,
        credentialsProvider,
        reauthIntervalMs: plan.reauthIntervalMs,
        onError: (err) => context.logger.warn(`Managed RESP client warning for ${options.id}`, { detail: err.message }),
        clientFactory: options.clientFactory,
      })
    },
    redact: (config: TConfig) => options.redact(config),
  })

  return gateEnterpriseRateLimitProvider(options.id, definition, options.env)
}
