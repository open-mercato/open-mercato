import type { EntityManager } from '@mikro-orm/postgresql'
import type { AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import {
  createEntityReferenceResolver,
  type ReferenceResolverRbacService,
} from '@open-mercato/shared/lib/ai/entityReferenceResolver'
import { CustomerDeal, CustomerEntity } from '../data/entities'

export const CUSTOMER_COMPANY_REFERENCE_RESOLVER_ID = 'customers.company'
export const CUSTOMER_PERSON_REFERENCE_RESOLVER_ID = 'customers.person'
export const CUSTOMER_DEAL_REFERENCE_RESOLVER_ID = 'customers.deal'

export function createCustomerCompanyReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver({
    id: CUSTOMER_COMPANY_REFERENCE_RESOLVER_ID,
    entity: CustomerEntity,
    em,
    rbacService,
    requiredFeatures: ['customers.companies.view'],
    extraWhere: { kind: 'company' },
  })
}

export function createCustomerPersonReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver({
    id: CUSTOMER_PERSON_REFERENCE_RESOLVER_ID,
    entity: CustomerEntity,
    em,
    rbacService,
    requiredFeatures: ['customers.people.view'],
    extraWhere: { kind: 'person' },
  })
}

export function createCustomerDealReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver({
    id: CUSTOMER_DEAL_REFERENCE_RESOLVER_ID,
    entity: CustomerDeal,
    em,
    rbacService,
    requiredFeatures: ['customers.deals.view'],
  })
}
