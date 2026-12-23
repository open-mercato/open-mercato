"use client"

import * as React from 'react'

/** The subset of a catalog entry a widget needs to embed another widget: identity, loader and display title. */
export type DashboardCatalogEntry = {
  id: string
  loaderKey: string
  title: string
  /** Registered lucide icon name from the widget metadata. */
  icon?: string | null
  defaultSettings?: unknown
  features?: string[]
}

export type DashboardCatalogContextValue = {
  entries: DashboardCatalogEntry[]
  allowedWidgetIds: ReadonlySet<string>
}

const DashboardCatalogContext = React.createContext<DashboardCatalogContextValue | null>(null)

/**
 * Exposes the resolved widget catalog (what the viewer may place) to widgets rendered inside the
 * dashboard, so composite widgets such as the generative canvas can embed other widgets without
 * re-fetching the layout endpoint.
 */
export function DashboardCatalogProvider({ value, children }: { value: DashboardCatalogContextValue; children: React.ReactNode }) {
  return <DashboardCatalogContext.Provider value={value}>{children}</DashboardCatalogContext.Provider>
}

export function useDashboardCatalog(): DashboardCatalogContextValue | null {
  return React.useContext(DashboardCatalogContext)
}
