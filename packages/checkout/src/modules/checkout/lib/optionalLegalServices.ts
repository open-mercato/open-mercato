export type CheckoutResolvableContainer = {
  hasRegistration?: (key: string) => boolean
  resolve<T = unknown>(key: string): T
}

export type CheckoutLegalEntityServiceLike = {
  resolve(options?: { scope?: { tenantId?: string | null } }): Promise<{
    identity: { name: string } | null
    source: 'tenant' | 'instance' | 'none'
  }>
}

export type CheckoutLegalDocumentServiceLike = {
  resolveCurrent(params: {
    kind: string
    scope: { tenantId: string | null }
    locale?: string | null
  }): Promise<{
    documentId: string | null
    kind: string
    version: number
    title: string
    markdown: string
    locale: string
    contentHash: string | null
    isSample?: boolean
  } | null>
}

export function tryResolveCheckoutPeer<T>(
  container: CheckoutResolvableContainer | null | undefined,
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

export async function resolveTenantLegalEntityName(
  container: CheckoutResolvableContainer | null | undefined,
  tenantId: string | null | undefined,
): Promise<{ name: string } | null> {
  if (!tenantId) return null
  const service = tryResolveCheckoutPeer<CheckoutLegalEntityServiceLike>(container, 'legalEntityService')
  if (!service || typeof service.resolve !== 'function') {
    return null
  }
  try {
    const resolved = await service.resolve({ scope: { tenantId } })
    const name = resolved?.identity?.name?.trim()
    return name ? { name } : null
  } catch {
    return null
  }
}
