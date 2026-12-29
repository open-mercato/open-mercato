import { cache } from 'react'
import { getStaffAuthForServerRender } from '../auth/server-render'
import { resolveSupportedLocalesForRequest } from './locale-registry'
import {
  withSupportedLocalesRenderContext,
  type SupportedLocalesRenderContext,
  type TenantLocaleSelection,
} from './server-render-context'

type TenantLocaleReads = Map<string, Promise<TenantLocaleSelection>>

function readTenantLocaleSelection(
  reads: TenantLocaleReads,
  tenantId: string,
  load: () => Promise<TenantLocaleSelection>,
): Promise<TenantLocaleSelection> {
  const existing = reads.get(tenantId)
  if (existing) return existing

  const pending = load().catch((error: unknown) => {
    reads.delete(tenantId)
    throw error
  })
  reads.set(tenantId, pending)
  return pending
}

const renderLocaleContext = cache((): SupportedLocalesRenderContext => {
  const reads: TenantLocaleReads = new Map()
  return {
    getTenantId: async () => (await getStaffAuthForServerRender())?.tenantId ?? null,
    readTenantSelection(tenantId, load) {
      const read = () => readTenantLocaleSelection(reads, tenantId, load)
      const existing = reads.get(tenantId)
      return existing ? existing.catch(read) : read()
    },
  }
})

/** Give the registered tenant resolver access to this React server render's reads. */
export function resolveSupportedLocalesForServerRender() {
  return withSupportedLocalesRenderContext(renderLocaleContext(), resolveSupportedLocalesForRequest)
}
