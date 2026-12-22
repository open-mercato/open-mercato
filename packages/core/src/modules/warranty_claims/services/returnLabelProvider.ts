import type { WarrantyClaim, WarrantyClaimLine } from '../data/entities'
import { tryResolve } from '../lib/tryResolve'

export type WarrantyReturnLabelResult =
  | { status: 'created'; labelUrl: string; trackingNumber: string; carrier: string; externalId?: string }
  | { status: 'notConfigured' }

export type WarrantyReturnLabelLookupResult =
  | WarrantyReturnLabelResult
  | { status: 'notFound' }

export type WarrantyReturnLabelCreateInput = {
  claim: WarrantyClaim
  lines: WarrantyClaimLine[]
  /**
   * Stable per-operation key reserved durably before calling the provider.
   * Capable providers MUST deduplicate concurrent and retried calls by this key
   * and fail if reused with different logical inputs.
   */
  idempotencyKey?: string
  /**
   * Durable `warranty_claim_return_label_operations.id` owning this attempt.
   */
  operationId?: string
}

export interface WarrantyReturnLabelProvider {
  /**
   * Explicitly declares that `createReturnLabel` enforces idempotent
   * deduplication by `input.idempotencyKey`. Providers that omit this or set
   * it to `false` are treated as non-idempotent: their initial call runs under
   * a committed single-active-operation reservation, and ambiguous outcomes are
   * held in `reconciling` instead of being blindly replayed.
   */
  readonly supportsIdempotency?: boolean
  createReturnLabel(
    input: WarrantyReturnLabelCreateInput,
    scope: { tenantId: string; organizationId: string },
    container: { resolve: <R = unknown>(n: string) => R },
  ): Promise<WarrantyReturnLabelResult>
  /**
   * Optional reconciliation lookup invoked before replaying `createReturnLabel`
   * when recovering an ambiguous or lease-expired operation.
   */
  lookupReturnLabel?(
    input: { claim: WarrantyClaim; idempotencyKey: string; operationId: string },
    scope: { tenantId: string; organizationId: string },
    container: { resolve: <R = unknown>(n: string) => R },
  ): Promise<WarrantyReturnLabelLookupResult>
}

/**
 * Default core provider. Enterprise or carrier packages override the
 * `warrantyReturnLabelProvider` DI key with concrete label generation.
 */
export function createWarrantyReturnLabelProvider(): WarrantyReturnLabelProvider {
  return {
    supportsIdempotency: true,
    async createReturnLabel(_input, _scope, container) {
      const shippingCarrierService = tryResolve<unknown>(container, 'shippingCarrierService')
      if (!shippingCarrierService) return { status: 'notConfigured' }

      // Carrier packages can transition awaiting_return -> received via the existing transition command on delivery scan.
      return { status: 'notConfigured' }
    },
  }
}
