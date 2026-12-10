import type { EntityManager } from '@mikro-orm/postgresql'
import type { AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import {
  createEntityReferenceResolver,
  defaultEntityReferenceVersion,
  type ReferenceResolverRbacService,
} from '@open-mercato/shared/lib/ai/entityReferenceResolver'
import { BusinessRule } from '../data/entities'

export const BUSINESS_RULE_REFERENCE_RESOLVER_ID = 'business_rules.rule'

const BUSINESS_RULE_CODE_MAX_LENGTH = 50

export function createBusinessRuleReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver<BusinessRule>({
    id: BUSINESS_RULE_REFERENCE_RESOLVER_ID,
    entity: BusinessRule,
    em,
    rbacService,
    requiredFeatures: ['business_rules.view'],
    alternateIdField: 'ruleId',
    alternateIdMaxLength: BUSINESS_RULE_CODE_MAX_LENGTH,
    fields: ['id', 'ruleId', 'version', 'updatedAt'],
    getVersion: (rule) =>
      typeof rule.version === 'number' && Number.isFinite(rule.version)
        ? String(rule.version)
        : defaultEntityReferenceVersion(rule),
  })
}
