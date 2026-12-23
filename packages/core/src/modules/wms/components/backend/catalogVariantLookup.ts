import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
export const CATALOG_VARIANT_LABELS_ENDPOINT = '/api/wms/catalog-variant-labels'

export type CatalogVariantLookupCall<Row> = {
  ok: boolean
  status: number
  result?: { items?: Row[] } | null
  response: Response
}

/**
 * A forbidden label lookup still lets the WMS detail page render the underlying record.
 */
export async function readOptionalCatalogVariant<Row extends { id: string }>(
  call: CatalogVariantLookupCall<Row>,
  catalogVariantId: string,
  raise: (response: Response) => Promise<unknown>,
): Promise<Row | null> {
  if (call.ok) return call.result?.items?.[0] ?? null
  if (call.status === 403) return { id: catalogVariantId } as Row
  await raise(call.response)
  return null
}

/**
 * Fetches the catalog variant for a WMS detail page. `apiFetch` throws `ForbiddenError` (and
 * shows a permission toast) on 403 unless `x-om-forbidden-redirect: 0` is sent, so the opt-out
 * header is required for the 403 fallback in `readOptionalCatalogVariant` to be reachable.
 */
export async function fetchOptionalCatalogVariant<Row extends { id: string }>(
  catalogVariantId: string,
  raise: (response: Response) => Promise<unknown>,
): Promise<Row | null> {
  const params = new URLSearchParams({ id: catalogVariantId, page: '1', pageSize: '1' })
  const call = await apiCall<{ items?: Row[] }>(`${CATALOG_VARIANT_LABELS_ENDPOINT}?${params}`, {
    headers: { 'x-om-forbidden-redirect': '0' },
  })
  return readOptionalCatalogVariant(call, catalogVariantId, raise)
}
