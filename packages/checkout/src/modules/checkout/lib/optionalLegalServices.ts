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
  resolveCurrent(
    kind: string,
    scope: { tenantId: string | null },
    locale?: string | null,
  ): Promise<{
    id: string
    kind: string
    version: number
    title: string
    markdown: string
    locale: string
    contentHash: string | null
  } | null>
}

export type CheckoutLegalDocumentDefaultItem = {
  id: string
  kind: string
  version: number
  title: string
  markdown: string
  locale: string
  contentHash: string | null
}

export async function resolveTenantLegalDocumentDefaults(
  container: CheckoutResolvableContainer | null | undefined,
  params: {
    tenantId: string | null | undefined
    kinds: readonly string[]
    locale?: string | null
  },
): Promise<CheckoutLegalDocumentDefaultItem[]> {
  if (!params.tenantId || params.kinds.length === 0) return []
  const service = tryResolveCheckoutPeer<CheckoutLegalDocumentServiceLike>(container, 'legalDocumentService')
  if (!service || typeof service.resolveCurrent !== 'function') {
    return []
  }

  const results: CheckoutLegalDocumentDefaultItem[] = []
  for (const rawKind of params.kinds) {
    const kind = rawKind.trim().toLowerCase()
    if (!kind) continue
    try {
      const resolved = await service.resolveCurrent(
        kind,
        { tenantId: params.tenantId },
        params.locale ?? null,
      )
      if (!resolved || !resolved.id) continue
      results.push({
        id: resolved.id,
        kind: resolved.kind,
        version: resolved.version,
        title: resolved.title,
        markdown: resolved.markdown,
        locale: resolved.locale,
        contentHash: resolved.contentHash ?? null,
      })
    } catch {
      // Fail open per kind so checkout form creation is never blocked by content errors.
    }
  }
  return results
}

export type CheckoutFormLegalDocument = {
  title: string
  markdown: string
  required: boolean
}

export type CheckoutFormLegalDocuments = {
  terms: CheckoutFormLegalDocument
  privacyPolicy: CheckoutFormLegalDocument
}

/**
 * Merges tenant published legal document defaults into empty checkout form slots.
 * Never overwrites already-populated fields (e.g. template-applied or edited values).
 */
export function mergeCheckoutLegalDocumentDefaults(
  current: CheckoutFormLegalDocuments,
  defaults: ReadonlyArray<Pick<CheckoutLegalDocumentDefaultItem, 'kind' | 'title' | 'markdown'>>,
): { next: CheckoutFormLegalDocuments; changed: boolean } {
  let changed = false
  const next: CheckoutFormLegalDocuments = {
    terms: { ...current.terms },
    privacyPolicy: { ...current.privacyPolicy },
  }

  for (const item of defaults) {
    if (item.kind === 'terms' && !next.terms.title.trim() && !next.terms.markdown.trim()) {
      next.terms = { title: item.title, markdown: item.markdown, required: false }
      changed = true
    } else if (item.kind === 'privacy' && !next.privacyPolicy.title.trim() && !next.privacyPolicy.markdown.trim()) {
      next.privacyPolicy = { title: item.title, markdown: item.markdown, required: false }
      changed = true
    }
  }

  return { next, changed }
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
