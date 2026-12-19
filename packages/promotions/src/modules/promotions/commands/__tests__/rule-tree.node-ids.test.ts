import { randomUUID } from 'crypto'
import { asValue, createContainer } from 'awilix'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { Benefit, Rule, RuleGroup } from '../../data/entities'
import { promotionTreeUpdateSchema } from '../../data/validators'
import { reconcileRuleTreeCommand, type RuleTreeReconcileInput } from '../rule-tree'

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: jest.fn(async (_em, phases: (() => void)[]) => {
    for (const phase of phases) phase()
  }),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const ruleInput = { ruleType: 'product_count', config: { value: 2, operator: 'gte' } }
const benefitInput = {
  benefitType: 'cart_discount',
  config: { discountType: 'percentage', value: '5', labels: { en: 'Sample discount' } },
}

type TreeTable = typeof RuleGroup | typeof Rule | typeof Benefit

function setup() {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const promotionId = randomUUID()
  const updatedAt = new Date('2026-01-01T00:00:00.000Z')
  const scope = { tenantId, organizationId, promotionId }
  const promotion = { id: promotionId, tenantId, organizationId, updatedAt, eligibleCurrencies: [] }
  const rootGroup = { ...scope, id: randomUUID(), parentRuleGroupId: null, operator: 'and' }
  const rule = { ...scope, ...ruleInput, id: randomUUID(), ruleGroupId: rootGroup.id }
  const benefit = { ...scope, ...benefitInput, id: randomUUID(), ruleGroupId: rootGroup.id }

  const otherPromotion = { ...scope, promotionId: randomUUID() }
  const otherGroup = { ...otherPromotion, id: randomUUID(), parentRuleGroupId: null }
  const otherRule = { ...otherPromotion, id: randomUUID(), ruleGroupId: otherGroup.id }
  const otherBenefit = { ...otherPromotion, id: randomUUID(), ruleGroupId: otherGroup.id }
  const tables = new Map<TreeTable, (typeof scope)[]>([
    [RuleGroup, [rootGroup, otherGroup]],
    [Rule, [rule, otherRule]],
    [Benefit, [benefit, otherBenefit]],
  ])
  const em = {
    fork: () => em,
    findOne: jest.fn().mockResolvedValue(promotion),
    find: jest.fn(async (entity: TreeTable, filter: typeof scope) =>
      (tables.get(entity) ?? []).filter((row) =>
        row.tenantId === filter.tenantId
        && row.organizationId === filter.organizationId
        && row.promotionId === filter.promotionId,
      )),
    create: jest.fn((_entity: unknown, row: object) => row),
    persist: jest.fn(),
    remove: jest.fn(),
  }
  const container = createContainer().register({ em: asValue(em), dataEngine: asValue({}) })
  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: 'test-user', tenantId, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
  const save = (root: unknown) => reconcileRuleTreeCommand.execute(
    { promotionId, ...promotionTreeUpdateSchema.parse({ updatedAt, root }) } satisfies RuleTreeReconcileInput,
    ctx,
  )

  return { em, promotion, rootGroup, rule, benefit, otherGroup, otherRule, otherBenefit, save, updatedAt }
}

describe('promotion tree node IDs', () => {
  beforeEach(() => jest.clearAllMocks())

  it('rejects reusing the root group as a child before writing', async () => {
    const { save, rootGroup, promotion, updatedAt } = setup()
    await expect(save({
      id: rootGroup.id,
      operator: 'and',
      children: [{ id: rootGroup.id, operator: 'or' }],
    })).rejects.toMatchObject({
      status: 422,
      body: { issues: [{
        code: 'custom',
        path: ['root', 'children', 0, 'id'],
        params: { reason: 'duplicate_node_id' },
      }] },
    })
    expect(withAtomicFlush).not.toHaveBeenCalled()
    expect(promotion.updatedAt).toBe(updatedAt)
  })

  it.each(['rules', 'benefits'] as const)('rejects repeated persisted %s across groups before writing', async (kind) => {
    const { save, rule, benefit, promotion, updatedAt } = setup()
    const node = kind === 'rules' ? rule : benefit
    await expect(save({
      operator: 'or',
      [kind]: [node],
      children: [{ operator: 'and', [kind]: [node] }],
    })).rejects.toMatchObject({
      status: 422,
      body: { issues: [{
        code: 'custom',
        path: ['root', 'children', 0, kind, 0, 'id'],
        params: { reason: 'duplicate_node_id' },
      }] },
    })
    expect(withAtomicFlush).not.toHaveBeenCalled()
    expect(promotion.updatedAt).toBe(updatedAt)
  })

  it.each(['groups', 'rules', 'benefits'] as const)('rejects %s outside the promotion before writing', async (kind) => {
    const { save, otherGroup, otherRule, otherBenefit } = setup()
    const child = kind === 'groups'
      ? { operator: 'and', id: otherGroup.id }
      : { operator: 'and', [kind]: [kind === 'rules'
        ? { ...ruleInput, id: otherRule.id }
        : { ...benefitInput, id: otherBenefit.id }] }
    const path = ['root', 'children', 0, ...(kind === 'groups' ? [] : [kind, 0]), 'id']
    await expect(save({ operator: 'and', children: [child] })).rejects.toMatchObject({
      status: 422,
      body: { issues: [{ code: 'custom', path, params: { reason: 'unknown_node_id' } }] },
    })
    expect(withAtomicFlush).not.toHaveBeenCalled()
  })

  it('moves existing nodes by ID and assigns IDs to new nodes', async () => {
    const { em, save, promotion, rootGroup, rule, benefit } = setup()
    await expect(save({
      operator: 'or',
      rules: [ruleInput],
      benefits: [benefitInput],
      children: [{ operator: 'and', rules: [rule], benefits: [benefit] }],
    })).resolves.toEqual({ promotionId: promotion.id })
    const [[group], [newRule], [newBenefit]] = em.persist.mock.calls
    expect(group).toMatchObject({ parentRuleGroupId: rootGroup.id, id: expect.any(String) })
    expect(rule.ruleGroupId).toBe(group.id)
    expect(benefit.ruleGroupId).toBe(group.id)
    expect(newRule).toMatchObject({ ruleGroupId: rootGroup.id, id: expect.any(String) })
    expect(newBenefit).toMatchObject({ ruleGroupId: rootGroup.id, id: expect.any(String) })
    expect(newRule.id).not.toBe(rule.id)
    expect(newBenefit.id).not.toBe(benefit.id)
    expect(em.remove).not.toHaveBeenCalled()
  })
})
