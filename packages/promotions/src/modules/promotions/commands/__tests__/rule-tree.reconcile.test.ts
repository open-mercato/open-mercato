import { randomUUID } from 'crypto'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { Benefit, Promotion, Rule, RuleGroup } from '../../data/entities'
import { reconcileRuleTreeCommand } from '../rule-tree'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

const TENANT = 'tenant-1'
const ORG = 'org-1'

type Row = Record<string, unknown>

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key]
    if (condition === null) return value === null || value === undefined
    return value === condition
  })
}

function createFakeEm() {
  const tables = new Map<Function, Row[]>()
  let inTransaction = false

  function tableFor(entity: Function): Row[] {
    let rows = tables.get(entity)
    if (!rows) {
      rows = []
      tables.set(entity, rows)
    }
    return rows
  }

  const em = {
    find: async (entity: Function, where: Row) => tableFor(entity).filter((row) => matchesWhere(row, where)),
    findOne: async (entity: Function, where: Row) => tableFor(entity).find((row) => matchesWhere(row, where)) ?? null,
    create: (entity: Function, data: Row) => {
      const row: Row = { ...data }
      Object.defineProperty(row, '__entity', { value: entity, enumerable: false })
      return row
    },
    persist: (row: Row) => {
      const entity = (row as { __entity?: Function }).__entity
      if (entity) tableFor(entity).push(row)
    },
    remove: (row: Row) => {
      for (const rows of tables.values()) {
        const index = rows.indexOf(row)
        if (index >= 0) rows.splice(index, 1)
      }
    },
    flush: async () => {},
    begin: async () => {
      inTransaction = true
    },
    commit: async () => {
      inTransaction = false
    },
    rollback: async () => {
      inTransaction = false
    },
    isInTransaction: () => inTransaction,
    fork: () => em,
  }
  return { em, tables, tableFor }
}

function fakeCtx(em: unknown): CommandRuntimeContext {
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'dataEngine') return { markOrmEntityChange: jest.fn() }
      throw new Error(`[internal] unexpected DI resolve in test: ${name}`)
    },
  }
  return {
    container: container as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG, isSuperAdmin: false } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: null,
    transactionalEm: undefined,
  }
}

function seedPromotionWithRoot() {
  const fake = createFakeEm()
  const updatedAt = new Date('2026-12-01T10:00:00.000Z')
  const promotion: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Tree promo',
    eligibleCurrencies: [],
    updatedAt,
    deletedAt: null,
  }
  fake.tableFor(Promotion).push(promotion)
  const rootGroup: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    promotionId: promotion.id,
    parentRuleGroupId: null,
    operator: 'and',
    sortOrder: 0,
  }
  const childGroup: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    promotionId: promotion.id,
    parentRuleGroupId: rootGroup.id,
    operator: 'or',
    sortOrder: 0,
  }
  fake.tableFor(RuleGroup).push(rootGroup, childGroup)
  fake.tableFor(Rule)
  fake.tableFor(Benefit)
  return { ...fake, promotion, rootGroup, childGroup, updatedAt }
}

function groupNode(id: string | undefined, children: unknown[] = []) {
  return { ...(id ? { id } : {}), operator: 'and', sortOrder: 0, rules: [], benefits: [], children }
}

async function expectUnprocessable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({ status: 422 })
}

describe('promotions.rule_tree.reconcile group id validation', () => {
  it('AC-1: rejects a non-root node that carries the root group id and leaves the root unparented', async () => {
    const { em, promotion, rootGroup, updatedAt } = seedPromotionWithRoot()
    const rootId = rootGroup.id as string

    await expectUnprocessable(
      reconcileRuleTreeCommand.execute(
        { promotionId: promotion.id, updatedAt, root: groupNode(rootId, [groupNode(rootId)]) } as never,
        fakeCtx(em),
      ),
    )

    expect(rootGroup.parentRuleGroupId).toBeNull()
  })

  it('AC-2: rejects a group id that appears more than once in the submitted tree', async () => {
    const { em, promotion, rootGroup, childGroup, updatedAt } = seedPromotionWithRoot()
    const childId = childGroup.id as string

    await expectUnprocessable(
      reconcileRuleTreeCommand.execute(
        {
          promotionId: promotion.id,
          updatedAt,
          root: groupNode(rootGroup.id as string, [groupNode(childId, [groupNode(childId)])]),
        } as never,
        fakeCtx(em),
      ),
    )

    expect(childGroup.parentRuleGroupId).toBe(rootGroup.id)
  })

  it('AC-3: still reconciles a valid tree that keeps existing group ids', async () => {
    const { em, promotion, rootGroup, childGroup, updatedAt, tableFor } = seedPromotionWithRoot()

    const result = await reconcileRuleTreeCommand.execute(
      {
        promotionId: promotion.id,
        updatedAt,
        root: groupNode(rootGroup.id as string, [groupNode(childGroup.id as string), groupNode(undefined)]),
      } as never,
      fakeCtx(em),
    )

    expect(result.promotionId).toBe(promotion.id)
    expect(rootGroup.parentRuleGroupId).toBeNull()
    expect(childGroup.parentRuleGroupId).toBe(rootGroup.id)
    expect(tableFor(RuleGroup)).toHaveLength(3)
  })
})
