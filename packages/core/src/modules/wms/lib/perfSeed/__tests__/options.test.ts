import path from 'node:path'
import { parseWmsSeedPerfOptions, WMS_SEED_PERF_USAGE } from '../options'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

describe('wms perfSeed options', () => {
  const fixedNow = new Date('2026-12-23T12:00:00Z')
  const cwd = '/tmp/wms-perf-test'

  it('parses minimal required options with defaults', () => {
    const result = parseWmsSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS'],
      fixedNow,
      cwd,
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
      outDir: path.resolve(cwd, '.mercato/perf-seed/wms/XS'),
      dryRun: false,
      scale: 1,
      allowNonEmpty: false,
      linkExisting: false,
      catalogCatalog: null,
      salesCatalog: null,
      customersCatalog: null,
    })
  })

  it('parses --link-existing with upstream catalog files and resolves paths', () => {
    const result = parseWmsSeedPerfOptions(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'S',
        '--seed', '99',
        '--anchor', '2026-11-15',
        '--batch', '500',
        '--scale', '0.5',
        '--allow-non-empty',
        '--resume',
        '--link-existing',
        '--catalog-catalog', 'out/catalog/catalog.json',
        '--sales-catalog', 'out/sales/catalog.json',
        '--customers-catalog', 'out/customers/catalog.json',
      ],
      fixedNow,
      cwd,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.options.linkExisting).toBe(true)
    expect(result.options.anchorProvided).toBe(true)
    expect(result.options.catalogCatalog).toBe(path.resolve(cwd, 'out/catalog/catalog.json'))
    expect(result.options.salesCatalog).toBe(path.resolve(cwd, 'out/sales/catalog.json'))
    expect(result.options.customersCatalog).toBe(path.resolve(cwd, 'out/customers/catalog.json'))
  })

  it('rejects upstream catalog flags without --link-existing', () => {
    for (const flag of ['--catalog-catalog', '--sales-catalog', '--customers-catalog']) {
      const result = parseWmsSeedPerfOptions(
        ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', flag, 'upstream.json'],
        fixedNow,
        cwd,
      )
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.message).toContain('--link-existing')
      }
    }
  })

  it('rejects out-of-range batch, scale, invalid tier, and invalid calendar anchor', () => {
    const badBatch = parseWmsSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--batch', '25000'],
      fixedNow,
      cwd,
    )
    expect(badBatch.ok).toBe(false)

    const badScale = parseWmsSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0'],
      fixedNow,
      cwd,
    )
    expect(badScale.ok).toBe(false)

    const badAnchor = parseWmsSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--anchor', '2026-02-30'],
      fixedNow,
      cwd,
    )
    expect(badAnchor.ok).toBe(false)

    const badTier = parseWmsSeedPerfOptions(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XXL'],
      fixedNow,
      cwd,
    )
    expect(badTier.ok).toBe(false)
  })

  it('includes WMS extra catalog flags in usage string', () => {
    expect(WMS_SEED_PERF_USAGE).toContain('mercato wms seed-perf')
    expect(WMS_SEED_PERF_USAGE).toContain('--link-existing')
    expect(WMS_SEED_PERF_USAGE).toContain('--catalog-catalog')
    expect(WMS_SEED_PERF_USAGE).toContain('--sales-catalog')
    expect(WMS_SEED_PERF_USAGE).toContain('--customers-catalog')
  })
})
