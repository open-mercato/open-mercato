"use client"

import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { CATALOG_PRODUCTS_VIEW_FEATURE } from '../models/modelsApi'

/** Validate, publish and every catalog read in the studio need `catalog.products.view` next to the model features. */
export function useCanViewCatalog(): boolean {
  const { payload } = useBackendChrome()
  return hasFeature(payload?.grantedFeatures, CATALOG_PRODUCTS_VIEW_FEATURE)
}
