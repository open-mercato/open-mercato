import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { readV2Secret } from './collabSecret'

export type CollaborationEndpointOptions = {
  nodeEnv?: string
  allowLoopback?: boolean
}

type Environment = Record<string, string | undefined>

type CollaborationRuntime = {
  mode: 'off' | 'managed' | 'external' | 'invalid'
  endpoint: string | null
  port: number
  error: 'mode' | 'port' | 'origin' | 'endpoint' | 'secret' | null
  needsDevSecret: boolean
}

const DEFAULT_PORT = 4101

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '::1'
    || hostname === '::'
    || hostname === '0.0.0.0'
    || /^127(?:\.|$)/.test(hostname)
    || /^::ffff:7f[0-9a-f]{2}:/.test(hostname)
    || hostname === '::ffff:0:0'
}

function validatedUrl(raw: string, allowLoopback: boolean): URL | null {
  if (!/^(?:wss?|https?):\/\/[^/?#]+/i.test(raw) || /[\s\\#]/.test(raw) || !URL.canParse(raw)) return null
  const url = new URL(raw)
  if (url.port === '0' || url.username || url.password || /^[^:]+:\/\/[^/?]*@/.test(raw)) return null
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (!hostname || (!allowLoopback && isLoopbackHostname(hostname))) return null
  if (!url.hostname.startsWith('[') && hostname.split('.').some(
    (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
  )) return null
  return url
}

function validateEndpoint(target: string | undefined, allowLoopback: boolean): string | null {
  if (!target) return null
  const endpoint = validatedUrl(target, allowLoopback)
  if (!endpoint || (endpoint.protocol !== 'ws:' && endpoint.protocol !== 'wss:')) return null
  return target
}

function resolveMode(env: Environment, production: boolean, endpoint: string | undefined): CollaborationRuntime['mode'] {
  const mode = env.DOCUMENTS_COLLAB_MODE?.trim().toLowerCase()
  if (mode === 'off' || mode === 'managed' || mode === 'external') return mode
  if (mode) return 'invalid'
  if (endpoint) return 'external'
  return !production && parseBooleanWithDefault(env.DOCUMENTS_COLLAB_DEV_AUTO, false) ? 'managed' : 'off'
}

export function resolveDocumentsCollaborationRuntime(
  env: Environment,
  production: boolean,
  legacyBuildUrl?: string,
): CollaborationRuntime {
  const configured = env.DOCUMENTS_COLLAB_URL || env.NEXT_PUBLIC_DOCUMENTS_COLLAB_URL
  const mode = resolveMode(env, production, configured || legacyBuildUrl)
  let target = mode === 'external' ? configured || legacyBuildUrl : configured
  const config: CollaborationRuntime = { mode, port: DEFAULT_PORT, endpoint: null, error: null, needsDevSecret: false }
  if (mode === 'off') return config
  if (mode === 'invalid') return { ...config, error: 'mode' }

  const allowLoopback = !production || env.OM_DOCUMENTS_COLLAB_INTEGRATION === '1'
  if (mode === 'managed') {
    const port = env.DOCUMENTS_COLLAB_PORT?.trim()
    if (port) {
      if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return { ...config, error: 'port' }
      config.port = Number(port)
    }
    if (production) {
      const app = validatedUrl(env.APP_URL || env.NEXT_PUBLIC_APP_URL || '', allowLoopback)
      if (app?.protocol !== 'https:') return { ...config, error: 'origin' }
      target ||= `wss://${app.host}/documents-collab`
    } else {
      target ||= `ws://127.0.0.1:${config.port}`
      config.needsDevSecret = !env.DOCUMENTS_COLLAB_JWT_SECRET_V2
    }
  }

  config.endpoint = validateEndpoint(target, allowLoopback)
  if (!config.endpoint) return { ...config, error: 'endpoint' }
  if (!config.needsDevSecret && !readV2Secret(env)) config.error = 'secret'
  return config
}

export function resolveServerCollaborationRuntime(): CollaborationRuntime {
  return resolveDocumentsCollaborationRuntime(
    process.env,
    process.env.NODE_ENV === 'production',
    process.env.NEXT_PUBLIC_DOCUMENTS_COLLAB_URL,
  )
}

export function resolveDocumentsCollaborationEndpoint(
  raw?: string,
  options: CollaborationEndpointOptions = {},
): string | null {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV
  const allowLoopback = options.allowLoopback ?? (
    nodeEnv !== 'production' || process.env.OM_DOCUMENTS_COLLAB_INTEGRATION === '1'
  )
  if (raw !== undefined) return validateEndpoint(raw, allowLoopback)
  if (options.allowLoopback === undefined && options.nodeEnv === undefined) return resolveServerCollaborationRuntime().endpoint
  const env = {
    ...process.env,
    OM_DOCUMENTS_COLLAB_INTEGRATION: allowLoopback ? '1' : '0',
  }
  return resolveDocumentsCollaborationRuntime(env, nodeEnv === 'production', process.env.NEXT_PUBLIC_DOCUMENTS_COLLAB_URL).endpoint
}
