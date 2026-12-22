import { resolveAclDependencyDiagnostics } from '@open-mercato/shared/security/aclDependencies'
import { features } from '../acl'

describe('webhook ACL dependencies', () => {
  it.each([
    ['webhooks.manage', 'webhooks.view'],
    ['webhooks.secrets', 'webhooks.view'],
    ['webhooks.test', 'webhooks.view'],
  ])('reports %s with missing dependency %s', (feature, dependency) => {
    const diagnostics = resolveAclDependencyDiagnostics([feature], features)

    expect(diagnostics.missingDependencies).toEqual([{ feature, missing: [dependency] }])
    expect(diagnostics.unknownReferences).toEqual([])
  })

  it('does not recommend management for a narrowly scoped secrets role', () => {
    const granted = ['webhooks.view', 'webhooks.secrets']
    const diagnostics = resolveAclDependencyDiagnostics(granted, features)

    expect(diagnostics.missingDependencies).toEqual([])
    expect(diagnostics.unknownReferences).toEqual([])
    expect(diagnostics.orphanedDependents).toEqual([])
  })

  it('resolves every dependency when all webhook features are granted', () => {
    const granted = features.map(({ id }) => id)
    const diagnostics = resolveAclDependencyDiagnostics(granted, features)

    expect(diagnostics.missingDependencies).toEqual([])
    expect(diagnostics.unknownReferences).toEqual([])
  })
})
