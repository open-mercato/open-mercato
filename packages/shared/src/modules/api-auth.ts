import type { HttpMethod } from './registry'

export type RequireAuth = boolean | 'customer' | 'scim' | 'custom'

export type ApiMethodAuthMetadata = {
  requireAuth?: RequireAuth
}

export type ScimRouteAuthScope = {
  ssoConfigId: string
  organizationId: string
  tenantId: string | null
  actorUserId?: string | null
}

export type ScimRouteAuthenticator = (request: Request) => Promise<
  | { ok: true; scope: ScimRouteAuthScope }
  | { ok: false; response: Response }
>

export function readApiMethodMetadata(metadata: unknown, method: HttpMethod): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object') return null
  const record = metadata as Record<string, unknown>
  const entry = record[method]
  return entry && typeof entry === 'object' ? entry as Record<string, unknown> : record
}

export function readApiAuthMode(value: unknown): RequireAuth | 'invalid' | undefined {
  if (value === undefined || typeof value === 'boolean' || value === 'customer' || value === 'scim' || value === 'custom') {
    return value
  }
  return 'invalid'
}

export function isAlternativeApiAuth(mode: unknown): mode is 'customer' | 'scim' | 'custom' {
  return mode === 'customer' || mode === 'scim' || mode === 'custom'
}

export function hasStaffApiAuthGuards(metadata: Record<string, unknown>): boolean {
  return metadata.honorsBodyTenantId === true || [
    metadata.requireFeatures,
    metadata.legacyRequireFeatures,
    metadata.requireRoles,
  ].some((value) => value !== undefined && (!Array.isArray(value) || value.length > 0))
}
