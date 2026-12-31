import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { countScopedRows, selectRowsByIds, type PerfSeedDb } from '@open-mercato/shared/lib/perfSeed'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimRegistration,
  WarrantyTroubleshootingGuide,
  WarrantyVendorPolicy,
} from '@open-mercato/core/modules/warranty_claims/data/entities'
import { CLAIM_STATUSES, CLAIM_TYPES } from '@open-mercato/core/modules/warranty_claims/data/validators'
import { buildCatalog, buildManifest } from '../catalog'
import {
  buildClaimBatch,
  buildReferenceBatch,
  buildRegistrationBatch,
  idNamespace,
  resolvePrimaryClaimCount,
  resolveRegistrationCount,
} from '../generator'
import { createSyntheticUpstreamData } from '../links'
import { PERF_V1_PROFILE } from '../profile'
import { buildPlaceholderRefs, ensurePerfSetup } from '../setup'
import { emptyManifestCounts, type GeneratorContext, type ManifestCounts } from '../types'
import { compareCounts, sampleIndices, verifySeed } from '../verify'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/perfSeed', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/perfSeed')
  return {
    ...actual,
    countScopedRows: jest.fn(),
    selectRowsByIds: jest.fn(),
  }
})

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function makeCtx(scale = 0.1): GeneratorContext {
  const linked = createSyntheticUpstreamData()
  const primaryClaimCount = resolvePrimaryClaimCount(PERF_V1_PROFILE, 'XS', scale)
  const registrationCount = resolveRegistrationCount(PERF_V1_PROFILE, primaryClaimCount)
  const ns = idNamespace({ profile: PERF_V1_PROFILE, seed: 42, scope: SCOPE })
  return {
    profile: PERF_V1_PROFILE,
    tier: 'XS',
    seed: 42,
    anchor: new Date('2026-11-26T00:00:00.000Z'),
    scale,
    scope: SCOPE,
    primaryClaimCount,
    registrationCount,
    refs: buildPlaceholderRefs(ns, [], linked),
    linked,
  }
}

