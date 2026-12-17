import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

export type FakeTenantWideGrant = {
  features?: string[]
  isSuperAdmin?: boolean
  organizationIds?: string[] | null
}

/**
 * A stand-in for `rbacService.resolveFeatureOrganizationAccess`: grants with
 * `organizationIds: null` are tenant-wide; a list limits them to those
 * organizations.
 */
export function fakeResolveFeatureOrganizationAccess(grant: FakeTenantWideGrant) {
  return jest.fn(async (_principalId: string, required: readonly string[]) => {
    const granted =
      grant.isSuperAdmin === true ||
      authorizeFeatures([...required], { grantedFeatures: grant.features ?? [], unrestricted: false })
    const organizationIds = grant.organizationIds ?? null
    const unrestricted = granted && organizationIds === null
    return {
      unrestricted,
      filterOrganizationIds: (candidates: ReadonlyArray<{ id: string }>) =>
        granted ? candidates.map(({ id }) => id).filter((id) => organizationIds === null || organizationIds.includes(id)) : [],
    }
  })
}

export function fakeOrganizationsConnection(organizationIds: string[]) {
  return {
    execute: jest.fn(async () => organizationIds.map((id) => ({ id, ancestorIds: [] }))),
  }
}
