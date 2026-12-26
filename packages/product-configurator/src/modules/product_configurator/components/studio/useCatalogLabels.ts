"use client"

import * as React from 'react'
import { z } from 'zod'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useCanViewCatalog } from './useCanViewCatalog'

const titledListSchema = z.object({ items: z.array(z.object({ id: z.string(), title: z.string().nullable().optional() })) })
const errorCodeSchema = z.object({ code: z.string() })

const TITLE_TTL_MS = 60_000

type TitleRead = { status: 'ok'; title: string | null } | { status: 'failed' } | { status: 'organization_required' }

const titleRequests = new Map<string, { request: Promise<TitleRead>; at: number }>()

async function fetchTitle(url: string, id: string): Promise<TitleRead> {
  // eslint-disable-next-line om-ds/require-loading-state -- background label read; the studio header shows a placeholder until the title arrives.
  const call = await apiCall(url).catch(() => null)
  if (!call) return { status: 'failed' }
  if (call.status === 400 && errorCodeSchema.safeParse(call.result).data?.code === ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE) {
    return { status: 'organization_required' }
  }
  const parsed = call.ok ? titledListSchema.safeParse(call.result) : null
  if (!parsed?.success) return { status: 'failed' }
  return { status: 'ok', title: parsed.data.items.find((item) => item.id === id)?.title ?? null }
}

/**
 * The header and the Overview tab ask for the same titles; one request per URL and organization scope serves
 * both for a minute. Only a successful read is kept, so the next mount asks again. The scope is part of the key,
 * because a read that succeeded for one organization says nothing about "All organizations".
 */
function readTitle(url: string, id: string, scopeVersion: number): Promise<TitleRead> {
  const cacheKey = `${scopeVersion}:${url}`
  const cached = titleRequests.get(cacheKey)
  if (cached && Date.now() - cached.at < TITLE_TTL_MS) return cached.request
  const entry = {
    request: fetchTitle(url, id).then((read) => {
      if (read.status !== 'ok' && titleRequests.get(cacheKey) === entry) titleRequests.delete(cacheKey)
      return read
    }),
    at: Date.now(),
  }
  titleRequests.set(cacheKey, entry)
  return entry.request
}

export type CatalogLabels = {
  product: string | null
  priceKind: string | null
  /**
   * The price kind read answered `organization_scope_required`: "All organizations" is selected. Without a price
   * kind (a draft that does not parse) the route is still asked, without ids, to learn the same.
   */
  organizationRequired: boolean
}

const NOT_READ: TitleRead = { status: 'ok', title: null }

/** Catalog titles for the studio header. Display only: a title that cannot be read is `null`. */
export function useCatalogLabels(productId: string, priceKindId: string | null): CatalogLabels {
  const canViewCatalog = useCanViewCatalog()
  const scopeVersion = useOrganizationScopeVersion()
  const [labels, setLabels] = React.useState<CatalogLabels>({ product: null, priceKind: null, organizationRequired: false })

  React.useEffect(() => {
    let cancelled = false
    const productUrl = `/api/catalog/products?ids=${encodeURIComponent(productId)}&pageSize=1`
    const priceKindUrl = priceKindId
      ? `/api/product_configurator/price-kinds?ids=${encodeURIComponent(priceKindId)}&pageSize=1`
      : '/api/product_configurator/price-kinds?pageSize=1'
    Promise.all([
      canViewCatalog ? readTitle(productUrl, productId, scopeVersion) : Promise.resolve(NOT_READ),
      readTitle(priceKindUrl, priceKindId ?? '', scopeVersion),
    ]).then(([product, priceKind]) => {
      if (cancelled) return
      setLabels({
        product: product.status === 'ok' ? product.title : null,
        priceKind: priceKind.status === 'ok' ? priceKind.title : null,
        organizationRequired: priceKind.status === 'organization_required',
      })
    })
    return () => {
      cancelled = true
    }
  }, [canViewCatalog, priceKindId, productId, scopeVersion])

  return labels
}
