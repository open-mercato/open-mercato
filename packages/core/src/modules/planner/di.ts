import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { createGenericOptimisticLockReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { registerOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { PlannerAvailabilityRule, PlannerAvailabilityRuleSet } from './data/entities'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { DefaultPlannerAvailabilityService } from './services/plannerAvailabilityService'
import { createPlannerPrivacyHandler } from './lib/privacy'

registerOptimisticLockReaders({
  'planner.availability.rule': createGenericOptimisticLockReader({ entity: PlannerAvailabilityRule }),
  'planner.availability.rule.set': createGenericOptimisticLockReader({ entity: PlannerAvailabilityRuleSet }),
})

export function register(container: AppContainer) {
  container.register({
    plannerRuleSetExists: asValue(async (
      em: EntityManager, scope: { tenantId: string; organizationId: string }, id: string,
    ) => (await em.count(PlannerAvailabilityRuleSet, { id, ...scope, deletedAt: null })) > 0),
    plannerAvailabilityService: asFunction(() => {
      return new DefaultPlannerAvailabilityService()
    }).scoped(),
    plannerPrivacyHandler: asScopedService((scope) =>
      createPlannerPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
