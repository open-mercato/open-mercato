import { matchFeature } from '@open-mercato/shared/lib/auth/featureMatch'
import { features as aclFeatures } from '../acl'
import { setup } from '../setup'

// Every concrete feature declared in acl.ts MUST be granted to at least one role
// in setup.ts defaultRoleFeatures (wildcard-aware: `agent_orchestrator.*` and `*`
// satisfy matching concrete features). Guards against the "feature added to
// acl.ts but not defaultRoleFeatures → persona sees nothing" failure mode
// (mvp/05-seed-and-demo.md §Integration Coverage).
describe('agent_orchestrator defaultRoleFeatures ACL coverage', () => {
  const roleGrants = setup.defaultRoleFeatures ?? {}
  const allGranted = Object.values(roleGrants).flatMap((grants) => grants ?? [])

  const isCovered = (featureId: string): boolean =>
    allGranted.some((granted) => matchFeature(featureId, granted))

  it('grants every acl.ts feature to at least one role (wildcard-aware)', () => {
    const uncovered = aclFeatures
      .map((feature) => feature.id)
      .filter((id) => !isCovered(id))
    expect(uncovered).toEqual([])
  })

  it('keeps the wildcard contract for superadmin and admin', () => {
    expect(roleGrants.superadmin).toContain('agent_orchestrator.*')
    expect(roleGrants.admin).toContain('agent_orchestrator.*')
  })

  it('limits operator to the caseload persona (no playground run, no authoring)', () => {
    const operator = roleGrants.operator ?? []
    expect(operator).toContain('agent_orchestrator.proposals.dispose')
    expect(operator).not.toContain('agent_orchestrator.agents.run')
    expect(operator).not.toContain('agent_orchestrator.workflows.author')
  })

  it('limits engineer to playground + authoring (no dispose)', () => {
    const engineer = roleGrants.engineer ?? []
    expect(engineer).toContain('agent_orchestrator.agents.run')
    expect(engineer).toContain('agent_orchestrator.workflows.author')
    expect(engineer).not.toContain('agent_orchestrator.proposals.dispose')
  })
<<<<<<< HEAD
=======

  it('declares trace.view_content depending on trace.view and grants it only via the admin wildcard', () => {
    const feature = aclFeatures.find((entry) => entry.id === 'agent_orchestrator.trace.view_content')
    expect(feature?.dependsOn).toEqual(['agent_orchestrator.trace.view'])
    for (const role of ['employee', 'operator', 'engineer']) {
      expect(roleGrants[role] ?? []).not.toContain('agent_orchestrator.trace.view_content')
    }
    expect(roleGrants.admin).toContain('agent_orchestrator.*')
  })

  it('declares proposals.dispose_override depending on proposals.dispose and grants it only via the admin wildcard', () => {
    const feature = aclFeatures.find((entry) => entry.id === 'agent_orchestrator.proposals.dispose_override')
    expect(feature?.dependsOn).toEqual(['agent_orchestrator.proposals.dispose'])
    for (const role of ['employee', 'operator', 'engineer']) {
      expect(roleGrants[role] ?? []).not.toContain('agent_orchestrator.proposals.dispose_override')
    }
    expect(roleGrants.admin).toContain('agent_orchestrator.*')
    expect(roleGrants.superadmin).toContain('agent_orchestrator.*')
  })
>>>>>>> f6d2a1c3fa (fix(agent_orchestrator): enforce named reviewer assignment when disposing proposals (#13895) (#14239))
})
