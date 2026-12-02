import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'
import { getDnsLookupTimeoutMs } from './domain-ownership-policy'

export const DEFAULT_DNS_MAX_RECORDS = 64
export const DEFAULT_DNS_MAX_TOTAL_BYTES = 16_384

export type SsoDnsTxtErrorCode = 'not_found' | 'timeout' | 'dns_error' | 'response_too_large'

export type SsoDnsTxtResolveResult =
  | { ok: true; records: string[] }
  | { ok: false; code: SsoDnsTxtErrorCode; message?: string }

export interface SsoDnsTxtResolveOptions {
  timeoutMs?: number
  maxRecords?: number
  maxTotalBytes?: number
}

export interface SsoDomainTxtResolver {
  resolveTxt(recordName: string, options?: SsoDnsTxtResolveOptions): Promise<SsoDnsTxtResolveResult>
}

export function parseConfiguredDnsServers(
  rawValue: string | undefined = process.env.OM_SSO_DNS_SERVERS,
): string[] {
  if (typeof rawValue !== 'string' || !rawValue.trim()) return []
  const servers: string[] = []
  for (const entry of rawValue.split(',')) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    if (isValidDnsServerEntry(trimmed)) {
      servers.push(trimmed)
    }
  }
  return servers
}

function isValidDnsServerEntry(entry: string): boolean {
  if (isIP(entry) !== 0) return true
  if (entry.startsWith('[')) {
    const closing = entry.indexOf(']:')
    if (closing <= 1) return false
    const host = entry.slice(1, closing)
    const port = Number(entry.slice(closing + 2))
    return isIP(host) === 6 && Number.isInteger(port) && port >= 1 && port <= 65535
  }
  const colonIdx = entry.lastIndexOf(':')
  if (colonIdx <= 0) return false
  const host = entry.slice(0, colonIdx)
  const port = Number(entry.slice(colonIdx + 1))
  return isIP(host) === 4 && Number.isInteger(port) && port >= 1 && port <= 65535
}

export function normalizeTxtRecords(
  rawRecords: readonly (readonly string[])[],
  maxRecords: number,
  maxTotalBytes: number,
): SsoDnsTxtResolveResult {
  if (rawRecords.length > maxRecords) {
    return { ok: false, code: 'response_too_large', message: 'DNS TXT response exceeded record limit' }
  }

  let totalBytes = 0
  const joined: string[] = []
  for (const chunks of rawRecords) {
    const value = chunks.join('')
    totalBytes += Buffer.byteLength(value, 'utf8')
    if (totalBytes > maxTotalBytes) {
      return { ok: false, code: 'response_too_large', message: 'DNS TXT response exceeded byte limit' }
    }
    joined.push(value)
  }

  return { ok: true, records: joined }
}

function classifyDnsError(error: unknown): SsoDnsTxtErrorCode {
  if (!error || typeof error !== 'object') return 'dns_error'
  const code = String((error as { code?: unknown }).code ?? '').toUpperCase()
  if (code === 'ENODATA' || code === 'ENOTFOUND' || code === 'NODATA' || code === 'NOTFOUND') {
    return 'not_found'
  }
  if (code === 'ETIMEOUT' || code === 'TIMEOUT' || code === 'ECANCELLED') {
    return 'timeout'
  }
  return 'dns_error'
}

export class NodeDnsTxtResolver implements SsoDomainTxtResolver {
  constructor(private readonly configuredServers?: readonly string[]) {}

  async resolveTxt(
    recordName: string,
    options: SsoDnsTxtResolveOptions = {},
  ): Promise<SsoDnsTxtResolveResult> {
    const timeoutMs = options.timeoutMs ?? getDnsLookupTimeoutMs()
    const maxRecords = options.maxRecords ?? DEFAULT_DNS_MAX_RECORDS
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_DNS_MAX_TOTAL_BYTES

    const resolver = new Resolver({ timeout: timeoutMs, tries: 1 })
    const servers = this.configuredServers ?? parseConfiguredDnsServers()
    if (servers.length > 0) {
      resolver.setServers([...servers])
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    let timedOut = false
    try {
      const lookupPromise = resolver.resolveTxt(recordName)
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          try {
            resolver.cancel()
          } catch {
            // Best-effort cancellation on timeout.
          }
          reject(Object.assign(new Error('DNS TXT lookup timed out'), { code: 'ETIMEOUT' }))
        }, timeoutMs)
      })

      const rawRecords = await Promise.race([lookupPromise, timeoutPromise])
      return normalizeTxtRecords(rawRecords, maxRecords, maxTotalBytes)
    } catch (error) {
      const code = timedOut ? 'timeout' : classifyDnsError(error)
      return {
        ok: false,
        code,
        message: error instanceof Error ? error.message : 'DNS TXT lookup failed',
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
