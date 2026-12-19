import { addWarrantyMonths } from './warrantyPreview'
import type { WarrantyClaimWarrantyStatus } from '../data/validators'

export type WarrantyCoverageSource =
  | 'explicit_expiry'
  | 'derived_term'
  | 'stored_status'
  | 'missing'

export type WarrantyCoverageFacts = {
  purchaseDate?: Date | string | null
  warrantyMonths?: number | null
  warrantyExpiresAt?: Date | string | null
  warrantyStatus?: WarrantyClaimWarrantyStatus | null
}

export type WarrantyCoverageDecision = {
  status: WarrantyClaimWarrantyStatus
  source: WarrantyCoverageSource
  purchaseDate: Date | null
  warrantyMonths: number | null
  warrantyExpiresAt: Date | null
  storedStatus: WarrantyClaimWarrantyStatus
  evaluatedAt: Date
}

export function assertValidAssessmentDate(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error('[internal] invalid warranty coverage assessment date')
  }
  return new Date(value.getTime())
}

function normalizeValidDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime())
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.length) return null
  const parsed = new Date(trimmed)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function normalizeWarrantyMonths(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null
  return value === 0 ? 0 : value
}

function normalizeStoredStatus(value: WarrantyClaimWarrantyStatus | null | undefined): WarrantyClaimWarrantyStatus {
  if (value === 'in_warranty' || value === 'out_of_warranty' || value === 'unknown') return value
  return 'unknown'
}

/**
 * Pure coverage decision shared by triage suggestions, adjudication, and intake snapshots.
 *
 * Precedence (symmetric date-first so a stale intake snapshot never overrides a known expiry
 * date, and reevaluating the same claim after expiry flips coverage without mutating history):
 * 1. Valid explicit `warrantyExpiresAt`
 * 2. Derived `addWarrantyMonths(purchaseDate, warrantyMonths)` when both are valid
 * 3. Stored `warrantyStatus` (`in_warranty` / `out_of_warranty`) when no expiry can be computed
 * 4. `unknown` when coverage facts are missing
 *
 * Boundary rule: inclusive exact-timestamp comparison (`expiry >= evaluatedAt`), matching
 * `computeWarrantyEntitlementPreview` and `entitlementResolver`.
 */
export function resolveWarrantyCoverageDecision(
  facts: WarrantyCoverageFacts,
  evaluatedAt: Date,
): WarrantyCoverageDecision {
  const assessedAt = assertValidAssessmentDate(evaluatedAt)
  const purchaseDate = normalizeValidDate(facts.purchaseDate)
  const warrantyMonths = normalizeWarrantyMonths(facts.warrantyMonths)
  const explicitExpiry = normalizeValidDate(facts.warrantyExpiresAt)
  const storedStatus = normalizeStoredStatus(facts.warrantyStatus)

  if (explicitExpiry) {
    return {
      status: explicitExpiry.getTime() >= assessedAt.getTime() ? 'in_warranty' : 'out_of_warranty',
      source: 'explicit_expiry',
      purchaseDate,
      warrantyMonths,
      warrantyExpiresAt: explicitExpiry,
      storedStatus,
      evaluatedAt: assessedAt,
    }
  }

  if (purchaseDate && warrantyMonths !== null) {
    const derivedExpiry = addWarrantyMonths(purchaseDate, warrantyMonths)
    if (!Number.isNaN(derivedExpiry.getTime())) {
      return {
        status: derivedExpiry.getTime() >= assessedAt.getTime() ? 'in_warranty' : 'out_of_warranty',
        source: 'derived_term',
        purchaseDate,
        warrantyMonths,
        warrantyExpiresAt: derivedExpiry,
        storedStatus,
        evaluatedAt: assessedAt,
      }
    }
  }

  if (storedStatus === 'in_warranty' || storedStatus === 'out_of_warranty') {
    return {
      status: storedStatus,
      source: 'stored_status',
      purchaseDate,
      warrantyMonths,
      warrantyExpiresAt: null,
      storedStatus,
      evaluatedAt: assessedAt,
    }
  }

  return {
    status: 'unknown',
    source: 'missing',
    purchaseDate,
    warrantyMonths,
    warrantyExpiresAt: null,
    storedStatus,
    evaluatedAt: assessedAt,
  }
}

export function computeWarrantySnapshot(
  facts: WarrantyCoverageFacts,
  evaluatedAt: Date = new Date(),
): { warrantyExpiresAt: Date | null; warrantyStatus: WarrantyClaimWarrantyStatus } {
  const decision = resolveWarrantyCoverageDecision(facts, evaluatedAt)
  return {
    warrantyExpiresAt: decision.warrantyExpiresAt,
    warrantyStatus: decision.status,
  }
}
