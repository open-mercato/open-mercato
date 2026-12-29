import type { Module } from '@open-mercato/shared/modules/registry'
import { collectDeclaredPortalFeatures } from '../portalFeatureCatalog'

function moduleWith(definition: Partial<Module> & { id: string }): Module {
  return definition as Module
}

describe('collectDeclaredPortalFeatures', () => {
  it('lists portal ACL features with their titles and skips staff features', () => {
    const items = collectDeclaredPortalFeatures([
      moduleWith({
        id: 'warranty_claims',
        features: [
          { id: 'portal.warranty_claims.view', title: 'View warranty claims in the portal', module: 'warranty_claims' },
          { id: 'warranty_claims.claim.view', title: 'View warranty claims', module: 'warranty_claims' },
        ],
      }),
    ])

    expect(items).toEqual([
      { id: 'portal.warranty_claims.view', title: 'View warranty claims in the portal', module: 'warranty_claims' },
    ])
  })

  it('adds concrete features granted through defaultCustomerRoleFeatures, titled by their id', () => {
    const items = collectDeclaredPortalFeatures([
      moduleWith({
        id: 'staff',
        setup: {
          defaultCustomerRoleFeatures: {
            buyer: ['portal.time_reports.view', 'portal.support_tickets.manage'],
            viewer: ['portal.time_reports.view'],
            portal_admin: ['portal.*'],
          },
        },
      }),
    ])

    expect(items).toEqual([
      { id: 'portal.support_tickets.manage', title: 'portal.support_tickets.manage', module: 'staff' },
      { id: 'portal.time_reports.view', title: 'portal.time_reports.view', module: 'staff' },
    ])
  })

  it('keeps the ACL title when a feature is both declared and granted by default', () => {
    const items = collectDeclaredPortalFeatures([
      moduleWith({
        id: 'privacy',
        setup: { defaultCustomerRoleFeatures: { buyer: ['portal.privacy_requests.submit'] } },
      }),
      moduleWith({
        id: 'privacy_acl',
        features: [{ id: 'portal.privacy_requests.submit', title: 'Submit privacy requests', module: 'privacy' }],
      }),
    ])

    expect(items).toEqual([
      { id: 'portal.privacy_requests.submit', title: 'Submit privacy requests', module: 'privacy' },
    ])
  })

  it('keeps ACL titles for module-prefixed customer grants without adding the module’s staff grants', () => {
    const items = collectDeclaredPortalFeatures([
      moduleWith({
        id: 'customer_groups',
        features: [
          { id: 'customer_groups.approvals.view', title: 'View purchase approvals', module: 'customer_groups' },
          { id: 'customer_groups.portal.approvals.view', title: 'View purchase approvals (portal)', module: 'customer_groups' },
        ],
        setup: { defaultCustomerRoleFeatures: { buyer: ['customer_groups.portal.approvals.view'] } },
      }),
    ])

    expect(items).toEqual([
      { id: 'customer_groups.portal.approvals.view', title: 'View purchase approvals (portal)', module: 'customer_groups' },
    ])
  })

  it('skips wildcard ACL features and a malformed defaultCustomerRoleFeatures declaration', () => {
    const items = collectDeclaredPortalFeatures([
      moduleWith({
        id: 'broken',
        features: [{ id: 'portal.*', title: 'Everything', module: 'broken' }],
        setup: { defaultCustomerRoleFeatures: 'buyer' as unknown as Record<string, string[]> },
      }),
    ])

    expect(items).toEqual([])
  })
})
