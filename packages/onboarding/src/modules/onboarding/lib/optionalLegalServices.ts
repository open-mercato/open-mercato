import { platformDomains, readForcedHost } from '@open-mercato/shared/lib/hostname'
import type { OnboardingLegalEntity } from '../frontend/onboarding/OnboardingPageClient'

export type ResolvableContainer = {
  hasRegistration?: (key: string) => boolean
  resolve<T = unknown>(key: string): T
}

export type LegalEntityServiceLike = {
  resolve(options?: { scope?: { tenantId?: string | null } }): Promise<{
    identity: OnboardingLegalEntity | null
    source: 'tenant' | 'instance' | 'none'
  }>
}

export type LegalDocumentServiceLike = {
  resolveCurrent(params: {
    kind: string
    scope: { tenantId: string | null }
    locale?: string | null
  }): Promise<{
    documentId: string | null
    kind: string
    version: number
    contentHash: string | null
  } | null>
}

export function tryResolveOptional<T>(
  container: ResolvableContainer | null | undefined,
  key: string,
): T | null {
  if (!container) return null
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration(key)) {
      return null
    }
    return container.resolve<T>(key)
  } catch {
    return null
  }
}

function extractRequestHostname(headers: { get(name: string): string | null }): string | null {
  const forced = readForcedHost(headers)
  const raw = forced ?? headers.get('x-forwarded-host') ?? headers.get('host')
  if (!raw) return null
  const first = raw.split(',')[0]?.trim().toLowerCase() ?? ''
  if (!first || /[\s/?#@]/.test(first)) return null
  const withoutPort = first.replace(/:\d+$/, '').replace(/\.+$/, '')
  return withoutPort || null
}

function isPlatformHost(hostname: string | null): boolean {
  if (!hostname) return false
  const allowed = platformDomains().map((entry) => entry.trim().toLowerCase().replace(/\.+$/, ''))
  return allowed.includes(hostname)
}

export async function resolveOnboardingLegalEntity(
  container: ResolvableContainer | null | undefined,
  headers?: { get(name: string): string | null } | null,
): Promise<OnboardingLegalEntity | null> {
  if (headers) {
    const hostname = extractRequestHostname(headers)
    if (!isPlatformHost(hostname)) {
      return null
    }
  }
  const service = tryResolveOptional<LegalEntityServiceLike>(container, 'legalEntityService')
  if (!service || typeof service.resolve !== 'function') {
    return null
  }
  try {
    const result = await service.resolve({ scope: { tenantId: null } })
    return result?.identity?.name ? result.identity : null
  } catch {
    return null
  }
}

export async function resolveOnboardingTermsSnapshot(
  container: ResolvableContainer | null | undefined,
  options: {
    headers?: { get(name: string): string | null } | null
    locale?: string | null
  },
): Promise<{
  termsDocumentId: string | null
  termsDocumentVersion: number | null
  termsDocumentContentHash: string | null
}> {
  const empty = {
    termsDocumentId: null,
    termsDocumentVersion: null,
    termsDocumentContentHash: null,
  }
  if (options.headers) {
    const hostname = extractRequestHostname(options.headers)
    if (!isPlatformHost(hostname)) {
      return empty
    }
  }
  const service = tryResolveOptional<LegalDocumentServiceLike>(container, 'legalDocumentService')
  if (!service || typeof service.resolveCurrent !== 'function') {
    return empty
  }
  try {
    const resolved = await service.resolveCurrent({
      kind: 'terms',
      scope: { tenantId: null },
      locale: options.locale ?? null,
    })
    if (!resolved) return empty
    return {
      termsDocumentId: resolved.documentId ?? null,
      termsDocumentVersion: typeof resolved.version === 'number' ? resolved.version : null,
      termsDocumentContentHash: resolved.contentHash ?? null,
    }
  } catch {
    return empty
  }
}
