import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AnalyticsExampleScope } from '@open-mercato/shared/modules/analytics'
import { CustomerCompanyProfile, CustomerDeal, CustomerEntity } from '../data/entities'
import { loadExampleOwnerIds } from '../lib/exampleOwners'

type CompanyFixture = {
  name: string
  displayName: string
  email: string
  lifecycleStage: string
  industry: string
  sizeBucket: string
  annualRevenue: string
  createdAt: Date
}

type DealFixture = {
  title: string
  status: string
  pipelineStage: string
  valueAmount: string
  probability: number
  expectedCloseAt: Date
  source: string
  createdAt: Date
  ownerUserId?: string | null
  closureOutcome?: 'won' | 'lost' | null
}

export const customerAnalyticsFixtures = {
  loadOwnerIds(em: EntityManager, scope: AnalyticsExampleScope): Promise<string[]> {
    return loadExampleOwnerIds(em, scope)
  },
  createCompany(em: EntityManager, { tenantId, organizationId }: AnalyticsExampleScope, fixture: CompanyFixture) {
    const { name, displayName, email, lifecycleStage, createdAt, industry, sizeBucket, annualRevenue } = fixture
    const customer = em.create(CustomerEntity, {
      id: randomUUID(),
      organizationId,
      tenantId,
      kind: 'company',
      displayName,
      primaryEmail: email,
      status: 'active',
      lifecycleStage,
      isActive: true,
      createdAt,
      updatedAt: createdAt,
    })
    em.persist(customer)
    const profile = em.create(CustomerCompanyProfile, {
      id: randomUUID(),
      organizationId,
      tenantId,
      entity: customer,
      legalName: `${name} Inc.`,
      brandName: name,
      industry,
      sizeBucket,
      annualRevenue,
      createdAt,
      updatedAt: createdAt,
    })
    em.persist(profile)
    return { id: customer.id, kind: customer.kind, displayName: customer.displayName }
  },
  createDeal(em: EntityManager, { tenantId, organizationId }: AnalyticsExampleScope, fixture: DealFixture) {
    const deal = em.create(CustomerDeal, {
      ...fixture,
      id: randomUUID(),
      organizationId,
      tenantId,
      valueCurrency: 'USD',
      updatedAt: fixture.createdAt,
    })
    em.persist(deal)
  },
}
