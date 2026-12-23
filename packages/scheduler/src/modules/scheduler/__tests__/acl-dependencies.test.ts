import { resolveAclDependencyDiagnostics } from '@open-mercato/shared/security/aclDependencies'
import { features } from '../acl'

describe('scheduler ACL dependencies', () => {
  it('resolves every dependency when all scheduler features are granted', () => {
    const granted = features.map((feature) => feature.id)

    expect(resolveAclDependencyDiagnostics(granted, features)).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })

  it.each(['scheduler.jobs.manage', 'scheduler.jobs.trigger'])(
    'reports the missing view grant for %s',
    (feature) => {
      const { missingDependencies } = resolveAclDependencyDiagnostics([feature], features)

      expect(missingDependencies).toEqual([{ feature, missing: ['scheduler.jobs.view'] }])
    },
  )

  it('requires no other grant for viewing schedules', () => {
    const diagnostics = resolveAclDependencyDiagnostics(['scheduler.jobs.view'], features)

    expect(diagnostics).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })

  it('satisfies scheduler dependencies when the module wildcard is granted', () => {
    const diagnostics = resolveAclDependencyDiagnostics(['scheduler.*'], features)

    expect(diagnostics).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })
})
