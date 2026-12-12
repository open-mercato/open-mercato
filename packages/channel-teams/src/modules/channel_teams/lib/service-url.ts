import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('channel_teams')

export const SERVICE_URL_HOSTS_ENV = 'OM_CHANNEL_TEAMS_SERVICE_URL_HOSTS'

/**
 * Bot Connector hosts of the commercial cloud (plan §9). A host is allowed when it equals an entry
 * or is a subdomain of it. Do not widen to `trafficmanager.net`: anyone can register a profile there.
 */
export const DEFAULT_SERVICE_URL_HOSTS: readonly string[] = ['smba.trafficmanager.net', 'botframework.com']

const MAX_SERVICE_URL_LENGTH = 2048
const HOST_ENTRY_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/

function readExtraHosts(): string[] {
  const raw = process.env[SERVICE_URL_HOSTS_ENV]
  if (!raw) return []
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/^\*?\./, ''))
    .filter((entry) => {
      if (!entry) return false
      if (HOST_ENTRY_PATTERN.test(entry)) return true
      logger.warn('Ignoring invalid Teams service URL host entry', { env: SERVICE_URL_HOSTS_ENV, entry })
      return false
    })
}

export function getAllowedServiceUrlHosts(): string[] {
  return [...DEFAULT_SERVICE_URL_HOSTS, ...readExtraHosts()]
}

export function isAllowedServiceUrlHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return getAllowedServiceUrlHosts().some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}

/**
 * Validates an inbound `serviceUrl` and returns its canonical form (`https://host/path`, no trailing
 * slash), or `null` when it must not be stored or called. Run it before storing a conversation
 * reference AND before every outbound call (SSRF guard).
 */
export function normalizeServiceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_SERVICE_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.port) return null
  if (url.search || url.hash) return null
  if (!isAllowedServiceUrlHost(url.hostname)) {
    logger.warn('Rejected Teams service URL host outside the allowlist', { host: url.hostname, env: SERVICE_URL_HOSTS_ENV })
    return null
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `https://${url.hostname}${path}`
}
