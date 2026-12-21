import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { asFunction } from 'awilix'
import { agentReferenceResolverDiKey } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { ReferenceResolverRbacService } from '@open-mercato/shared/lib/ai/entityReferenceResolver'
import * as ruleEvaluator from './lib/rule-evaluator'
import * as actionExecutor from './lib/action-executor'
import * as ruleEngine from './lib/rule-engine'
import {
  BUSINESS_RULE_REFERENCE_RESOLVER_ID,
  createBusinessRuleReferenceResolver,
} from './lib/referenceResolvers'

/**
 * Register Business Rules module services in the DI container
 */
export function register(container: AwilixContainer): void {
  container.register({
    ruleEvaluator: asFunction(() => ruleEvaluator).scoped(),
    actionExecutor: asFunction(() => actionExecutor).scoped(),
    ruleEngine: asFunction(() => ruleEngine).scoped(),
    [agentReferenceResolverDiKey(BUSINESS_RULE_REFERENCE_RESOLVER_ID)]: asScopedService((scope) =>
      createBusinessRuleReferenceResolver(
        scope.resolve<EntityManager>('em'),
        scope.resolve<ReferenceResolverRbacService>('rbacService', { allowUnregistered: true }) ?? null,
      ),
    ),
  })
}

defineProcessDiRegistrar(register)
