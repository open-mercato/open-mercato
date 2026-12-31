import { resolveAclDependencyDiagnostics } from '@open-mercato/shared/security/aclDependencies'
import { features } from '../acl'

describe('payment gateway ACL dependencies', () => {
  it.each([
    'payment_gateways.manage',
    'payment_gateways.capture',
    'payment_gateways.refund',
  ])('recommends viewing when only %s is granted', (feature) => {
    const diagnostics = resolveAclDependencyDiagnostics([feature], features)

    expect(diagnostics.missingDependencies).toEqual([
      { feature, missing: ['payment_gateways.view'] },
    ])
    expect(diagnostics.unknownReferences).toEqual([])
  })

  it.each([
    { description: 'all payment gateway grants', grants: features.map((feature) => feature.id) },
    { description: 'the payment gateway wildcard', grants: ['payment_gateways.*'] },
    { description: 'view-only grants', grants: ['payment_gateways.view'] },
  ])('reports no warnings for $description', ({ grants }) => {
    expect(resolveAclDependencyDiagnostics(grants, features)).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })
})
