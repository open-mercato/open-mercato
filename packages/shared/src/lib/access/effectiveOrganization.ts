import { z } from 'zod'
import type { AuthContext } from '../auth/server'

export const EFFECTIVE_ORGANIZATION_HEADER = 'x-om-effective-organization'
export const ORGANIZATION_ADJUSTED_HEADER = 'x-om-organization-adjusted'
export const ORGANIZATION_SELECTION_ADJUSTED_CODE = 'ORGANIZATION_SELECTION_ADJUSTED'
export const ORGANIZATION_OUTSIDE_SCOPE_CODE = 'ORGANIZATION_OUTSIDE_SCOPE'

export type ResolveEffectiveOrganizationInput = {
  auth: NonNullable<AuthContext>
  tenantId: string | null
  cookieOrganizationId: string | null
  headerOrganizationId: string | null
  requiredFeatures: string[]
  legacyFeatureSets?: string[][]
  method: string
}

export type EffectiveOrganizationResolution = {
  organizationId: string | null
  allowedOrganizationIds: string[] | null
  adjusted: boolean
  outsideScope?: boolean
}

/**
 * Resolves the effective organization for a feature-checked request.
 * Returning `null` means "no opinion": the caller applies the built-in organization logic unchanged.
 */
export type EffectiveOrganizationResolver = {
  resolveEffectiveOrganization?(input: ResolveEffectiveOrganizationInput): Promise<EffectiveOrganizationResolution | null>
}

const organizationIdSchema = z.guid()

type HeaderSource = { get(name: string): string | null } | null | undefined

export function parseEffectiveOrganizationHeader(headers: HeaderSource): string | null {
  if (!headers || typeof headers.get !== 'function') return null
  const raw = headers.get(EFFECTIVE_ORGANIZATION_HEADER)
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.length) return null
  return organizationIdSchema.safeParse(trimmed).success ? trimmed : null
}

export function isReadHttpMethod(method: string | null | undefined): boolean {
  const normalized = (method ?? 'GET').toUpperCase()
  return normalized === 'GET' || normalized === 'HEAD'
}
