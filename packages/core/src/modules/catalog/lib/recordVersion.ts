export function nextCatalogVersion(current: Date): Date {
  return new Date(Math.max(Date.now(), current.getTime() + 1))
}
