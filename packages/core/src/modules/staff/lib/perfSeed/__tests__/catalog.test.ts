import { createSeedNamespace, parseAnchorDate } from '@open-mercato/shared/lib/perfSeed'
import { buildStaffCatalog, buildStaffManifest } from '../catalog'
import { planTeamMember } from '../generator'
import { resolveScaledCounts, STAFF_PERF_PROFILE_V1, STAFF_PERF_SUITE } from '../profile'
import { buildStaffSetupBundle, defaultStaffSeedDictionaries } from '../setup'
import { emptyStaffManifestCounts, type StaffGeneratorContext } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function makeContext(scale = 0.2): StaffGeneratorContext {
  const anchor = parseAnchorDate('2026-11-26')
  const namespace = createSeedNamespace({
    suite: STAFF_PERF_SUITE,
    profile: STAFF_PERF_PROFILE_V1.id,
    seed: 42,
    scope: SCOPE,
  })
  const scaled = resolveScaledCounts(STAFF_PERF_PROFILE_V1, 'XS', scale)
  const setup = buildStaffSetupBundle({
    profile: STAFF_PERF_PROFILE_V1,
    tier: 'XS',
    scope: SCOPE,
    namespace,
    anchor,
    teamCount: scaled.teamCount,
    projectCount: scaled.projectCount,
    owners: ['55555555-5555-4555-8555-555555555555'],
    dictionaries: defaultStaffSeedDictionaries(),
  })
  return {
    profile: STAFF_PERF_PROFILE_V1,
    tier: 'XS',
    seed: 42,
    anchor,
    scale,
    scope: SCOPE,
    namespace,
    ...scaled,
    refs: setup.refs,
  }
}

describe('staff perfSeed catalog and manifest', () => {
  it('builds a deterministic manifest with SHA-256 checksum and timing metadata', () => {
    const ctx = makeContext()
    const counts = {
      ...emptyStaffManifestCounts(),
      staff_team_members: ctx.memberCount,
      staff_time_projects: ctx.projectCount,
    }
    const timing = {
      startedAt: '2026-11-26T10:00:00.000Z',
      finishedAt: new Date('2026-11-26T10:00:05.000Z'),
    }

    const first = buildStaffManifest(ctx, counts, timing)
    const second = buildStaffManifest(ctx, counts, timing)

    expect(first).toEqual(second)
    expect(first.version).toBe(1)
    expect(first.suite).toBe('staff')
    expect(first.profile).toBe('perf-v1')
    expect(first.checksum).toMatch(/^[0-9a-f]{64}$/)
    expect(first.durationMs).toBe(5000)
  })

  it('builds catalog buckets and accurate searchTerms (unique, prefix, common, noMatch)', () => {
    const ctx = makeContext(0.5)
    const catalog = buildStaffCatalog(ctx)

    expect(catalog.version).toBe(1)
    expect(catalog.suite).toBe('staff')
    expect(catalog.projects.byStatus.active.length).toBeGreaterThan(0)
    expect(catalog.projects.byStatus.on_hold.length).toBeGreaterThan(0)
    expect(catalog.projects.byStatus.completed.length).toBeGreaterThan(0)
    expect(catalog.leaveRequests.byStatus.pending.length).toBeGreaterThan(0)
    expect(catalog.leaveRequests.byStatus.approved.length).toBeGreaterThan(0)
    expect(catalog.leaveRequests.byStatus.rejected.length).toBeGreaterThan(0)
    expect(catalog.tasks.bySource.internal.length).toBeGreaterThan(0)
    expect(catalog.tasks.bySource.portal.length).toBeGreaterThan(0)
    expect(catalog.supportTickets.all.length).toBeGreaterThan(0)
    expect(catalog.timeEntries.billable.length).toBeGreaterThan(0)
    expect(catalog.timeEntries.nonBillable.length).toBeGreaterThan(0)
    expect(catalog.timeEntries.locked.length).toBeGreaterThan(0)
    expect(catalog.timeReports.byStatus.draft.length).toBeGreaterThan(0)
    expect(catalog.timeReports.byStatus.closed.length).toBeGreaterThan(0)

    expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.unique.every((term) => term.expected === 1)).toBe(true)
    expect(catalog.searchTerms.noMatch.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.noMatch.every((term) => term.expected === 0)).toBe(true)
    expect(catalog.searchTerms.common.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.prefix.length).toBeGreaterThan(0)

    const allDisplayNames = Array.from({ length: ctx.memberCount }, (_, idx) => planTeamMember(ctx, idx).displayName)
    for (const uniqueTerm of catalog.searchTerms.unique) {
      const matches = allDisplayNames.filter((name) => name.includes(uniqueTerm.term))
      expect(matches).toHaveLength(1)
    }
    for (const noMatchTerm of catalog.searchTerms.noMatch) {
      const matches = allDisplayNames.filter((name) => name.toLowerCase().includes(noMatchTerm.term.toLowerCase()))
      expect(matches).toHaveLength(0)
    }
  })

  it('populates every support ticket category bucket at --tier XS --scale 0.1', () => {
    const ctx = makeContext(0.1)
    const catalog = buildStaffCatalog(ctx)
    expect(catalog.supportTickets.all.length).toBeGreaterThanOrEqual(4)
    for (const category of ctx.refs.dictionaries.supportCategories) {
      expect(catalog.supportTickets.byCategory[category.value]?.length).toBeGreaterThan(0)
    }
  })
})
