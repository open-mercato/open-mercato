export const RELATIONSHIP_HEALTH_ROUTE_KIND = 'relationship_health'
export const RELATIONSHIP_HEALTH_KIND = 'relationship_health'
export const RELATIONSHIP_HEALTH_LEGACY_CF_KEY = 'relationship_health'
export const RELATIONSHIP_HEALTH_MAX_LENGTH = 150

export const RELATIONSHIP_HEALTH_DEFAULTS = [
  { value: 'healthy', label: 'Healthy', color: '#16a34a', icon: 'lucide:heart' },
  { value: 'monitor', label: 'Monitor', color: '#f59e0b', icon: 'lucide:activity' },
  { value: 'at_risk', label: 'At risk', color: '#ef4444', icon: 'lucide:alert-circle' },
] as const

export function normalizeRelationshipHealth(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null
}

export function relationshipHealthEquals(left: unknown, right: unknown): boolean {
  return normalizeRelationshipHealth(left)?.toLowerCase() === normalizeRelationshipHealth(right)?.toLowerCase()
}
