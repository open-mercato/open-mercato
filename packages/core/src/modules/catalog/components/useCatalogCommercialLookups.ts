'use client'

import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import { useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { extensionPoints } from '../extension-points'

type CatalogCommercialLookups = {
  customersPath?: `/api/${string}`
  channelsPath?: `/api/${string}`
  taxRatesPath?: `/api/${string}`
  taxSettingsHref?: `/backend/${string}`
}

export type CatalogCommercialLookupsWidget = InjectionWidgetModule & {
  commercialLookups: CatalogCommercialLookups
}

export function useCatalogCommercialLookups(): CatalogCommercialLookups & { loading: boolean; error: string | null } {
  const { widgets, loading, error } = useInjectionWidgets(extensionPoints.hosts.commercialLookups.spotId, {
    requireConfiguredWidgets: true,
  })
  const lookups: CatalogCommercialLookups = {}
  for (const { module } of widgets) {
    const contribution = (module as Partial<CatalogCommercialLookupsWidget>).commercialLookups
    lookups.customersPath ??= contribution?.customersPath
    lookups.channelsPath ??= contribution?.channelsPath
    lookups.taxRatesPath ??= contribution?.taxRatesPath
    lookups.taxSettingsHref ??= contribution?.taxSettingsHref
  }
  return { ...lookups, loading, error }
}
