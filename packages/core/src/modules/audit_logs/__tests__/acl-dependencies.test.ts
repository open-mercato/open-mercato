import { resolveAclDependencyDiagnostics } from '@open-mercato/shared/security/aclDependencies'
import { features } from '../acl'
import { setup } from '../setup'

describe('audit log ACL dependencies', () => {
  it.each([
    { feature: 'audit_logs.view_tenant', missing: ['audit_logs.view_self'] },
    { feature: 'audit_logs.undo_self', missing: ['audit_logs.view_self'] },
    { feature: 'audit_logs.undo_tenant', missing: ['audit_logs.undo_self', 'audit_logs.view_tenant'] },
    { feature: 'audit_logs.redo_self', missing: ['audit_logs.view_self'] },
    { feature: 'audit_logs.redo_tenant', missing: ['audit_logs.redo_self', 'audit_logs.view_tenant'] },
  ])('warns about the missing prerequisites for $feature', ({ feature, missing }) => {
    const diagnostics = resolveAclDependencyDiagnostics([feature], features)

    expect(diagnostics.missingDependencies).toEqual([{ feature, missing }])
    expect(diagnostics.unknownReferences).toEqual([])
  })

  it('resolves every declared dependency against the audit log catalog', () => {
    const grants = features.map((feature) => feature.id)

    expect(resolveAclDependencyDiagnostics(grants, features)).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })

  it.each(['admin', 'employee'])('produces no warnings for the default %s grants', (role) => {
    const grants = setup.defaultRoleFeatures?.[role]
    expect(grants).toBeDefined()

    expect(resolveAclDependencyDiagnostics(grants, features)).toEqual({
      missingDependencies: [],
      orphanedDependents: [],
      unknownReferences: [],
    })
  })
})
