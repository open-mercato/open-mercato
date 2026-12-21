import { resolveAclDependencyDiagnostics } from '@open-mercato/shared/security/aclDependencies'
import { features } from '../acl'

describe('Search ACL dependency declarations', () => {
  it.each([
    { feature: 'search.manage', dependency: 'search.view' },
    { feature: 'search.reindex', dependency: 'search.view' },
    { feature: 'search.embeddings.view', dependency: 'search.view' },
    { feature: 'search.embeddings.manage', dependency: 'search.embeddings.view' },
  ])('reports $dependency when only $feature is granted', ({ feature, dependency }) => {
    const diagnostics = resolveAclDependencyDiagnostics([feature], features)

    expect(diagnostics.missingDependencies).toEqual([{ feature, missing: [dependency] }])
    expect(diagnostics.unknownReferences).toEqual([])
  })

  it.each(['search.view', 'search.global'])('keeps %s independent', (feature) => {
    expect(features).toContainEqual(expect.objectContaining({ id: feature }))
    expect(resolveAclDependencyDiagnostics([feature], features)).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })

  it('resolves every prerequisite in the Search catalog', () => {
    const grants = features.map((feature) => feature.id)

    expect(resolveAclDependencyDiagnostics(grants, features)).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })
})
