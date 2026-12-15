import type { HeaderGetter } from '@open-mercato/shared/lib/hostname'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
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
  resolveCurrent(
    kind: string,
    scope: { tenantId: string | null },
    locale?: string | null,
  ): Promise<{
    id: string
    kind: string
    version: number
    contentHash: string | null
  } | null>
}

type PublicLegalHostResolver = (headers: HeaderGetter) => Promise<
  | { class: 'platform' | 'tenant'; tenantId: string | null }
  | { class: 'unknown' }
>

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
  } catch (error) {
    reportTelemetryError(error, { code: 'onboarding.legal_services.resolve_failed' })
    return null
  }
}

async function resolveLegalScope(
  container: ResolvableContainer | null | undefined,
  headers: HeaderGetter | null | undefined,
): Promise<{ tenantId: string | null } | null> {
  if (!headers) return null
  const resolveHost = tryResolveOptional<PublicLegalHostResolver>(container, 'publicLegalHostResolver')
  if (typeof resolveHost !== 'function') return null
  try {
    const hostScope = await resolveHost(headers)
    return hostScope.class === 'unknown' ? null : { tenantId: hostScope.tenantId }
  } catch (error) {
    reportTelemetryError(error, { code: 'onboarding.public_legal_scope_failed' })
    return null
  }
}

export async function resolveOnboardingLegalEntity(
  container: ResolvableContainer | null | undefined,
  headers?: HeaderGetter | null,
): Promise<OnboardingLegalEntity | null> {
  const service = tryResolveOptional<LegalEntityServiceLike>(container, 'legalEntityService')
  if (!service || typeof service.resolve !== 'function') {
    return null
  }
  const scope = await resolveLegalScope(container, headers)
  if (!scope) return null
  try {
    const result = await service.resolve({ scope })
    return result?.identity?.name ? result.identity : null
  } catch (error) {
    reportTelemetryError(error, { code: 'onboarding.public_legal_entity_failed' })
    return null
  }
}

export async function resolveOnboardingTermsSnapshot(
  container: ResolvableContainer | null | undefined,
  options: {
    headers?: HeaderGetter | null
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
  const service = tryResolveOptional<LegalDocumentServiceLike>(container, 'legalDocumentService')
  if (!service || typeof service.resolveCurrent !== 'function') {
    return empty
  }
  const scope = await resolveLegalScope(container, options.headers)
  if (!scope) return empty
  try {
    const resolved = await service.resolveCurrent(
      'terms',
      scope,
      options.locale ?? null,
    )
    if (!resolved) return empty
    return {
      termsDocumentId: resolved.id ?? null,
      termsDocumentVersion: typeof resolved.version === 'number' ? resolved.version : null,
      termsDocumentContentHash: resolved.contentHash ?? null,
    }
  } catch (error) {
    reportTelemetryError(error, { code: 'onboarding.public_terms_snapshot_failed' })
    return empty
  }
}
