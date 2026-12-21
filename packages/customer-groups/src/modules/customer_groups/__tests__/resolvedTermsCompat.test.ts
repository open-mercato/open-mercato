import type { EntityManager } from '@mikro-orm/postgresql'
import {
  createCustomerGroupsService,
  normalizeResolvedTerms,
  type CustomerGroupsService,
  type ResolveTermsInput,
  type ResolvedTerms,
  type ResolvedTermsSources,
} from '../services/customerGroupsService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const GROUP_ID = '33333333-3333-4333-8333-333333333333'

const preRelease5Sources: ResolvedTermsSources = {
  priceKindId: null,
  paymentTermsDays: GROUP_ID,
  allowPurchaseOnAccount: GROUP_ID,
  approvalRequiredAbove: null,
  minOrderValue: null,
}

function preRelease5Terms(): ResolvedTerms {
  return {
    priceKindId: null,
    paymentTermsDays: 30,
    allowPurchaseOnAccount: true,
    approvalRequiredAbove: null,
    minOrderValue: null,
    sources: { ...preRelease5Sources },
  }
}

class PreRelease5Override implements CustomerGroupsService {
  async resolveGroups() {
    return { groupIds: [GROUP_ID], groups: [] }
  }

  async resolveTerms(_input: ResolveTermsInput): Promise<ResolvedTerms> {
    return preRelease5Terms()
  }

  async resolveAssortmentScope() {
    return { scope: [], sourceGroupIds: [], sourceCustomerOverrideId: null }
  }
}

async function readTermsLikeAPreRelease5Consumer(service: CustomerGroupsService): Promise<ResolvedTerms> {
  const terms: ResolvedTerms = await service.resolveTerms({ customerId: null, tenantId: TENANT_ID, groupIds: [] })
  return terms
}

describe('ResolvedTerms backward compatibility', () => {
  it('lets a pre-Release 5 override and consumer keep their original annotations', async () => {
    const terms = await readTermsLikeAPreRelease5Consumer(new PreRelease5Override())

    expect(terms.paymentTermsDays).toBe(30)
    expect(terms.approvalPolicy).toBeUndefined()
    expect(terms.sources.termsCurrencyCode).toBeUndefined()
  })

  it('keeps the shipped service assignable to the original ResolvedTerms result', async () => {
    const service: CustomerGroupsService = createCustomerGroupsService({} as EntityManager)
    const terms = await readTermsLikeAPreRelease5Consumer(service)

    expect(terms.approvalPolicy).toBe('buyer')
    expect(terms.sources.approvalPolicy).toBeNull()
  })

  it('normalizes a pre-Release 5 result to the complete shape with tenant defaults', () => {
    const normalized = normalizeResolvedTerms(preRelease5Terms())

    expect(normalized).toEqual({
      priceKindId: null,
      paymentTermsDays: 30,
      allowPurchaseOnAccount: true,
      approvalRequiredAbove: null,
      minOrderValue: null,
      approvalPolicy: 'buyer',
      termsCurrencyCode: null,
      allowQuoteRequests: false,
      requiresPoNumber: false,
      sources: {
        ...preRelease5Sources,
        approvalPolicy: null,
        termsCurrencyCode: null,
        allowQuoteRequests: null,
        requiresPoNumber: null,
      },
    })
  })
})
