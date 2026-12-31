import { restoreMoney } from '@open-mercato/shared/lib/money'
import {
  CLAIM_CHANNELS,
  CLAIM_CONDITION_GRADES,
  CLAIM_DISPOSITIONS,
  CLAIM_PRIORITIES,
  CLAIM_QUARANTINE_STATUSES,
  CLAIM_STATUSES,
  CLAIM_TYPES,
  CLAIM_WARRANTY_STATUSES,
  REGISTRATION_COVERAGE_TYPES,
  REGISTRATION_SOURCES,
  type WarrantyClaimConditionGrade,
  type WarrantyClaimLineStatus,
  type WarrantyClaimType,
} from '@open-mercato/core/modules/warranty_claims/data/validators'
import {
  assertDispositionAllowedForType,
  claimTypeAllowsLineFinancialAdjustments,
} from '@open-mercato/core/modules/warranty_claims/lib/claimTypeConfig'
import { assertDispositionAllowedForGrade } from '@open-mercato/core/modules/warranty_claims/lib/grading'
import { canResolveWithLineStatuses, computeHeaderRollups } from '@open-mercato/core/modules/warranty_claims/lib/stateMachine'
import { parseGuideSteps } from '@open-mercato/core/modules/warranty_claims/lib/troubleshooting'
import { findVendorRecoveryMatches } from '@open-mercato/core/modules/warranty_claims/lib/vendorPolicyRecovery'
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
import { buildPlaceholderRefs } from '../setup'
import type { GeneratorContext } from '../types'

const SCOPE_A = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const SCOPE_B = {
  tenantId: '33333333-3333-4333-8333-333333333333',
  organizationId: '44444444-4444-4444-8444-444444444444',
}
const OWNERS = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
]

function makeCtx(overrides: Partial<GeneratorContext> = {}): GeneratorContext {
  const scope = overrides.scope ?? SCOPE_A
  const tier = overrides.tier ?? 'XS'
  const scale = overrides.scale ?? 0.1
  const seed = overrides.seed ?? 42
  const linked = overrides.linked ?? createSyntheticUpstreamData()
  const primaryClaimCount = overrides.primaryClaimCount ?? resolvePrimaryClaimCount(PERF_V1_PROFILE, tier, scale)
  const registrationCount = overrides.registrationCount ?? resolveRegistrationCount(PERF_V1_PROFILE, primaryClaimCount)
  const ns = idNamespace({ profile: PERF_V1_PROFILE, seed, scope })
  const refs = overrides.refs ?? buildPlaceholderRefs(ns, OWNERS, linked)
  return {
    profile: PERF_V1_PROFILE,
    tier,
    seed,
    anchor: overrides.anchor ?? new Date('2026-11-26T00:00:00.000Z'),
    scale,
    scope,
    primaryClaimCount,
    registrationCount,
    refs,
    linked,
  }
}

