import { z } from 'zod'
import { EventTransportError } from '@open-mercato/events/transport'

export const NATS_EVENT_TRANSPORT_ID = 'open-mercato/nats' as const
export const NATS_EVENT_TRANSPORT_PACKAGE_NAME = '@open-mercato/event-transport-provider-nats' as const
export const DEFAULT_NATS_SUBJECT_PREFIX = 'om.events.browser' as const
export const DEFAULT_NATS_CONNECT_TIMEOUT_MS = 5_000
export const DEFAULT_NATS_PUBLISH_TIMEOUT_MS = 3_000
export const DEFAULT_NATS_RECONNECT_TIME_WAIT_MS = 1_000
export const DEFAULT_NATS_MAX_RECONNECT_ATTEMPTS = -1
export const DEFAULT_NATS_MAX_PENDING_BYTES = 131_072
export const DEFAULT_NATS_PING_INTERVAL_MS = 15_000
export const DEFAULT_NATS_MAX_PING_OUT = 2

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export const natsEventTransportNamespaceSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)

export const natsEventTransportSubjectPrefixSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/)

const natsTlsSettingsSchema = z.strictObject({
  enabled: z.boolean().optional(),
  caFile: z.string().trim().min(1).optional(),
  certFile: z.string().trim().min(1).optional(),
  keyFile: z.string().trim().min(1).optional(),
  rejectUnauthorized: z.boolean().optional(),
})

export const natsEventTransportSettingsSchema = z.strictObject({
  servers: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(16)]),
  namespace: natsEventTransportNamespaceSchema,
  subjectPrefix: natsEventTransportSubjectPrefixSchema.optional(),
  tls: natsTlsSettingsSchema.optional(),
  token: z.string().min(1).optional(),
  user: z.string().min(1).optional(),
  pass: z.string().min(1).optional(),
  nkeySeed: z.string().min(1).optional(),
  credsFile: z.string().trim().min(1).optional(),
  connectTimeoutMs: z.number().int().min(250).max(30_000).optional(),
  publishTimeoutMs: z.number().int().min(250).max(15_000).optional(),
  reconnectTimeWaitMs: z.number().int().min(100).max(30_000).optional(),
  maxReconnectAttempts: z.number().int().min(-1).max(10_000).optional(),
  maxPendingBytes: z.number().int().min(4_096).max(4_194_304).optional(),
  pingIntervalMs: z.number().int().min(500).max(120_000).optional(),
  maxPingOut: z.number().int().min(1).max(10).optional(),
})

export type NatsEventTransportRawSettings = z.input<typeof natsEventTransportSettingsSchema>

export interface ResolvedNatsTlsSettings {
  enabled: boolean
  caFile?: string
  certFile?: string
  keyFile?: string
  rejectUnauthorized: boolean
}

export interface ResolvedNatsEventTransportSettings {
  servers: string[]
  namespace: string
  subjectPrefix: string
  subject: string
  tls: ResolvedNatsTlsSettings
  token?: string
  user?: string
  pass?: string
  nkeySeed?: string
  credsFile?: string
  connectTimeoutMs: number
  publishTimeoutMs: number
  reconnectTimeWaitMs: number
  maxReconnectAttempts: number
  maxPendingBytes: number
  pingIntervalMs: number
  maxPingOut: number
}

function invalidConfig(message: string): never {
  throw new EventTransportError('invalid_configuration', message, {
    providerId: NATS_EVENT_TRANSPORT_ID,
    packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
  })
}

function parseAndValidateServerUrl(rawServer: string): { normalized: string; protocol: 'nats:' | 'tls:'; loopback: boolean } {
  let parsed: URL
  try {
    parsed = new URL(rawServer)
  } catch {
    invalidConfig('[internal] Core NATS server endpoint must be a valid nats:// or tls:// URL.')
  }
  if (parsed.protocol !== 'nats:' && parsed.protocol !== 'tls:') {
    invalidConfig('[internal] Core NATS server endpoint must use nats:// or tls:// protocol.')
  }
  if (!parsed.hostname) {
    invalidConfig('[internal] Core NATS server endpoint must include a host.')
  }
  if (parsed.username || parsed.password) {
    invalidConfig('[internal] Core NATS server URLs must not embed inline credentials; pass auth via settings.')
  }
  if (parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
    invalidConfig('[internal] Core NATS server URLs must not include paths, query strings, or fragments.')
  }
  if (parsed.port) {
    const port = Number(parsed.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      invalidConfig('[internal] Core NATS server port is invalid.')
    }
  }
  const hostLower = parsed.hostname.toLowerCase()
  const loopback = LOOPBACK_HOSTS.has(hostLower)
  const normalized = `${parsed.protocol}//${parsed.host}`
  return { normalized, protocol: parsed.protocol, loopback }
}

