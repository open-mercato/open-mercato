import { resolveAclDependencyDiagnostics } from '@open-mercato/shared/security/aclDependencies'
import { features } from '../acl'

describe('api_keys ACL dependencies', () => {
  it('resolves every prerequisite in the feature catalog', () => {
    const granted = features.map((feature) => feature.id)
    const diagnostics = resolveAclDependencyDiagnostics(granted, features)

    expect(diagnostics.unknownReferences).toEqual([])
    expect(diagnostics.missingDependencies).toEqual([])
  })

  it.each(['api_keys.create', 'api_keys.delete'])('advises granting view alongside %s', (feature) => {
    const diagnostics = resolveAclDependencyDiagnostics([feature], features)

    expect(diagnostics.missingDependencies).toEqual([
      { feature, missing: ['api_keys.view'] },
    ])
  })

  it('requires no prerequisites to view API keys', () => {
    const diagnostics = resolveAclDependencyDiagnostics(['api_keys.view'], features)

    expect(diagnostics.missingDependencies).toEqual([])
    expect(diagnostics.unknownReferences).toEqual([])
  })
})