describe('warranty_claims perfSeed generator', () => {
  it('uses resolved zero- and three-decimal linked currencies instead of profile precision', () => {
    for (const [currencyCode, decimalPlaces] of [['JPY', 0], ['KWD', 3]] as const) {
      const currency = restoreMoney({ amount: '0', currencyCode, currencyDecimalPlaces: decimalPlaces }).currency
      const ctx = makeCtx()
      ctx.currencies = new Map([[currencyCode, currency]])
      ctx.linked = {
        ...ctx.linked,
        mode: 'linked',
        orders: [0, 1].map((index) => ({
          id: `00000000-0000-4000-8000-00000000000${index}`,
          orderNumber: `Linked-${index}`,
          customerId: null,
          currencyCode,
          placedAt: null,
          lines: [{
            id: `00000000-0000-4000-8000-00000000001${index}`,
            orderId: `00000000-0000-4000-8000-00000000000${index}`,
            productId: null,
            variantId: null,
            sku: null,
            productName: null,
            unitPriceGross: '1.234',
            quantity: '1',
          }],
        })),
      }
      const batch = buildClaimBatch(ctx, 0, 2)
      const credits = batch.rows.warranty_claim_lines.map((row) => String(row.credit_amount))
      if (currencyCode === 'KWD') expect(credits).toContain('1.234')
      if (currencyCode === 'JPY') expect(credits.every((amount) => Number.isInteger(Number(amount)))).toBe(true)
    }
  })

  it('does not bind linked order lines with zero or fractional available quantities', () => {
    for (const quantity of ['0', '0.5']) {
      const ctx = makeCtx()
      ctx.linked = {
        ...ctx.linked,
        mode: 'linked',
        orders: [{
          id: '00000000-0000-4000-8000-000000000001',
          orderNumber: 'Linked',
          customerId: null,
          currencyCode: 'USD',
          placedAt: null,
          lines: [{
            id: '00000000-0000-4000-8000-000000000002',
            orderId: '00000000-0000-4000-8000-000000000001',
            productId: null,
            variantId: null,
            sku: null,
            productName: null,
            unitPriceGross: '1',
            quantity,
          }],
        }],
      }
      const batch = buildClaimBatch(ctx, 0, 1)
      expect(batch.rows.warranty_claim_lines.every((row) => row.order_line_id == null)).toBe(true)
    }
  })

  it('is strictly deterministic for identical inputs and tenant-isolates globally unique columns', () => {
    const ctxA1 = makeCtx({ scope: SCOPE_A, scale: 0.1 })
    const ctxA2 = makeCtx({ scope: SCOPE_A, scale: 0.1 })
    const ctxB = makeCtx({ scope: SCOPE_B, scale: 0.1 })

    const batchA1 = buildClaimBatch(ctxA1, 0, ctxA1.primaryClaimCount)
    const batchA2 = buildClaimBatch(ctxA2, 0, ctxA2.primaryClaimCount)
    const batchB = buildClaimBatch(ctxB, 0, ctxB.primaryClaimCount)

    expect(batchA1).toEqual(batchA2)
    expect(buildReferenceBatch(ctxA1)).toEqual(buildReferenceBatch(ctxA2))
    expect(buildRegistrationBatch(ctxA1, 0, ctxA1.registrationCount)).toEqual(
      buildRegistrationBatch(ctxA2, 0, ctxA2.registrationCount),
    )

    // Tenant+org UUIDv5 derivation guarantees distinct IDs and globally unique tokens across scopes
    const extRefsA = new Set(batchA1.rows.warranty_claims.map((r) => r.external_ref).filter(Boolean))
    const extRefsB = new Set(batchB.rows.warranty_claims.map((r) => r.external_ref).filter(Boolean))
    expect(extRefsA.size).toBeGreaterThan(0)
    for (const ref of extRefsA) expect(extRefsB.has(ref)).toBe(false)

    const msgRefsA = new Set(batchA1.rows.warranty_claims.map((r) => r.intake_message_ref).filter(Boolean))
    const msgRefsB = new Set(batchB.rows.warranty_claims.map((r) => r.intake_message_ref).filter(Boolean))
    expect(msgRefsA.size).toBeGreaterThan(0)
    for (const ref of msgRefsA) expect(msgRefsB.has(ref)).toBe(false)

    const opKeysA = new Set(batchA1.rows.warranty_claim_return_label_operations.map((r) => r.idempotency_key))
    const opKeysB = new Set(batchB.rows.warranty_claim_return_label_operations.map((r) => r.idempotency_key))
    expect(opKeysA.size).toBeGreaterThan(0)
    for (const key of opKeysA) expect(opKeysB.has(key)).toBe(false)
  })

  it('interleaves distributions so --tier XS --scale 0.1 covers every required state and invariant', () => {
    const ctx = makeCtx({ tier: 'XS', scale: 0.1 })
    expect(ctx.primaryClaimCount).toBe(40)

    const refBatch = buildReferenceBatch(ctx)
    const regBatch = buildRegistrationBatch(ctx, 0, ctx.registrationCount)
    const claimBatch = buildClaimBatch(ctx, 0, ctx.primaryClaimCount)

    const claims = claimBatch.rows.warranty_claims
    const lines = claimBatch.rows.warranty_claim_lines
    const events = claimBatch.rows.warranty_claim_events
    const slaSignals = claimBatch.rows.warranty_claim_sla_signals
    const rlOps = claimBatch.rows.warranty_claim_return_label_operations
    const regs = regBatch.rows.warranty_claim_registrations
    const guides = refBatch.rows.warranty_claim_troubleshooting_guides

    // Every enum value represented at small scale
    expect(new Set(claims.map((r) => r.status))).toEqual(new Set(CLAIM_STATUSES))
    expect(new Set(claims.map((r) => r.claim_type))).toEqual(new Set(CLAIM_TYPES))
    expect(new Set(claims.map((r) => r.priority))).toEqual(new Set(CLAIM_PRIORITIES))
    expect(new Set(claims.map((r) => r.channel))).toEqual(new Set(CLAIM_CHANNELS))
    expect(new Set(lines.map((r) => r.warranty_status))).toEqual(new Set(CLAIM_WARRANTY_STATUSES))
    expect(new Set(lines.map((r) => r.condition_grade).filter(Boolean))).toEqual(new Set(CLAIM_CONDITION_GRADES))
    expect(new Set(lines.map((r) => r.quarantine_status))).toEqual(new Set(CLAIM_QUARANTINE_STATUSES))
    expect(new Set(lines.map((r) => r.disposition).filter(Boolean))).toEqual(new Set(CLAIM_DISPOSITIONS))
    expect(new Set(regs.map((r) => r.coverage_type))).toEqual(new Set(REGISTRATION_COVERAGE_TYPES))
    expect(new Set(regs.map((r) => r.source))).toEqual(new Set(REGISTRATION_SOURCES))
    expect(new Set(slaSignals.map((r) => r.event_id))).toEqual(
      new Set(['warranty_claims.claim.sla_at_risk', 'warranty_claims.claim.sla_breached']),
    )
    expect(rlOps.length).toBeGreaterThan(0)
    expect(events.length).toBeGreaterThan(claims.length)

    // Troubleshooting guides pass real parseGuideSteps validation
    for (const guide of guides) {
      expect(parseGuideSteps(JSON.parse(String(guide.steps)))).not.toBeNull()
    }

    // Domain constraints per line & claim
    const claimById = new Map(claims.map((c) => [String(c.id), c]))
    const linesByClaim = new Map<string, typeof lines>()
    for (const line of lines) {
      const claimId = String(line.claim_id)
      const list = linesByClaim.get(claimId) ?? []
      list.push(line)
      linesByClaim.set(claimId, list)

      const claim = claimById.get(claimId)!
      const claimType = String(claim.claim_type) as WarrantyClaimType
      const grade = (line.condition_grade ?? null) as WarrantyClaimConditionGrade | null
      const disposition = (line.disposition ?? null) as string | null

      expect(() => assertDispositionAllowedForType(claimType, disposition)).not.toThrow()
      expect(() => assertDispositionAllowedForGrade(grade, disposition)).not.toThrow()

      const qtyClaimed = Number(line.qty_claimed)
      if (line.qty_approved !== null) expect(Number(line.qty_approved)).toBeLessThanOrEqual(qtyClaimed)
      if (line.qty_received !== null) expect(Number(line.qty_received)).toBeLessThanOrEqual(qtyClaimed)

      if (!claimTypeAllowsLineFinancialAdjustments(claimType)) {
        expect(line.restocking_fee).toBeNull()
        expect(line.core_charge_amount).toBeNull()
        expect(line.core_credit_amount).toBeNull()
      }
    }

    // Resolved / closed claims satisfy canResolveWithLineStatuses
    for (const claim of claims) {
      if (claim.status === 'resolved' || claim.status === 'closed') {
        const claimLines = linesByClaim.get(String(claim.id)) ?? []
        expect(
          canResolveWithLineStatuses(
            claimLines.map((l) => ({ line_status: l.line_status as WarrantyClaimLineStatus })),
          ),
        ).toBe(true)
      }
    }

    // Partial unique index on active return_label_operations (at most 1 reserved/reconciling per claim)
    const activeRlClaims = new Set<string>()
    for (const op of rlOps) {
      if (op.status === 'reserved' || op.status === 'reconciling') {
        const cid = String(op.claim_id)
        expect(activeRlClaims.has(cid)).toBe(false)
        activeRlClaims.add(cid)
      }
    }
    expect(activeRlClaims.size).toBeGreaterThan(0)
    expect(new Set(rlOps.map((op) => op.status))).toEqual(new Set(['reserved', 'completed', 'not_configured']))
    expect(new Set(claims.map((c) => c.escalation_level))).toEqual(new Set([0, 1, 2]))
  })

  it('maintains exact Money calculation parity with computeHeaderRollups and vendorPolicyRecovery including zero-amount edge cases', () => {
    const ctx = makeCtx({ tier: 'XS', scale: 0.1 })
    const claimBatch = buildClaimBatch(ctx, 0, ctx.primaryClaimCount)
    const claims = claimBatch.rows.warranty_claims
    const lines = claimBatch.rows.warranty_claim_lines

    const linesByClaim = new Map<string, typeof lines>()
    for (const line of lines) {
      const claimId = String(line.claim_id)
      const list = linesByClaim.get(claimId) ?? []
      list.push(line)
      linesByClaim.set(claimId, list)
    }

    // 1. Header rollup parity for EVERY claim (primary + vendor_recovery)
    for (const claim of claims) {
      const claimLines = linesByClaim.get(String(claim.id)) ?? []
      const expected = computeHeaderRollups(
        claimLines.map((line) => ({
          credit_amount: line.credit_amount as string | null,
          restocking_fee: line.restocking_fee as string | null,
          core_credit_amount: line.core_credit_amount as string | null,
          line_status: line.line_status as WarrantyClaimLineStatus,
        })),
        { claimType: String(claim.claim_type) },
      )
      expect(claim.total_claimed_amount).toBe(expected.totalClaimedAmountExact)
      expect(claim.total_approved_amount).toBe(expected.totalApprovedAmountExact)
    }

    // 2. Vendor recovery reconciliation parity on every source warranty claim
    const recoveryBySourceId = new Map<string, typeof claims>()
    for (const claim of claims) {
      if (claim.claim_type === 'vendor_recovery' && claim.source_claim_id) {
        const srcId = String(claim.source_claim_id)
        const list = recoveryBySourceId.get(srcId) ?? []
        list.push(claim)
        recoveryBySourceId.set(srcId, list)
      }
    }
    expect(recoveryBySourceId.size).toBeGreaterThan(0)

    const policyInputs = PERF_V1_PROFILE.vendorPolicies.map((spec, idx) => ({
      id: `policy-${idx}`,
      vendorName: spec.vendorName,
      vendorRef: spec.vendorRef,
      claimableReasonCodes: spec.claimableReasonCodes,
      recoveryRatePct: spec.recoveryRatePct,
      autoGenerateRecovery: spec.autoGenerateRecovery,
      isActive: spec.isActive,
    }))

    let checkedRecoveryParity = 0
    for (const [sourceClaimId, recoveryClaims] of recoveryBySourceId.entries()) {
      const sourceClaim = claims.find((c) => c.id === sourceClaimId)!
      const resolvedRecoveryChildren = recoveryClaims.filter(
        (child) => child.status === 'resolved' || (child.status === 'closed' && child.resolved_at != null),
      )
      const resolvedChildLines = resolvedRecoveryChildren.flatMap((child) => linesByClaim.get(String(child.id)) ?? [])
      const expectedRecovered = computeHeaderRollups(
        resolvedChildLines.map((line) => ({
          credit_amount: line.credit_amount as string | null,
          line_status: line.line_status as WarrantyClaimLineStatus,
        })),
        { claimType: 'vendor_recovery' },
      )
      expect(sourceClaim.total_recovered_amount).toBe(expectedRecovered.totalApprovedAmountExact)

      // Also verify recovery line amounts match findVendorRecoveryMatches estimatedRecovery
      const sourceLines = (linesByClaim.get(sourceClaimId) ?? []).map((line) => ({
        id: String(line.id),
        vendorName: line.vendor_name as string | null,
        lineStatus: line.line_status as WarrantyClaimLineStatus,
        vendorClaimLineId: null, // simulate pre-recovery match
        faultCode: line.fault_code as string | null,
        creditAmount: line.credit_amount as string | null,
      }))
      const matches = findVendorRecoveryMatches({
        claim: {
          id: sourceClaimId,
          claimType: String(sourceClaim.claim_type),
          status: String(sourceClaim.status),
          reasonCode: sourceClaim.reason_code as string | null,
          vendorName: sourceClaim.vendor_name as string | null,
        },
        lines: sourceLines,
        policies: policyInputs,
        requireWarrantyResolved: true,
        currencyDecimalPlaces: 2,
      })
      const recoveryLines = recoveryClaims.flatMap((child) => linesByClaim.get(String(child.id)) ?? [])
      expect(matches.length).toBe(recoveryLines.length)
      for (let i = 0; i < matches.length; i += 1) {
        expect(Number(recoveryLines[i].credit_amount).toFixed(2)).toBe(matches[i].estimatedRecovery)
        checkedRecoveryParity += 1
      }
    }
    expect(checkedRecoveryParity).toBeGreaterThan(0)

    // 3. Explicit zero-amount edge cases present
    expect(lines.some((line) => line.credit_amount === '0')).toBe(true)
    expect(
      lines.some(
        (line) =>
          line.restocking_fee !== null
          && Number(line.restocking_fee) > Number(line.credit_amount),
      ),
    ).toBe(true)
    expect(claims.some((claim) => claim.total_approved_amount === '0')).toBe(true)
    expect(claims.some((claim) => claim.total_recovered_amount === '0')).toBe(true)
    expect(claims.some((claim) => Number(claim.total_recovered_amount) > 0)).toBe(true)
  })
})