export function resolveNatsEventTransportSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): NatsEventTransportRawSettings {
  const servers = (env.OM_NATS_SERVERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  const namespace = env.OM_EVENT_TRANSPORT_NAMESPACE?.trim() ?? ''
  const tlsEnabled = env.OM_NATS_TLS_CA_FILE || env.OM_NATS_TLS_CERT_FILE || env.OM_NATS_TLS_KEY_FILE
    ? {
        enabled: true,
        ...(env.OM_NATS_TLS_CA_FILE?.trim() ? { caFile: env.OM_NATS_TLS_CA_FILE.trim() } : {}),
        ...(env.OM_NATS_TLS_CERT_FILE?.trim() ? { certFile: env.OM_NATS_TLS_CERT_FILE.trim() } : {}),
        ...(env.OM_NATS_TLS_KEY_FILE?.trim() ? { keyFile: env.OM_NATS_TLS_KEY_FILE.trim() } : {}),
      }
    : undefined

  return {
    servers,
    namespace,
    ...(env.OM_NATS_SUBJECT_PREFIX?.trim() ? { subjectPrefix: env.OM_NATS_SUBJECT_PREFIX.trim() } : {}),
    ...(tlsEnabled ? { tls: tlsEnabled } : {}),
    ...(env.OM_NATS_TOKEN ? { token: env.OM_NATS_TOKEN } : {}),
    ...(env.OM_NATS_USER ? { user: env.OM_NATS_USER } : {}),
    ...(env.OM_NATS_PASS ? { pass: env.OM_NATS_PASS } : {}),
    ...(env.OM_NATS_NKEY_SEED ? { nkeySeed: env.OM_NATS_NKEY_SEED } : {}),
    ...(env.OM_NATS_CREDS_FILE?.trim() ? { credsFile: env.OM_NATS_CREDS_FILE.trim() } : {}),
  }
}

export function parseNatsEventTransportSettings(
  rawSettings: unknown,
  env: Record<string, string | undefined> = process.env,
): ResolvedNatsEventTransportSettings {
  if (rawSettings !== undefined && (typeof rawSettings !== 'object' || rawSettings === null || Array.isArray(rawSettings))) {
    invalidConfig('[internal] Core NATS event transport settings must be an object.')
  }

  const candidate = rawSettings === undefined
    ? resolveNatsEventTransportSettingsFromEnv(env)
    : rawSettings

  const parsed = natsEventTransportSettingsSchema.safeParse(candidate)
  if (!parsed.success) {
    invalidConfig('[internal] Invalid Core NATS event transport settings; verify servers and deployment namespace.')
  }

  const data = parsed.data
  const rawServerList = Array.isArray(data.servers) ? data.servers : [data.servers]
  const validatedServers = rawServerList.map(parseAndValidateServerUrl)

  const allLoopback = validatedServers.every((entry) => entry.loopback)
  const anyTlsScheme = validatedServers.some((entry) => entry.protocol === 'tls:')
  const hasCert = Boolean(data.tls?.certFile)
  const hasKey = Boolean(data.tls?.keyFile)
  if (hasCert !== hasKey) {
    invalidConfig('[internal] Core NATS TLS certFile and keyFile must be configured together.')
  }

  const tlsRequested = data.tls?.enabled ?? (anyTlsScheme || !allLoopback)
  if (!allLoopback && !tlsRequested) {
    invalidConfig('[internal] Core NATS TLS is required for non-loopback broker endpoints.')
  }
  if (!allLoopback && data.tls?.rejectUnauthorized === false) {
    invalidConfig('[internal] Core NATS TLS certificate verification cannot be disabled for non-loopback endpoints.')
  }
  if (!tlsRequested && (data.tls?.caFile || hasCert || hasKey)) {
    invalidConfig('[internal] Core NATS TLS certificate files require TLS to be enabled.')
  }

  const hasUser = Boolean(data.user)
  const hasPass = Boolean(data.pass)
  if (hasUser !== hasPass) {
    invalidConfig('[internal] Core NATS user and pass must be configured together.')
  }

  const authModes = [
    Boolean(data.token),
    hasUser && hasPass,
    Boolean(data.nkeySeed),
    Boolean(data.credsFile),
  ].filter(Boolean).length
  if (authModes > 1) {
    invalidConfig('[internal] Configure at most one Core NATS authentication mechanism.')
  }

  const subjectPrefix = data.subjectPrefix ?? DEFAULT_NATS_SUBJECT_PREFIX
  const subject = `${subjectPrefix}.${data.namespace}`

  return {
    servers: validatedServers.map((entry) => entry.normalized),
    namespace: data.namespace,
    subjectPrefix,
    subject,
    tls: {
      enabled: tlsRequested,
      ...(data.tls?.caFile ? { caFile: data.tls.caFile } : {}),
      ...(data.tls?.certFile ? { certFile: data.tls.certFile } : {}),
      ...(data.tls?.keyFile ? { keyFile: data.tls.keyFile } : {}),
      rejectUnauthorized: data.tls?.rejectUnauthorized ?? true,
    },
    ...(data.token ? { token: data.token } : {}),
    ...(data.user ? { user: data.user } : {}),
    ...(data.pass ? { pass: data.pass } : {}),
    ...(data.nkeySeed ? { nkeySeed: data.nkeySeed } : {}),
    ...(data.credsFile ? { credsFile: data.credsFile } : {}),
    connectTimeoutMs: data.connectTimeoutMs ?? DEFAULT_NATS_CONNECT_TIMEOUT_MS,
    publishTimeoutMs: data.publishTimeoutMs ?? DEFAULT_NATS_PUBLISH_TIMEOUT_MS,
    reconnectTimeWaitMs: data.reconnectTimeWaitMs ?? DEFAULT_NATS_RECONNECT_TIME_WAIT_MS,
    maxReconnectAttempts: data.maxReconnectAttempts ?? DEFAULT_NATS_MAX_RECONNECT_ATTEMPTS,
    maxPendingBytes: data.maxPendingBytes ?? DEFAULT_NATS_MAX_PENDING_BYTES,
    pingIntervalMs: data.pingIntervalMs ?? DEFAULT_NATS_PING_INTERVAL_MS,
    maxPingOut: data.maxPingOut ?? DEFAULT_NATS_MAX_PING_OUT,
  }
}