describe('warranty_claims perfSeed catalog, manifest, and verify', () => {
  const originalEnv = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'no'
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.TENANT_DATA_ENCRYPTION
    } else {
      process.env.TENANT_DATA_ENCRYPTION = originalEnv
    }
  })

  it('builds deterministic catalog and manifest with all searchTerms categories and status/type buckets', () => {
    const ctx = makeCtx(0.1)
    const catalog1 = buildCatalog(ctx)
    const catalog2 = buildCatalog(ctx)
    expect(catalog1).toEqual(catalog2)

    expect(catalog1.suite).toBe('warranty_claims')
    expect(catalog1.claims.hot.length).toBeGreaterThan(0)
    expect(catalog1.claims.recent.length).toBeGreaterThan(0)
    for (const status of CLAIM_STATUSES) {
      expect(catalog1.claims.byStatus[status]?.length).toBeGreaterThan(0)
    }
    for (const claimType of CLAIM_TYPES) {
      expect(catalog1.claims.byType[claimType]?.length).toBeGreaterThan(0)
    }
    expect(catalog1.vendorRecoveryClaims.ids.length).toBeGreaterThan(0)
    expect(catalog1.registrations.ids.length).toBe(ctx.registrationCount)
    expect(catalog1.vendorPolicies.ids.length).toBe(PERF_V1_PROFILE.vendorPolicies.length)
    expect(catalog1.troubleshootingGuides.ids.length).toBe(PERF_V1_PROFILE.troubleshootingGuides.length)

    expect(catalog1.searchTerms.unique.length).toBeGreaterThan(0)
    expect(catalog1.searchTerms.prefix.length).toBeGreaterThan(0)
    expect(catalog1.searchTerms.common.length).toBeGreaterThan(0)
    expect(catalog1.searchTerms.noMatch.length).toBeGreaterThan(0)

    const counts: ManifestCounts = {
      ...emptyManifestCounts(),
      claims: 45,
      claimLines: 80,
      claimEvents: 120,
      registrations: 16,
      vendorPolicies: 6,
      troubleshootingGuides: 6,
      slaSignals: 10,
      returnLabelOperations: 8,
      settings: 1,
      sequences: 4,
    }
    const manifest = buildManifest(ctx, counts, {
      startedAt: '2026-11-26T00:00:00.000Z',
      finishedAt: new Date('2026-11-26T00:00:10.000Z'),
    })
    expect(manifest.suite).toBe('warranty_claims')
    expect(manifest.checksum).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.durationMs).toBe(10_000)
    expect(manifest.counts).toEqual(counts)
  })

  it('compares counts accurately and verifies decrypted round-trips + ciphertext at rest', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const ctx = makeCtx(0.01) // 4 primary claims, 3 registrations
    const refBatch = buildReferenceBatch(ctx)
    const regBatch = buildRegistrationBatch(ctx, 0, ctx.registrationCount)
    const claimBatch = buildClaimBatch(ctx, 0, ctx.primaryClaimCount)

    const baseline = emptyManifestCounts()
    const expected: ManifestCounts = {
      claims: claimBatch.rows.warranty_claims.length,
      claimLines: claimBatch.rows.warranty_claim_lines.length,
      claimEvents: claimBatch.rows.warranty_claim_events.length,
      registrations: regBatch.rows.warranty_claim_registrations.length,
      vendorPolicies: refBatch.rows.warranty_claim_vendor_policies.length,
      troubleshootingGuides: refBatch.rows.warranty_claim_troubleshooting_guides.length,
      slaSignals: claimBatch.rows.warranty_claim_sla_signals.length,
      returnLabelOperations: claimBatch.rows.warranty_claim_return_label_operations.length,
      settings: 1,
      sequences: 4,
    }

    expect(compareCounts(expected, baseline, expected).every((c) => c.actual === c.expected)).toBe(true)

    const countByTable: Record<string, number> = {
      warranty_claims: expected.claims,
      warranty_claim_lines: expected.claimLines,
      warranty_claim_events: expected.claimEvents,
      warranty_claim_registrations: expected.registrations,
      warranty_claim_vendor_policies: expected.vendorPolicies,
      warranty_claim_troubleshooting_guides: expected.troubleshootingGuides,
      warranty_claim_sla_signals: expected.slaSignals,
      warranty_claim_return_label_operations: expected.returnLabelOperations,
      warranty_claim_settings: expected.settings,
      warranty_claim_sequences: expected.sequences,
    }
    ;(countScopedRows as jest.Mock).mockImplementation(async (_db: unknown, table: string) => countByTable[table] ?? 0)

    const toCamelObj = (row: Record<string, unknown>) => {
      const out: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(row)) {
        const camel = key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
        out[camel] = value
      }
      return out
    }

    ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === WarrantyClaim) return claimBatch.rows.warranty_claims.map(toCamelObj)
      if (entity === WarrantyClaimLine) return claimBatch.rows.warranty_claim_lines.map(toCamelObj)
      if (entity === WarrantyClaimEvent) return claimBatch.rows.warranty_claim_events.map(toCamelObj)
      if (entity === WarrantyClaimRegistration) return regBatch.rows.warranty_claim_registrations.map(toCamelObj)
      if (entity === WarrantyVendorPolicy) return refBatch.rows.warranty_claim_vendor_policies.map(toCamelObj)
      if (entity === WarrantyTroubleshootingGuide) {
        return refBatch.rows.warranty_claim_troubleshooting_guides.map(toCamelObj)
      }
      return []
    })

    const fakeCipher = encryptWithAesGcm('sealed-value', generateDek()).raw
    ;(selectRowsByIds as jest.Mock).mockImplementation(async (_db: unknown, table: string, _scope: unknown, ids: string[]) =>
      ids.map((id) => ({
        id,
        notes: fakeCipher,
        resolution_summary: fakeCipher,
        contact_email: fakeCipher,
        fault_description: fakeCipher,
        inspection_notes: fakeCipher,
        body: fakeCipher,
      })),
    )

    const mockService = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) => {
        if (entityId === 'warranty_claims:warranty_claim') return ['notes', 'contact_email']
        if (entityId === 'warranty_claims:warranty_claim_line') return ['fault_description']
        return []
      }),
    } as unknown as TenantDataEncryptionService

    const okResult = await verifySeed({
      ctx,
      db: {} as PerfSeedDb,
      em: {} as EntityManager,
      service: mockService,
      expected,
      baseline,
    })
    expect(okResult.ok).toBe(true)
    expect(okResult.failures).toEqual([])
    expect(okResult.checked.counts).toBe(10)
    expect(okResult.checked.rows).toBeGreaterThan(0)

    // Plaintext leak at rest fails verification
    ;(selectRowsByIds as jest.Mock).mockImplementationOnce(async (_db: unknown, _table: string, _scope: unknown, ids: string[]) =>
      ids.map((id) => ({
        id,
        notes: 'plain-unencrypted-note',
        contact_email: 'plain@example.test',
      })),
    )
    const badCipherResult = await verifySeed({
      ctx,
      db: {} as PerfSeedDb,
      em: {} as EntityManager,
      service: mockService,
      expected,
      baseline,
    })
    expect(badCipherResult.ok).toBe(false)
    expect(badCipherResult.failures.some((msg) => msg.includes('without valid ciphertext shape'))).toBe(true)
  })

  it('sampleIndices stratifies across claim cycles on Tiers XS/S/M/L without modulo aliasing', () => {
    for (const total of [400, 4_000, 25_000, 100_000]) {
      const sampled = sampleIndices(total, 50)
      expect(sampled).toHaveLength(50)
      expect(new Set(sampled.map((i) => i % 24)).size).toBe(24)
      expect(new Set(sampled.map((i) => i % 12)).size).toBe(12)
      expect(new Set(sampled.map((i) => i % 10)).size).toBe(10)
      expect(new Set(sampled.map((i) => i % 5)).size).toBe(5)
      expect(new Set(sampled.map((i) => i % 4)).size).toBe(4)
    }
  })

  it('derives linked SKUs and active prefixes dynamically in --link-existing mode and tiny scales', () => {
    const base = makeCtx(0.01) // 4 primary claims -> no vendor_recovery claims
    const linkedCtx: GeneratorContext = {
      ...base,
      linked: {
        mode: 'linked',
        orders: [
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
            orderNumber: 'ORD-LINKED-1',
            customerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            currencyCode: 'USD',
            placedAt: '2026-10-01',
            lines: [
              {
                id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
                orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
                productId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
                variantId: null,
                sku: 'REAL-SKU-100',
                productName: 'Real Linked Widget',
                unitPriceGross: '120.00',
                quantity: '1',
              },
            ],
          },
        ],
        customers: [
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            displayName: 'Linked Buyer',
            primaryEmail: 'buyer@linked.test',
          },
        ],
        customersById: new Map([
          [
            'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            {
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
              displayName: 'Linked Buyer',
              primaryEmail: 'buyer@linked.test',
            },
          ],
        ]),
        pools: [],
        fingerprint: 'fp-linked',
        summaries: {},
      },
    }

    const catalog = buildCatalog(linkedCtx)
    expect(catalog.searchTerms.common).toContain('REAL-SKU-100')
    expect(catalog.searchTerms.common).not.toContain('NDS-DRV-400')
    expect(catalog.searchTerms.prefix).toContain('REAL-SKU')
    expect(catalog.searchTerms.prefix).not.toContain('NDS-DRV')
    if (catalog.vendorRecoveryClaims.ids.length === 0) {
      expect(catalog.searchTerms.prefix).not.toContain('VRC-PERF-0000')
    }
  })

  it('verifySeed accepts PostgreSQL-reordered jsonb keys and rejects null for zero numeric fields', async () => {
    const ctx = makeCtx(0.05)
    const refBatch = buildReferenceBatch(ctx)
    const regBatch = buildRegistrationBatch(ctx, 0, ctx.registrationCount)
    const claimBatch = buildClaimBatch(ctx, 0, ctx.primaryClaimCount)

    const expected: ManifestCounts = {
      ...emptyManifestCounts(),
      settings: 1,
      sequences: 4,
      vendorPolicies: refBatch.rows.warranty_claim_vendor_policies.length,
      troubleshootingGuides: refBatch.rows.warranty_claim_troubleshooting_guides.length,
      registrations: regBatch.rows.warranty_claim_registrations.length,
      claims: claimBatch.rows.warranty_claims.length,
      claimLines: claimBatch.rows.warranty_claim_lines.length,
      claimEvents: claimBatch.rows.warranty_claim_events.length,
      slaSignals: claimBatch.rows.warranty_claim_sla_signals.length,
      returnLabelOperations: claimBatch.rows.warranty_claim_return_label_operations.length,
    }
    const baseline = emptyManifestCounts()
    ;(countScopedRows as jest.Mock).mockImplementation(async (_db: unknown, table: string) => {
      switch (table) {
        case 'warranty_claim_settings': return 1
        case 'warranty_claim_sequences': return 4
        case 'warranty_claim_vendor_policies': return expected.vendorPolicies
        case 'warranty_claim_troubleshooting_guides': return expected.troubleshootingGuides
        case 'warranty_claim_registrations': return expected.registrations
        case 'warranty_claims': return expected.claims
        case 'warranty_claim_lines': return expected.claimLines
        case 'warranty_claim_events': return expected.claimEvents
        case 'warranty_claim_sla_signals': return expected.slaSignals
        case 'warranty_claim_return_label_operations': return expected.returnLabelOperations
        default: return 0
      }
    })

    const reorderJson = (raw: unknown): unknown => {
      if (typeof raw !== 'string') return raw
      const parsed = JSON.parse(raw) as unknown
      const reverseKeys = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(reverseKeys)
        if (value && typeof value === 'object') {
          const entries = Object.entries(value as Record<string, unknown>).reverse()
          return Object.fromEntries(entries.map(([key, val]) => [key, reverseKeys(val)]))
        }
        return value
      }
      return reverseKeys(parsed)
    }

    const toCamelObj = (row: Record<string, unknown>) => {
      const out: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(row)) {
        const camel = key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
        out[camel] = value
      }
      return out
    }

    const setupFindMock = (corruptZeroCreditToNull: boolean) => {
      ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === WarrantyClaim) return claimBatch.rows.warranty_claims.map(toCamelObj)
        if (entity === WarrantyClaimLine) {
          let corrupted = false
          return claimBatch.rows.warranty_claim_lines.map((row) => {
            const camel = toCamelObj(row)
            const isZeroCredit = row.credit_amount === '0' || row.credit_amount === '0.0000'
            if (corruptZeroCreditToNull && !corrupted && isZeroCredit) {
              corrupted = true
              camel.creditAmount = null
            }
            camel.assessmentPayload = reorderJson(row.assessment_payload)
            return camel
          })
        }
        if (entity === WarrantyClaimEvent) return claimBatch.rows.warranty_claim_events.map(toCamelObj)
        if (entity === WarrantyClaimRegistration) return regBatch.rows.warranty_claim_registrations.map(toCamelObj)
        if (entity === WarrantyVendorPolicy) return refBatch.rows.warranty_claim_vendor_policies.map(toCamelObj)
        if (entity === WarrantyTroubleshootingGuide) {
          return refBatch.rows.warranty_claim_troubleshooting_guides.map((row) => ({
            ...toCamelObj(row),
            steps: reorderJson(row.steps),
          }))
        }
        return []
      })
    }

    setupFindMock(false)
    const reorderedResult = await verifySeed({
      ctx,
      db: {} as PerfSeedDb,
      em: {} as EntityManager,
      service: null,
      expected,
      baseline,
    })
    expect(reorderedResult.ok).toBe(true)
    expect(reorderedResult.failures).toEqual([])

    setupFindMock(true)
    const nullZeroResult = await verifySeed({
      ctx,
      db: {} as PerfSeedDb,
      em: {} as EntityManager,
      service: null,
      expected,
      baseline,
    })
    expect(nullZeroResult.ok).toBe(false)
    expect(nullZeroResult.failures.some((msg) => msg.includes('credit_amount'))).toBe(true)
  })

  it('ensurePerfSetup reads DB-generated sequence.id values after em.flush()', async () => {
    const persisted: Array<Record<string, unknown>> = []
    let counter = 0
    const em = {
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => null),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn((entity: Record<string, unknown>) => {
        persisted.push(entity)
      }),
      flush: jest.fn(async () => {
        for (const entity of persisted) {
          if (!entity.id) {
            counter += 1
            entity.id = `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
          }
        }
      }),
    } as unknown as EntityManager

    const result = await ensurePerfSetup(
      em,
      SCOPE,
      ['33333333-3333-4333-8333-333333333333'],
      createSyntheticUpstreamData(),
      new Date('2026-11-26T00:00:00.000Z'),
    )
    expect(result.createdSettings).toBe(1)
    expect(result.createdSequences).toBe(CLAIM_TYPES.length)
    expect(result.refs.settingsId).toMatch(/^00000000-0000-4000-8000-/)
    for (const claimType of CLAIM_TYPES) {
      expect(result.refs.sequenceIds[claimType]).toMatch(/^00000000-0000-4000-8000-/)
    }
  })
})
