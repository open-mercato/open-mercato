export type WmsModuleRegistration = {
  id: string
  from?: string
  packageName?: string
  locator?: string
}

const corePackage = '@open-mercato/core'
const integrations = [
  { id: 'wms_sales', peer: 'sales' },
  { id: 'wms_customers', peer: 'customers' },
] as const

export function inferLegacyWmsIntegrations(
  enabled: readonly WmsModuleRegistration[],
  hasExplicitRegistration: (id: string) => boolean,
  hasInstalledDescriptor: (id: string) => boolean,
): Array<{ id: string; from: typeof corePackage }> {
  const coreIds = new Set(enabled.filter((entry) => (
    entry.from === undefined || entry.from === corePackage
  )).map((entry) => entry.id))
  if (!coreIds.has('wms')) return []

  return integrations.flatMap(({ id, peer }) => {
    const hasEjectedCorePeer = enabled.some((entry) => entry.id === peer && entry.from === '@app'
      && entry.locator === `npm:${corePackage}` && entry.packageName === corePackage)
    if ((!coreIds.has(peer) && !hasEjectedCorePeer) || enabled.some((entry) => entry.id === id)) return []
    if (!hasInstalledDescriptor(id) || hasExplicitRegistration(id)) return []
    return [{ id, from: corePackage }]
  })
}
