import { parseStaffSeedPerfOptions, STAFF_SEED_PERF_USAGE } from '../options'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

describe('staff perfSeed options', () => {
  it('parses valid standalone CLI arguments without requiring --owners-file', () => {
    const result = parseStaffSeedPerfOptions(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.1',
        '--batch', '50',
        '--seed', '7',
        '--anchor', '2026-11-26',
        '--dry-run',
      ],
      { cwd: '/tmp/work' },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.options).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      tier: 'XS',
      profile: 'perf-v1',
      scale: 0.1,
      batch: 50,
      seed: 7,
      anchor: '2026-11-26',
      anchorProvided: true,
      ownersFile: null,
      dryRun: true,
      resume: false,
      allowNonEmpty: false,
    })
  })

  it('rejects invalid calendar dates, unknown profiles, and non-UUID scopes', () => {
    const badDate = parseStaffSeedPerfOptions([
      '--tenant', TENANT_ID,
      '--org', ORG_ID,
      '--tier', 'XS',
      '--anchor', '2026-02-30',
    ])
    expect(badDate.ok).toBe(false)

    const badProfile = parseStaffSeedPerfOptions([
      '--tenant', TENANT_ID,
      '--org', ORG_ID,
      '--tier', 'XS',
      '--profile', 'perf-v99',
    ])
    expect(badProfile.ok).toBe(false)

    const badTenant = parseStaffSeedPerfOptions([
      '--tenant', 'not-a-uuid',
      '--org', ORG_ID,
      '--tier', 'XS',
    ])
    expect(badTenant.ok).toBe(false)

    const unsupportedLinkExisting = parseStaffSeedPerfOptions([
      '--tenant', TENANT_ID,
      '--org', ORG_ID,
      '--tier', 'XS',
      '--link-existing',
    ])
    expect(unsupportedLinkExisting.ok).toBe(false)
    if (!unsupportedLinkExisting.ok) {
      expect(unsupportedLinkExisting.message).toMatch(/--link-existing/i)
    }
  })

  it('exposes formatted staff CLI usage', () => {
    expect(STAFF_SEED_PERF_USAGE).toContain('mercato staff seed-perf')
    expect(STAFF_SEED_PERF_USAGE).toContain('[--owners-file <path>]')
    expect(STAFF_SEED_PERF_USAGE).toContain('--profile perf-v1')
    expect(STAFF_SEED_PERF_USAGE).not.toContain('--link-existing')
  })
})
