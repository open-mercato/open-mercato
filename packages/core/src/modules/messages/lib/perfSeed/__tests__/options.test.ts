import path from 'node:path'
import { parseSeedPerfOptions, SEED_PERF_USAGE } from '../options'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

describe('messages perfSeed options', () => {
  it('parses required scope and tier flags with defaults and optional --owners-file', () => {
    const now = new Date('2026-11-26T12:00:00.000Z')
    const cwd = '/workspace/app'
    const parsed = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS'],
      now,
      cwd,
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    expect(parsed.options).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      tier: 'XS',
      profile: 'perf-v1',
      seed: 42,
      anchor: '2026-11-26',
      anchorProvided: false,
      ownersFile: null,
      batch: 1000,
      resume: false,
      outDir: path.resolve(cwd, '.mercato/perf-seed/messages/XS'),
      dryRun: false,
      scale: 1,
      allowNonEmpty: false,
      linkExisting: false,
    })
  })

  it('supports explicit flags, aliases, and rejects invalid inputs', () => {
    const parsed = parseSeedPerfOptions(
      [
        '--tenantId',
        TENANT_ID.toUpperCase(),
        '--organizationId',
        ORG_ID.toUpperCase(),
        '--tier',
        'S',
        '--scale',
        '0.1',
        '--batch',
        '25',
        '--seed',
        '77',
        '--anchor',
        '2026-10-15',
        '--owners-file',
        'owners.json',
        '--out-dir',
        'tmp/out',
        '--resume',
        '--allow-non-empty',
        '--dry-run',
      ],
      new Date('2026-11-26T00:00:00.000Z'),
      '/workspace',
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.options.tenantId).toBe(TENANT_ID)
      expect(parsed.options.organizationId).toBe(ORG_ID)
      expect(parsed.options.scale).toBe(0.1)
      expect(parsed.options.batch).toBe(25)
      expect(parsed.options.seed).toBe(77)
      expect(parsed.options.anchorProvided).toBe(true)
      expect(parsed.options.ownersFile).toBe(path.resolve('/workspace', 'owners.json'))
      expect(parsed.options.outDir).toBe(path.resolve('/workspace', 'tmp/out'))
      expect(parsed.options.resume).toBe(true)
      expect(parsed.options.allowNonEmpty).toBe(true)
      expect(parsed.options.dryRun).toBe(true)
    }

    const badTier = parseSeedPerfOptions(['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XXL'])
    expect(badTier.ok).toBe(false)

    const badProfile = parseSeedPerfOptions([
      '--tenant',
      TENANT_ID,
      '--org',
      ORG_ID,
      '--tier',
      'XS',
      '--profile',
      'unknown',
    ])
    expect(badProfile.ok).toBe(false)

    const unsupportedLinkExisting = parseSeedPerfOptions([
      '--tenant',
      TENANT_ID,
      '--org',
      ORG_ID,
      '--tier',
      'XS',
      '--link-existing',
    ])
    expect(unsupportedLinkExisting.ok).toBe(false)
    if (!unsupportedLinkExisting.ok) {
      expect(unsupportedLinkExisting.message).toMatch(/--link-existing/i)
    }

    expect(SEED_PERF_USAGE).toContain('Usage: mercato messages seed-perf')
    expect(SEED_PERF_USAGE).toContain('--dry-run')
    expect(SEED_PERF_USAGE).not.toContain('--link-existing')
  })
})
