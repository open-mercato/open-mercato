import {
  WMS_VENDOR_LOOKUP,
  type VendorLookupScope,
  type WmsVendorLookup,
} from './integrationLabels'
import { tryResolve } from './tryResolve'

type VendorLookupContainer = { resolve: <T = unknown>(name: string) => T }

export async function requireVendorIfPresent(
  container: VendorLookupContainer,
  vendorId: string | null | undefined,
  scope: VendorLookupScope,
): Promise<void> {
  if (!vendorId) return
  await tryResolve<WmsVendorLookup>(container, WMS_VENDOR_LOOKUP)?.assertVendor(vendorId, scope, container)
}
