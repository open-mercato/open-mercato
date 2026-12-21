// Compile-time-only guard for the `resolveTerms` result types of `customerGroupsService`
// (#10005). Never imported at runtime: `yarn typecheck` (`tsc --noEmit`) is the only gate that
// catches a regression here, because the Jest transform skips type diagnostics and
// `packages/core/tsconfig.json` excludes `__tests__`. Same convention as
// `packages/core/src/modules/sales/lib/dictionaries.typecheck.ts`.
//
// What it protects: Release 5 added four terms fields. Code written against the pre-Release 5
// `ResolvedTerms` / `ResolvedTermsSources` names — DI overrides returning the five-field shape
// and consumers annotating the service result — must keep compiling unchanged
// (BACKWARD_COMPATIBILITY.md §§2/3/9). Only `NormalizedResolvedTerms` requires the new fields.
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  createCustomerGroupsService,
  DefaultCustomerGroupsService,
  normalizeResolvedTerms,
  type CustomerGroupsService,
  type NormalizedResolvedTerms,
  type ResolveTermsInput,
  type ResolvedTerms,
  type ResolvedTermsSources,
} from './customerGroupsService'

const preRelease5Sources: ResolvedTermsSources = {
  priceKindId: null,
  paymentTermsDays: null,
  allowPurchaseOnAccount: null,
  approvalRequiredAbove: null,
  minOrderValue: null,
}

const preRelease5Terms: ResolvedTerms = {
  priceKindId: null,
  paymentTermsDays: 30,
  allowPurchaseOnAccount: true,
  approvalRequiredAbove: null,
  minOrderValue: null,
  sources: preRelease5Sources,
}

class PreRelease5Override implements CustomerGroupsService {
  async resolveGroups() {
    return { groupIds: [], groups: [] }
  }

  async resolveTerms(_input: ResolveTermsInput): Promise<ResolvedTerms> {
    return preRelease5Terms
  }

  async resolveAssortmentScope() {
    return { scope: [], sourceGroupIds: [], sourceCustomerOverrideId: null }
  }
}

const preRelease5ResolveTerms: CustomerGroupsService['resolveTerms'] = async (): Promise<ResolvedTerms> =>
  preRelease5Terms

async function preRelease5Consumer(service: CustomerGroupsService, input: ResolveTermsInput) {
  const terms: ResolvedTerms = await service.resolveTerms(input)
  const sources: ResolvedTermsSources = terms.sources
  return { terms, sources }
}

async function release5Consumer(em: EntityManager, input: ResolveTermsInput) {
  const shipped: CustomerGroupsService = createCustomerGroupsService(em)
  const normalized: NormalizedResolvedTerms = normalizeResolvedTerms(await shipped.resolveTerms(input))
  const direct: NormalizedResolvedTerms = await new DefaultCustomerGroupsService(em).resolveTerms(input)
  const asLegacy: ResolvedTerms = direct
  return { normalized, direct, asLegacy }
}

// @ts-expect-error the complete type requires the four Release 5 fields
const incomplete: NormalizedResolvedTerms = preRelease5Terms

void PreRelease5Override
void preRelease5ResolveTerms
void preRelease5Consumer
void release5Consumer
void incomplete
