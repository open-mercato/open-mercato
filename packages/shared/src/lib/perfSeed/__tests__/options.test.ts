import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import {
  booleanFlagSchema,
  formatAnchorDate,
  formatSeedPerfUsage,
  numericOption,
  parseAnchorDate,
  parseSeedPerfOptions,
  readOwnersFile,
} from '../options'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const FIXED_NOW = new Date('2026-12-23T15:30:00.000Z')
const TEST_CWD = '/tmp/perf-seed-test'

describe('perfSeed options', () => {
  const baseConfig = {
    moduleName: 'sales',
    profiles: ['perf-v1', 'perf-v2'] as const,
  }

  it('parses standard flags with defaults and normalizes UUID casing and paths', () => {
    const result = parseSeedPerfOptions(
      ['--tenant', TENANT_ID.toUpperCase(), '--org', ORG_ID.toUpperCase(), '--tier', 'XS'],
      baseConfig,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.options).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      tier: 'XS',
      profile: 'perf-v1',
      seed: 42,
      anchor: '2026-12-23',
      anchorProvided: false,
      ownersFile: null,
      batch: 1000,
      resume: false,
      outDir: path.resolve(TEST_CWD, '.mercato/perf-seed/sales/XS'),
      dryRun: false,
      scale: 1,
      allowNonEmpty: false,
      linkExisting: false,
    })
  })

  it('supports camelCase aliases, explicit boolean tokens, and --link-existing', () => {
    const result = parseSeedPerfOptions(
      [
        '--tenantId', TENANT_ID,
        '--organizationId', ORG_ID,
        '--tier', 'M',
        '--profile', 'perf-v2',
        '--seed', '99',
        '--anchor', '2026-06-15',
        '--batch', '500',
        '--scale', '0.5',
        '--outDir', 'custom-out',
        '--ownersFile', 'owners.json',
        '--resume=true',
        '--dryRun=false',
        '--allowNonEmpty=1',
        '--link-existing',
      ],
      baseConfig,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.options).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      tier: 'M',
      profile: 'perf-v2',
      seed: 99,
      anchor: '2026-06-15',
      anchorProvided: true,
      ownersFile: path.resolve(TEST_CWD, 'owners.json'),
      batch: 500,
      resume: true,
      outDir: path.resolve(TEST_CWD, 'custom-out'),
      dryRun: false,
      scale: 0.5,
      allowNonEmpty: true,
      linkExisting: true,
    })
  })

  it('rejects missing values on numeric flags and invalid boolean tokens', () => {
    const bareSeed = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--seed'],
      baseConfig,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(bareSeed.ok).toBe(false)
    if (!bareSeed.ok) expect(bareSeed.message).toContain('--seed')

    const emptyBatch = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--batch='],
      baseConfig,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(emptyBatch.ok).toBe(false)
    if (!emptyBatch.ok) expect(emptyBatch.message).toContain('--batch')

    const whitespaceSeed = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--seed', '   '],
      baseConfig,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(whitespaceSeed.ok).toBe(false)
    if (!whitespaceSeed.ok) expect(whitespaceSeed.message).toContain('--seed')

    const badFlag = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--link-existing=maybe'],
      baseConfig,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(badFlag.ok).toBe(false)
    if (!badFlag.ok) expect(badFlag.message).toContain('invalid boolean flag value')
  })

  it('rejects impossible calendar dates for --anchor and parseAnchorDate', () => {
    const badDate = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--anchor', '2026-02-31'],
      baseConfig,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(badDate.ok).toBe(false)
    if (!badDate.ok) expect(badDate.message).toContain('invalid calendar date')

    expect(() => parseAnchorDate('2026-02-31')).toThrow(/invalid calendar date/)
    expect(() => parseAnchorDate('not-a-date')).toThrow(/invalid anchor date/)
    expect(formatAnchorDate(parseAnchorDate('2024-02-29'))).toBe('2024-02-29')
    expect(parseAnchorDate('2026-12-23', { utcHour: 12 }).toISOString()).toBe('2026-12-23T12:00:00.000Z')
  })

  it('enforces requireOwnersFile unless --dry-run is set', () => {
    const config = { ...baseConfig, moduleName: 'customers', requireOwnersFile: true }
    const missing = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS'],
      config,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.message).toContain('--owners-file is required')

    const dryRun = parseSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--dry-run'],
      config,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(dryRun.ok).toBe(true)
  })

  it('supports module-specific extraSchema, extraAliases, and formatSeedPerfUsage', () => {
    const config = {
      ...baseConfig,
      extraSchema: z.object({
        'customers-catalog': z.string().min(1).optional(),
        'max-lines': numericOption(z.coerce.number().int().min(1).max(50)).default(10),
        'skip-quotes': booleanFlagSchema,
      }),
      extraAliases: {
        'customers-catalog': ['customersCatalog'],
      },
      extraUsageFlags: ['[--customers-catalog <path>]', '[--skip-quotes]'],
    }

    const result = parseSeedPerfOptions(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'S',
        '--customersCatalog', '/data/customers/catalog.json',
        '--max-lines', '25',
        '--skip-quotes',
      ],
      config,
      { now: FIXED_NOW, cwd: TEST_CWD },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.options['customers-catalog']).toBe('/data/customers/catalog.json')
    expect(result.options['max-lines']).toBe(25)
    expect(result.options['skip-quotes']).toBe(true)

    const usage = formatSeedPerfUsage(config)
    expect(usage).toContain('mercato sales seed-perf')
    expect(usage).toContain('[--link-existing]')
    expect(usage).toContain('[--customers-catalog <path>]')
  })

  it('reads, validates, and deduplicates owners files', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perf-seed-owners-'))
    try {
      const validPath = path.join(tempDir, 'owners.json')
      await fs.writeFile(
        validPath,
        JSON.stringify({
          owners: [
            { userId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', staffMemberId: null },
            { userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
            { userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', staffMemberId: 'staff-1' },
          ],
        }),
        'utf8',
      )
      await expect(readOwnersFile(validPath)).resolves.toEqual([
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      ])

      const invalidPath = path.join(tempDir, 'invalid.json')
      await fs.writeFile(invalidPath, JSON.stringify({ owners: [] }), 'utf8')
      await expect(readOwnersFile(invalidPath)).rejects.toThrow(/invalid owners file/)

      const malformedPath = path.join(tempDir, 'malformed.json')
      await fs.writeFile(malformedPath, '{not-json', 'utf8')
      await expect(readOwnersFile(malformedPath)).rejects.toThrow(/invalid JSON in owners file/)
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })
})
