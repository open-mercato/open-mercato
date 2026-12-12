import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { LegalDocumentLocalesMap } from '../data/entities'
import { tryResolve, type ResolvableContainer } from './tryResolve'

export const LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER = '[data controller not configured]'

export const LEGAL_DOCUMENT_IDENTITY_TOKENS = [
  '{{controllerName}}',
  '{{controllerEmail}}',
  '{{controllerAddress}}',
  '{{controllerRegistration}}',
] as const

export type LegalEntityIdentityLike = {
  name: string
  email?: string | null
  address?: string | null
  registration?: string | null
}

export type LegalEntityResolveResult = {
  identity: LegalEntityIdentityLike | null
  source: 'tenant' | 'instance' | 'none'
  updatedAt?: string | null
}

export type LegalEntityServiceLike = {
  resolve(params: { scope: { tenantId: string | null } }): Promise<LegalEntityResolveResult>
}

function resolveTokenValue(value: string | null | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed.length > 0 ? trimmed : LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER
}

export function bakeIdentityTokens(
  text: string,
  identity: LegalEntityIdentityLike | null | undefined,
): string {
  const name = resolveTokenValue(identity?.name)
  const email = resolveTokenValue(identity?.email)
  const address = resolveTokenValue(identity?.address)
  const registration = resolveTokenValue(identity?.registration)
  return text
    .replaceAll('{{controllerName}}', name)
    .replaceAll('{{controllerEmail}}', email)
    .replaceAll('{{controllerAddress}}', address)
    .replaceAll('{{controllerRegistration}}', registration)
}

export function bakeLocalesIdentityTokens(
  locales: LegalDocumentLocalesMap,
  identity: LegalEntityIdentityLike | null | undefined,
): LegalDocumentLocalesMap {
  const baked: LegalDocumentLocalesMap = {}
  for (const locale of Object.keys(locales).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
    const entry = locales[locale]
    if (!entry) continue
    baked[locale] = {
      title: bakeIdentityTokens(entry.title, identity),
      markdown: bakeIdentityTokens(entry.markdown, identity),
    }
  }
  return baked
}

export async function resolveLegalEntityForScope(
  container: ResolvableContainer | null | undefined,
  scope: { tenantId: string | null },
): Promise<LegalEntityResolveResult> {
  const service = tryResolve<LegalEntityServiceLike>(container, 'legalEntityService')
  if (!service || typeof service.resolve !== 'function') {
    return { identity: null, source: 'none', updatedAt: null }
  }
  try {
    const result = await service.resolve({ scope })
    if (!result || typeof result !== 'object') {
      return { identity: null, source: 'none', updatedAt: null }
    }
    return result
  } catch (error) {
    reportTelemetryError(error, { code: 'content.legal_documents.identity_read_failed' })
    return { identity: null, source: 'none', updatedAt: null }
  }
}
