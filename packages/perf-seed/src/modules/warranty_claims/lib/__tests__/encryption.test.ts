import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createRowEncryptor, type TableSchemaInfo } from '@open-mercato/shared/lib/perfSeed'
import defaultEncryptionMaps from '@open-mercato/core/modules/warranty_claims/encryption'
import { buildClaimBatch, buildReferenceBatch, buildRegistrationBatch, idNamespace } from '../generator'
import { createSyntheticUpstreamData } from '../links'
import { PERF_V1_PROFILE } from '../profile'
import { buildPlaceholderRefs } from '../setup'
import { ENCRYPTION_ENTITY_BY_TABLE, type GeneratorContext } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function makeCtx(): GeneratorContext {
  const linked = createSyntheticUpstreamData()
  const ns = idNamespace({ profile: PERF_V1_PROFILE, seed: 42, scope: SCOPE })
  return {
    profile: PERF_V1_PROFILE,
    tier: 'XS',
    seed: 42,
    anchor: new Date('2026-11-26T00:00:00.000Z'),
    scale: 0.05,
    scope: SCOPE,
    primaryClaimCount: 20,
    registrationCount: 8,
    refs: buildPlaceholderRefs(ns, [], linked),
    linked,
  }
}

function makeMockService(
  fieldMap: Record<string, string[]>,
  options: { failKms?: boolean; leavePlaintext?: boolean } = {},
): TenantDataEncryptionService {
  return {
    getEncryptedFieldNames: jest.fn(async (entityId: string) => fieldMap[entityId] ?? []),
    encryptEntityPayload: jest.fn(async (entityId: string, payload: Record<string, unknown>) => {
      if (options.failKms) {
        throw new Error('KMS unreachable')
      }
      const fields = fieldMap[entityId] ?? []
      const result: Record<string, unknown> = { ...payload }
      if (options.leavePlaintext) return result
      for (const field of fields) {
        const val = result[field]
        if (val !== null && val !== undefined && val !== '') {
          result[field] = `iv123:cipher(${String(val)}):tag456:v1`
        }
      }
      return result
    }),
  } as unknown as TenantDataEncryptionService
}

describe('warranty_claims perfSeed encryption & fail-closed KMS behavior', () => {
  const originalEnv = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.TENANT_DATA_ENCRYPTION
    } else {
      process.env.TENANT_DATA_ENCRYPTION = originalEnv
    }
  })

  it('seals all default encrypted columns across warranty_claims entities and JSON-encodes encrypted jsonb columns', async () => {
    const ctx = makeCtx()
    const claimBatch = buildClaimBatch(ctx, 0, ctx.primaryClaimCount)
    const regBatch = buildRegistrationBatch(ctx, 0, ctx.registrationCount)
    const refBatch = buildReferenceBatch(ctx)

    const fieldMap: Record<string, string[]> = {}
    for (const entry of defaultEncryptionMaps) {
      fieldMap[entry.entityId] = entry.fields.map((f) => f.field)
    }
    // Also include a jsonb column (`assessment_payload`) to verify encrypted jsonb serialization
    fieldMap['warranty_claims:warranty_claim_line'] = [
      ...fieldMap['warranty_claims:warranty_claim_line'],
      'assessment_payload',
    ]

    const schema: TableSchemaInfo = {
      columns: new Map(),
      jsonbColumns: new Map([
        ['warranty_claim_lines', new Set(['assessment_payload'])],
        ['warranty_claim_events', new Set(['payload'])],
        ['warranty_claim_vendor_policies', new Set(['claimable_reason_codes'])],
      ]),
      softDeleteTables: new Set([
        'warranty_claims',
        'warranty_claim_lines',
        'warranty_claim_registrations',
        'warranty_claim_vendor_policies',
      ]),
    }

    const encryptor = createRowEncryptor({
      service: makeMockService(fieldMap),
      scope: SCOPE,
      schema,
    })

    const encryptedClaims = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.warranty_claims,
      'warranty_claims',
      claimBatch.rows.warranty_claims,
    )
    expect(encryptedClaims[0].notes).not.toBe(claimBatch.rows.warranty_claims[0].notes)
    expect(String(encryptedClaims[0].contact_email)).toContain(':v1')

    const encryptedLines = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.warranty_claim_lines,
      'warranty_claim_lines',
      claimBatch.rows.warranty_claim_lines,
    )
    const lineWithAssessmentIdx = claimBatch.rows.warranty_claim_lines.findIndex(
      (row) => row.assessment_payload !== null,
    )
    expect(lineWithAssessmentIdx).toBeGreaterThanOrEqual(0)
    const storedJsonb = String(encryptedLines[lineWithAssessmentIdx].assessment_payload)
    // Must be valid JSON-encoded string literal so Postgres jsonb accepts ciphertext
    expect(() => JSON.parse(storedJsonb)).not.toThrow()
    expect(typeof JSON.parse(storedJsonb)).toBe('string')
    expect(String(JSON.parse(storedJsonb))).toContain(':v1')

    const encryptedEvents = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.warranty_claim_events,
      'warranty_claim_events',
      claimBatch.rows.warranty_claim_events,
    )
    expect(String(encryptedEvents[0].body)).toContain(':v1')

    const encryptedRegs = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.warranty_claim_registrations,
      'warranty_claim_registrations',
      regBatch.rows.warranty_claim_registrations,
    )
    expect(String(encryptedRegs[0].notes)).toContain(':v1')

    const encryptedPolicies = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.warranty_claim_vendor_policies,
      'warranty_claim_vendor_policies',
      refBatch.rows.warranty_claim_vendor_policies,
    )
    expect(String(encryptedPolicies[0].contact_email)).toContain(':v1')
  })

  it('fails closed when encryption is enabled and service is missing, KMS throws, or payload stays plaintext', async () => {
    const ctx = makeCtx()
    const claimRows = buildClaimBatch(ctx, 0, 2).rows.warranty_claims

    const missingServiceEncryptor = createRowEncryptor({ service: null, scope: SCOPE })
    await expect(
      missingServiceEncryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE.warranty_claims, 'warranty_claims', claimRows),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/i)

    const kmsErrorEncryptor = createRowEncryptor({
      service: makeMockService({ 'warranty_claims:warranty_claim': ['notes'] }, { failKms: true }),
      scope: SCOPE,
    })
    await expect(
      kmsErrorEncryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE.warranty_claims, 'warranty_claims', claimRows),
    ).rejects.toThrow(/KMS unreachable/)

    const unsealedEncryptor = createRowEncryptor({
      service: makeMockService({ 'warranty_claims:warranty_claim': ['notes'] }, { leavePlaintext: true }),
      scope: SCOPE,
    })
    await expect(
      unsealedEncryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE.warranty_claims, 'warranty_claims', claimRows),
    ).rejects.toThrow(/did not seal warranty_claims\.notes/i)
  })
})
