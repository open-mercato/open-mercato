import type { EntityManager } from '@mikro-orm/postgresql'
import { CostCenter, PostingRulesSettings } from '../data/entities'

export type PostingRulesSeedScope = { tenantId: string; organizationId: string }

export const UNALLOCATED_COST_CENTER_CODE = 'UNALLOCATED'

export async function seedPostingRulesDefaults(
  em: EntityManager,
  scope: PostingRulesSeedScope,
): Promise<boolean> {
  let touched = false

  const existingSentinel = await em.findOne(CostCenter, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    code: UNALLOCATED_COST_CENTER_CODE,
    deletedAt: null,
  })
  if (!existingSentinel) {
    const now = new Date()
    const sentinel = em.create(CostCenter, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      code: UNALLOCATED_COST_CENTER_CODE,
      name: 'Unallocated',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(sentinel)
    touched = true
  }

  const existingSettings = await em.findOne(PostingRulesSettings, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  if (!existingSettings) {
    const settings = em.create(PostingRulesSettings, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      clearingAccountId: null,
      unallocatedCostAccountId: null,
      updatedAt: new Date(),
    })
    em.persist(settings)
    touched = true
  }

  if (touched) {
    await em.flush()
  }
  return touched
}
