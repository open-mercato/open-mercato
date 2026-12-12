import { resolveAclDependencyDiagnostics } from '@open-mercato/shared/security/aclDependencies'
import { features } from '../acl'

describe('attachment ACL dependencies', () => {
  it('warns when attachment management is granted without attachment viewing', () => {
    const diagnostics = resolveAclDependencyDiagnostics(['attachments.manage'], features)

    expect(diagnostics.missingDependencies).toEqual([
      { feature: 'attachments.manage', missing: ['attachments.view'] },
    ])
    expect(diagnostics.unknownReferences).toEqual([])
  })

  it.each([
    { description: 'explicit grants', grants: ['attachments.manage', 'attachments.view'] },
    { description: 'the attachment wildcard', grants: ['attachments.*'] },
    { description: 'view-only grants', grants: ['attachments.view'] },
  ])('reports no warnings for $description', ({ grants }) => {
    expect(resolveAclDependencyDiagnostics(grants, features)).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })
})
