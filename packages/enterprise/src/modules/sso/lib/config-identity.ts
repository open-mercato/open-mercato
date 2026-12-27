export function normalizeIssuerForComparison(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const credentials = parsed.username || parsed.password
      ? `${parsed.username}:${parsed.password}@`
      : ''
    const normalizedPath = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol}//${credentials}${parsed.host}${normalizedPath}${parsed.search}${parsed.hash}`
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

export function normalizeClientIdForComparison(value: string | null | undefined): string {
  return value?.trim() ?? ''
}

export interface SsoIdentityChangeInput {
  currentIssuer?: string | null
  currentClientId?: string | null
  nextIssuer?: string
  nextClientId?: string
}

export function hasSsoIdentityChanged(input: SsoIdentityChangeInput): boolean {
  const issuerChanged = input.nextIssuer !== undefined
    && normalizeIssuerForComparison(input.nextIssuer) !== normalizeIssuerForComparison(input.currentIssuer)
  const clientIdChanged = input.nextClientId !== undefined
    && normalizeClientIdForComparison(input.nextClientId) !== normalizeClientIdForComparison(input.currentClientId)
  return issuerChanged || clientIdChanged
}

export interface SsoClientSecretReentryInput extends SsoIdentityChangeInput {
  hasStoredSecret: boolean
}

export function requiresClientSecretReentry(input: SsoClientSecretReentryInput): boolean {
  return input.hasStoredSecret && hasSsoIdentityChanged(input)
}
