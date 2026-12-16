import type { EntityManager } from '@mikro-orm/postgresql'
import type { AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import {
  createEntityReferenceResolver,
  type ReferenceResolverRbacService,
} from '@open-mercato/shared/lib/ai/entityReferenceResolver'
import { SalesOrder, SalesQuote } from '../data/entities'

export const SALES_ORDER_REFERENCE_RESOLVER_ID = 'sales.order'
export const SALES_QUOTE_REFERENCE_RESOLVER_ID = 'sales.quote'

export function createSalesOrderReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver({
    id: SALES_ORDER_REFERENCE_RESOLVER_ID,
    entity: SalesOrder,
    em,
    rbacService,
    requiredFeatures: ['sales.orders.view'],
  })
}

export function createSalesQuoteReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver({
    id: SALES_QUOTE_REFERENCE_RESOLVER_ID,
    entity: SalesQuote,
    em,
    rbacService,
    requiredFeatures: ['sales.quotes.view'],
  })
}
