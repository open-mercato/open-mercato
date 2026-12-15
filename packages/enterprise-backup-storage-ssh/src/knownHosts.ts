import { createHmac, timingSafeEqual } from 'node:crypto'

export interface KnownHostEntry {
  readonly marker: 'none' | 'revoked' | 'cert-authority'
  readonly hostPatterns: readonly string[]
  readonly keyType: string
  readonly keyBlob: Buffer
}

export function parseKnownHostsContent(content: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const tokens = line.split(/\s+/)
    let idx = 0
    let marker: KnownHostEntry['marker'] = 'none'
    if (tokens[0] === '@revoked') {
      marker = 'revoked'
      idx = 1
    } else if (tokens[0] === '@cert-authority') {
      marker = 'cert-authority'
      idx = 1
    }
    const hostField = tokens[idx]
    const keyType = tokens[idx + 1]
    const keyBase64 = tokens[idx + 2]
    if (!hostField || !keyType || !keyBase64) continue

    let keyBlob: Buffer
    try {
      keyBlob = Buffer.from(keyBase64, 'base64')
      if (keyBlob.byteLength === 0) continue
    } catch {
      continue
    }

    const hostPatterns = hostField
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
    if (hostPatterns.length === 0) continue

    entries.push({ marker, hostPatterns, keyType, keyBlob })
  }
  return entries
}

function wildcardMatch(pattern: string, candidate: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i').test(candidate)
}

function matchesHashedHost(pattern: string, candidate: string): boolean {
  // OpenSSH |1|<base64-salt>|<base64-hmac-sha1>
  if (!pattern.startsWith('|1|')) return false
  const parts = pattern.split('|')
  if (parts.length !== 4) return false
  const salt = Buffer.from(parts[2] ?? '', 'base64')
  const expected = Buffer.from(parts[3] ?? '', 'base64')
  if (salt.byteLength === 0 || expected.byteLength === 0) return false
  const digest = createHmac('sha1', salt).update(candidate, 'utf8').digest()
  return digest.byteLength === expected.byteLength && timingSafeEqual(digest, expected)
}

function hostMatchesPatterns(patterns: readonly string[], host: string, port: number): boolean {
  const normalizedHost = host.trim().toLowerCase()
  const candidates =
    port === 22
      ? [normalizedHost, `[${normalizedHost}]:22`]
      : [`[${normalizedHost}]:${port}`]

  let matchedPositive = false
  for (const rawPattern of patterns) {
    const isNegated = rawPattern.startsWith('!')
    const pattern = isNegated ? rawPattern.slice(1) : rawPattern
    if (!pattern) continue

    const matches = candidates.some((candidate) =>
      pattern.startsWith('|1|')
        ? matchesHashedHost(pattern, candidate)
        : wildcardMatch(pattern.toLowerCase(), candidate),
    )

    if (matches && isNegated) return false
    if (matches) matchedPositive = true
  }
  return matchedPositive
}

function keysEqual(a: Buffer, b: Buffer): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

export type HostKeyVerificationOutcome = 'accepted' | 'revoked' | 'mismatch'

/**
 * Verifies a server's raw wire-format SSH host key against parsed OpenSSH known_hosts entries.
 * Checks @revoked entries FIRST so a revoked key is always denied even if another line matches.
 */
export function verifyHostKeyAgainstKnownHosts(params: {
  entries: readonly KnownHostEntry[]
  host: string
  port: number
  serverKey: Buffer
}): HostKeyVerificationOutcome {
  const { entries, host, port, serverKey } = params
  if (!Buffer.isBuffer(serverKey) || serverKey.byteLength === 0) {
    return 'mismatch'
  }

  // Pass 1: deny-first check for @revoked
  for (const entry of entries) {
    if (entry.marker !== 'revoked') continue
    if (hostMatchesPatterns(entry.hostPatterns, host, port) && keysEqual(entry.keyBlob, serverKey)) {
      return 'revoked'
    }
  }

  // Pass 2: accept exact matching non-CA key
  for (const entry of entries) {
    if (entry.marker !== 'none') continue
    if (hostMatchesPatterns(entry.hostPatterns, host, port) && keysEqual(entry.keyBlob, serverKey)) {
      return 'accepted'
    }
  }

  return 'mismatch'
}
