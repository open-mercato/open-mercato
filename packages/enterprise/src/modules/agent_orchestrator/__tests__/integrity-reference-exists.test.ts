import { createContainer, asValue, InjectionMode, type AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type {
  AgentReferenceResolver,
  ReferenceLookup,
  ReferenceResolution,
  ReferenceResolverScope,
} from '@open-mercato/shared/lib/ai/referenceResolver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import * as encryptionFind from '@open-mercato/shared/lib/encryption/find'
import { CustomerDeal, CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import { register as registerCustomersDi } from '@open-mercato/core/modules/customers/di'
import { SalesOrder, SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import { register as registerSalesDi } from '@open-mercato/core/modules/sales/di'
import { CatalogProduct, CatalogProductVariant } from '@open-mercato/core/modules/catalog/data/entities'
import { register as registerCatalogDi } from '@open-mercato/core/modules/catalog/di'
import { BusinessRule } from '@open-mercato/core/modules/business_rules/data/entities'
import { register as registerBusinessRulesDi } from '@open-mercato/core/modules/business_rules/di'
import { referenceExistsRuleSchema, type ReferenceExistsRule } from '../data/validators'
import { GuardrailService } from '../lib/guardrails/guardrailService'
import { runOutputPipeline } from '../lib/guardrails/integrity/pipeline'
import { evaluateReferenceExists } from '../lib/guardrails/integrity/rules/referenceExists'
import type { IntegrityRuleContext } from '../lib/guardrails/integrity/types'

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }

type Catalog = Record<string, string | null>

type FakeResolver = AgentReferenceResolver & {
  calls: Array<{ refs: ReferenceLookup[]; scope: ReferenceResolverScope }>
}

function catalogResolver(catalog: Catalog): FakeResolver {
  const calls: FakeResolver['calls'] = []
  return {
    id: 'acme.rule',
    contractVersion: 1,
    calls,
    async resolve(refs, scope) {
      calls.push({ refs, scope })
      const resolutions = new Map<string, ReferenceResolution>()
      for (const ref of refs) {
        if (!(ref.id in catalog)) {
          resolutions.set(ref.id, { status: 'not_found' })
        } else if (ref.version && catalog[ref.id] !== ref.version) {
          resolutions.set(ref.id, { status: 'version_mismatch', currentVersion: catalog[ref.id] })
        } else {
          resolutions.set(ref.id, { status: 'exists', version: catalog[ref.id] })
        }
      }
      return resolutions
    },
  }
}

function containerWith(resolver?: unknown): AwilixContainer {
  const container = createContainer()
  if (resolver !== undefined) container.register({ 'agentReferenceResolver:acme.rule': asValue(resolver) })
  return container
}

function buildRule(overrides: Record<string, unknown> = {}): ReferenceExistsRule {
  return referenceExistsRuleSchema.parse({
    id: 'rule-ids',
    kind: 'reference_exists',
    ids: 'findings[*].ruleId',
    resolver: 'acme.rule',
    ...overrides,
  })
}

function buildContext(
  output: unknown,
  container: AwilixContainer | undefined,
  input: unknown = {},
): IntegrityRuleContext {
  return {
    output,
    input,
    toolCalls: [],
    guardrailSetVersion: 'i1-test',
    scope: SCOPE,
    ...(container ? { container } : {}),
  }
}

function findings(ruleIds: unknown[]): { findings: Array<{ title: string; ruleId: unknown }> } {
  return { findings: ruleIds.map((ruleId, index) => ({ title: `finding-${index}`, ruleId })) }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((child) => deepFreeze(child))
    Object.freeze(value)
  }
  return value
}

describe('reference_exists integrity rule', () => {
  it('passes when every reference exists', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1', 'R-2': 'v1' })
    const output = findings(['R-1', 'R-2'])
    const outcome = await evaluateReferenceExists(buildContext(output, containerWith(resolver)), buildRule())
    expect(outcome.check).toEqual({
      kind: 'reference_exists',
      result: 'pass',
      guardrailSetVersion: 'i1-test',
      evidence: { ruleId: 'rule-ids', items: 2, violations: [], dropped: 0, repaired: 0, ambiguous: 0 },
    })
    expect(outcome.output).toBe(output)
    expect(outcome.changed).toBe(false)
    expect(outcome.blocked).toBe(false)
  })

  it('drops the enclosing item of an unknown reference by default', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const output = findings(['R-1', 'R-404'])
    const outcome = await evaluateReferenceExists(buildContext(output, containerWith(resolver)), buildRule())
    expect(outcome.output).toEqual(findings(['R-1']))
    expect(outcome.changed).toBe(true)
    expect(outcome.check.result).toBe('warn')
    expect(outcome.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[1].ruleId', reason: 'not_found' }],
      dropped: 1,
    })
    expect(outcome.check.evidence).not.toHaveProperty('holdsAutoApproval')
  })

  it('keeps an unknown reference and holds auto-approval under flag', async () => {
    const resolver = catalogResolver({})
    const output = findings(['R-404'])
    const outcome = await evaluateReferenceExists(
      buildContext(output, containerWith(resolver)),
      buildRule({ onViolation: 'flag' }),
    )
    expect(outcome.output).toBe(output)
    expect(outcome.check.result).toBe('warn')
    expect(outcome.check.evidence).toMatchObject({ dropped: 0, holdsAutoApproval: true })
  })

  it('blocks on an unknown reference under block', async () => {
    const resolver = catalogResolver({})
    const output = findings(['R-404'])
    const outcome = await evaluateReferenceExists(
      buildContext(output, containerWith(resolver)),
      buildRule({ onViolation: 'block' }),
    )
    expect(outcome.blocked).toBe(true)
    expect(outcome.check.result).toBe('block')
    expect(outcome.output).toBe(output)
  })

  it('pins every reference to the version read from the run input', async () => {
    const resolver = catalogResolver({ 'R-1': 'v2', 'R-2': 'v1' })
    const outcome = await evaluateReferenceExists(
      buildContext(findings(['R-1', 'R-2']), containerWith(resolver), { rulesVersion: 'v1' }),
      buildRule({ version: { input: 'rulesVersion' } }),
    )
    expect(resolver.calls[0].refs).toEqual([
      { id: 'R-1', version: 'v1' },
      { id: 'R-2', version: 'v1' },
    ])
    expect(outcome.output).toEqual({ findings: [{ title: 'finding-1', ruleId: 'R-2' }] })
    expect(outcome.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[0].ruleId', reason: 'version_mismatch' }],
    })
  })

  it('treats a pinned input version that is absent as a violation', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const outcome = await evaluateReferenceExists(
      buildContext(findings(['R-1']), containerWith(resolver), {}),
      buildRule({ version: { input: 'rulesVersion' }, onViolation: 'flag' }),
    )
    expect(resolver.calls).toHaveLength(0)
    expect(outcome.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[0].ruleId', reason: 'version_missing' }],
      holdsAutoApproval: true,
    })
  })

  it('pins every reference to a constant version', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const outcome = await evaluateReferenceExists(
      buildContext(findings(['R-1']), containerWith(resolver)),
      buildRule({ version: { const: 'v9' }, onViolation: 'flag' }),
    )
    expect(resolver.calls[0].refs).toEqual([{ id: 'R-1', version: 'v9' }])
    expect(outcome.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[0].ruleId', reason: 'version_mismatch' }],
    })
  })

  it('reads a per-item pinned version and object ids through idPath', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1', 'R-2': 'v1' })
    const output = {
      refs: [
        { ref: { key: 'R-1' }, pinned: 'v1' },
        { ref: { key: 'R-2' }, pinned: 'v3' },
      ],
    }
    const outcome = await evaluateReferenceExists(
      buildContext(output, containerWith(resolver)),
      buildRule({ ids: 'refs[*]', idPath: 'ref.key', version: { path: 'pinned' } }),
    )
    expect(resolver.calls[0].refs).toEqual([
      { id: 'R-1', version: 'v1' },
      { id: 'R-2', version: 'v3' },
    ])
    expect(outcome.output).toEqual({ refs: [{ ref: { key: 'R-1' }, pinned: 'v1' }] })
  })

  it('reads the claimed version of an object reference through versionPath', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const output = { refs: [{ id: 'R-1', version: 'v1' }, { id: 'R-1', version: 'v0' }] }
    const outcome = await evaluateReferenceExists(
      buildContext(output, containerWith(resolver)),
      buildRule({ ids: 'refs[*]', versionPath: 'version' }),
    )
    expect(outcome.output).toEqual({ refs: [{ id: 'R-1', version: 'v1' }] })
    expect(outcome.check.evidence).toMatchObject({
      violations: [{ itemPath: 'refs[1]', reason: 'version_mismatch' }],
    })
  })

  it('parses key@version strings with the configured separator', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1', 'kb.article': '7' })
    const output = { citations: ['R-1@v1', 'R-1@v2', 'kb.article#7'] }
    const outcome = await evaluateReferenceExists(
      buildContext(output, containerWith(resolver)),
      buildRule({ ids: 'citations[*]', onViolation: 'flag' }),
    )
    expect(resolver.calls[0].refs).toEqual([
      { id: 'R-1', version: 'v1' },
      { id: 'R-1', version: 'v2' },
      { id: 'kb.article#7', version: null },
    ])
    expect(outcome.check.evidence).toMatchObject({
      violations: [
        { itemPath: 'citations[1]', reason: 'version_mismatch' },
        { itemPath: 'citations[2]', reason: 'not_found' },
      ],
    })

    const custom = catalogResolver({ 'kb.article': '7' })
    const customOutcome = await evaluateReferenceExists(
      buildContext(output, containerWith(custom)),
      buildRule({ ids: 'citations[2]', versionSeparator: '#' }),
    )
    expect(custom.calls[0].refs).toEqual([{ id: 'kb.article', version: '7' }])
    expect(customOutcome.check.result).toBe('pass')
  })

  it('flags a resolver reporting a different version than the expected one', async () => {
    const resolver: AgentReferenceResolver = {
      id: 'acme.rule',
      contractVersion: 1,
      resolve: async () => new Map<string, ReferenceResolution>([['R-1', { status: 'exists', version: 'v2' }]]),
    }
    const outcome = await evaluateReferenceExists(
      buildContext(findings(['R-1@v1']), containerWith(resolver)),
      buildRule({ onViolation: 'flag' }),
    )
    expect(outcome.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[0].ruleId', reason: 'version_mismatch' }],
    })
  })

  it('records an item without a usable id as a violation', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const outcome = await evaluateReferenceExists(
      buildContext(findings(['R-1', 42, '']), containerWith(resolver)),
      buildRule(),
    )
    expect(outcome.output).toEqual(findings(['R-1']))
    expect(outcome.check.evidence).toMatchObject({
      violations: [
        { itemPath: 'findings[1].ruleId', reason: 'id_missing' },
        { itemPath: 'findings[2].ruleId', reason: 'id_missing' },
      ],
      dropped: 2,
    })
  })

  it('blocks when the resolver is not registered (default onResolverMissing)', async () => {
    const output = findings(['R-1'])
    const outcome = await evaluateReferenceExists(buildContext(output, containerWith()), buildRule())
    expect(outcome.blocked).toBe(true)
    expect(outcome.output).toBe(output)
    expect(outcome.check).toMatchObject({ result: 'block', evidence: { detail: 'resolver_missing', violations: [] } })
  })

  it('blocks when no container is available', async () => {
    const outcome = await evaluateReferenceExists(buildContext(findings(['R-1']), undefined), buildRule())
    expect(outcome.check).toMatchObject({ result: 'block', evidence: { detail: 'resolver_missing' } })
  })

  it('keeps the references unverified and holds auto-approval with onResolverMissing flag', async () => {
    const output = findings(['R-1'])
    const outcome = await evaluateReferenceExists(
      buildContext(output, containerWith({ notAResolver: true })),
      buildRule({ onResolverMissing: 'flag' }),
    )
    expect(outcome.blocked).toBe(false)
    expect(outcome.output).toBe(output)
    expect(outcome.check).toMatchObject({
      result: 'warn',
      evidence: { detail: 'resolver_missing', holdsAutoApproval: true, dropped: 0 },
    })
  })

  it('fails closed when the resolver throws', async () => {
    const resolver: AgentReferenceResolver = {
      id: 'acme.rule',
      contractVersion: 1,
      resolve: async () => {
        throw new Error('database unavailable')
      },
    }
    const outcome = await evaluateReferenceExists(buildContext(findings(['R-1']), containerWith(resolver)), buildRule())
    expect(outcome.blocked).toBe(true)
    expect(outcome.check.evidence).toMatchObject({ detail: 'resolver_error' })

    const flagged = await evaluateReferenceExists(
      buildContext(findings(['R-1']), containerWith(resolver)),
      buildRule({ onResolverMissing: 'flag' }),
    )
    expect(flagged.check).toMatchObject({ result: 'warn', evidence: { detail: 'resolver_error', holdsAutoApproval: true } })
  })

  it('blocks when the run has no organization scope', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const outcome = await evaluateReferenceExists(
      { ...buildContext(findings(['R-1']), containerWith(resolver)), scope: { tenantId: 'tenant-1', organizationId: null } },
      buildRule(),
    )
    expect(resolver.calls).toHaveLength(0)
    expect(outcome.check).toMatchObject({ result: 'block', evidence: { detail: 'scope_missing' } })
  })

  it('resolves unique references in one batched call with the run scope', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1', 'R-2': 'v1' })
    await evaluateReferenceExists(
      buildContext(findings(['R-1', 'R-2', 'R-1', 'R-2@v1', 'R-2@v1']), containerWith(resolver)),
      buildRule(),
    )
    expect(resolver.calls).toHaveLength(1)
    expect(resolver.calls[0].scope).toEqual(SCOPE)
    expect(resolver.calls[0].refs).toEqual([
      { id: 'R-1', version: null },
      { id: 'R-2', version: null },
      { id: 'R-2', version: 'v1' },
    ])
  })

  it('forwards the run principal so the resolver can hide references the principal cannot read', async () => {
    const restricted = catalogResolver({ 'R-1': 'v1', 'R-SECRET': 'v-secret' })
    const principalAware: FakeResolver = {
      ...restricted,
      async resolve(refs, scope) {
        const resolutions = await restricted.resolve(refs, scope)
        if (scope.principal?.userId !== 'user-allowed') resolutions.set('R-SECRET', { status: 'not_found' })
        return resolutions
      },
    }
    const run = (userId: string) => evaluateReferenceExists(
      {
        ...buildContext(findings(['R-1', 'R-SECRET@v-guess']), containerWith(principalAware)),
        scope: { ...SCOPE, principal: { userId } },
      },
      buildRule({ onViolation: 'drop' }),
    )

    const denied = await run('user-denied')
    expect(restricted.calls.at(-1)?.scope).toEqual({ ...SCOPE, principal: { userId: 'user-denied' } })
    expect(denied.output).toEqual({ findings: [{ title: 'finding-0', ruleId: 'R-1' }] })
    expect(denied.check.evidence).toMatchObject({ violations: [{ itemPath: 'findings[1].ruleId', reason: 'not_found' }] })
    expect(JSON.stringify(denied.check)).not.toContain('v-secret')

    const allowed = await run('user-allowed')
    expect(allowed.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[1].ruleId', reason: 'version_mismatch' }],
    })
  })

  it('does not call the resolver when there are no references', async () => {
    const resolver = catalogResolver({})
    const outcome = await evaluateReferenceExists(buildContext(findings([]), containerWith(resolver)), buildRule())
    expect(resolver.calls).toHaveLength(0)
    expect(outcome.check.result).toBe('pass')
  })

  it('never puts reference ids into the evidence', async () => {
    const resolver = catalogResolver({})
    const outcome = await evaluateReferenceExists(
      buildContext(findings(['SECRET-REF-1', 'SECRET-REF-2@v7']), containerWith(resolver)),
      buildRule({ onViolation: 'flag' }),
    )
    const serialized = JSON.stringify(outcome.check)
    expect(serialized).not.toContain('SECRET-REF')
    expect(serialized).not.toContain('v7')
  })

  it('caps the evidence at 20 violations', async () => {
    const resolver = catalogResolver({})
    const ids = Array.from({ length: 25 }, (_, index) => `R-${index}`)
    const outcome = await evaluateReferenceExists(
      buildContext(findings(ids), containerWith(resolver)),
      buildRule({ onViolation: 'flag' }),
    )
    expect((outcome.check.evidence as { violations: unknown[] }).violations).toHaveLength(20)
    expect(outcome.check.evidence).toMatchObject({ items: 25 })
  })

  it('never mutates the output or the input', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const output = deepFreeze(findings(['R-1', 'R-404']))
    const input = deepFreeze({ rulesVersion: 'v1' })
    const outcome = await evaluateReferenceExists(
      buildContext(output, containerWith(resolver), input),
      buildRule({ version: { input: 'rulesVersion' } }),
    )
    expect(output.findings).toHaveLength(2)
    expect(outcome.output).toEqual(findings(['R-1']))
  })
})

describe('reference_exists in the output pipeline', () => {
  const schema = z.object({ findings: z.array(z.object({ title: z.string(), ruleId: z.string() })) })

  function pipelineArgs(container: AwilixContainer, rule: ReferenceExistsRule, shadow = false) {
    return {
      entry: { schema, integrity: [rule] },
      rawObject: findings(['R-1', 'R-404']),
      input: {},
      toolCalls: [],
      guardrailService: new GuardrailService({} as never),
      capability: 'test.agent',
      allowedTools: [],
      attemptedTools: [],
      guardrailSetVersion: 'i1-test',
      scope: SCOPE,
      container,
      shadow,
    }
  }

  it('runs the async rule and returns the dropped output as final', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const result = await runOutputPipeline(pipelineArgs(containerWith(resolver), buildRule()))
    expect(result.finalOutput).toEqual(findings(['R-1']))
    expect(result.changed).toBe(true)
    expect(result.verdict.checks.find((entry) => entry.kind === 'reference_exists')?.result).toBe('warn')
  })

  it('records a would-be block as a shadow warn and keeps the raw output', async () => {
    const result = await runOutputPipeline(pipelineArgs(containerWith(), buildRule(), true))
    expect(result.finalOutput).toEqual(findings(['R-1', 'R-404']))
    expect(result.verdict.result).not.toBe('block')
    const check = result.verdict.checks.find((entry) => entry.kind === 'reference_exists')
    expect(check).toMatchObject({
      result: 'warn',
      evidence: { detail: 'resolver_missing', shadow: true, wouldBlock: true },
    })
  })

  it('records a shadow drop without changing the output', async () => {
    const resolver = catalogResolver({ 'R-1': 'v1' })
    const result = await runOutputPipeline(pipelineArgs(containerWith(resolver), buildRule(), true))
    expect(result.changed).toBe(false)
    expect(result.finalOutput).toEqual(findings(['R-1', 'R-404']))
    expect(result.verdict.checks.find((entry) => entry.kind === 'reference_exists')?.evidence).toMatchObject({
      dropped: 1,
      shadow: true,
    })
  })
})

describe('reference_exists consumer wiring with core built-in DI resolvers', () => {
  const TENANT_ID = '11111111-1111-4111-8111-111111111111'
  const ORG_ID = '22222222-2222-4222-8222-222222222222'
  const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
  const COMPANY_ID = 'aaaa0000-0000-4000-8000-0000000000a1'
  const PERSON_ID = 'bbbb0000-0000-4000-8000-0000000000b1'
  const DEAL_ID = 'cccc0000-0000-4000-8000-0000000000c1'
  const ORDER_ID = 'dddd0000-0000-4000-8000-0000000000d1'
  const QUOTE_ID = 'eeee0000-0000-4000-8000-0000000000e1'
  const PRODUCT_ID = 'ffff0000-0000-4000-8000-0000000000f1'
  const VARIANT_ID = 'ffff0000-0000-4000-8000-0000000000f2'
  const RULE_UUID = '99990000-0000-4000-8000-0000000000a1'
  const UPDATED_AT = new Date('2026-12-08T12:00:00.000Z')
  const ALLOWED_USER = '77770000-0000-4000-8000-0000000000a1'
  const DENIED_USER = '77770000-0000-4000-8000-0000000000a2'

  type Row = Record<string, unknown>

  function matchesValue(actual: unknown, expected: unknown): boolean {
    if (typeof expected === 'object' && expected !== null && '$in' in expected) {
      return (expected as { $in: unknown[] }).$in.includes(actual)
    }
    return (actual ?? null) === (expected ?? null)
  }

  function matchesWhere(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, value]) =>
      key === '$or'
        ? (value as Row[]).some((branch) => matchesWhere(row, branch))
        : matchesValue(row[key], value),
    )
  }

  let findSpy: jest.SpyInstance

  beforeEach(() => {
    const tables = new Map<unknown, Row[]>([
      [CustomerEntity, [
        { id: COMPANY_ID, kind: 'company', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT },
        { id: PERSON_ID, kind: 'person', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT },
      ]],
      [CustomerDeal, [{ id: DEAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT }]],
      [SalesOrder, [{ id: ORDER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT }]],
      [SalesQuote, [{ id: QUOTE_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT }]],
      [CatalogProduct, [{ id: PRODUCT_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT }]],
      [CatalogProductVariant, [{ id: VARIANT_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT }]],
      [BusinessRule, [{ id: RULE_UUID, ruleId: 'CREDIT_LIMIT', version: 3, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, updatedAt: UPDATED_AT }]],
    ])
    findSpy = jest.spyOn(encryptionFind, 'findWithDecryption').mockImplementation(
      (async (_em: unknown, entity: unknown, where: unknown) =>
        (tables.get(entity) ?? []).filter((row) => matchesWhere(row, where as Row))) as never,
    )
  })

  afterEach(() => {
    findSpy.mockRestore()
  })

  function buildCoreContainer(opts: { includeSales?: boolean } = {}) {
    const rbacService = {
      userHasAllFeatures: jest.fn(async (subject: string, _required: string[], scope: { organizationId: string | null }) =>
        subject === ALLOWED_USER && scope.organizationId === ORG_ID),
    }
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ em: asValue({} as EntityManager), rbacService: asValue(rbacService) })
    registerCustomersDi(container as unknown as AppContainer)
    if (opts.includeSales !== false) registerSalesDi(container as unknown as AppContainer)
    registerCatalogDi(container as unknown as AppContainer)
    registerBusinessRulesDi(container)
    return container.createScope()
  }

  it.each([
    ['customers.company', `${COMPANY_ID}@${UPDATED_AT.toISOString()}`],
    ['customers.person', `${PERSON_ID}@${UPDATED_AT.toISOString()}`],
    ['customers.deal', `${DEAL_ID}@${UPDATED_AT.toISOString()}`],
    ['sales.order', `${ORDER_ID}@${UPDATED_AT.toISOString()}`],
    ['sales.quote', `${QUOTE_ID}@${UPDATED_AT.toISOString()}`],
    ['catalog.product', `${PRODUCT_ID}@${UPDATED_AT.toISOString()}`],
    ['catalog.variant', `${VARIANT_ID}@${UPDATED_AT.toISOString()}`],
    ['business_rules.rule', `CREDIT_LIMIT@${UPDATED_AT.toISOString()}`],
    ['business_rules.rule', `${RULE_UUID}@${UPDATED_AT.toISOString()}`],
  ])('passes evaluateReferenceExists for %s when principal is authorized in scope', async (resolver, ref) => {
    const scopeContainer = buildCoreContainer()
    const outcome = await evaluateReferenceExists(
      {
        output: findings([ref]),
        input: {},
        toolCalls: [],
        guardrailSetVersion: 'i1-core',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID, principal: { userId: ALLOWED_USER } },
        container: scopeContainer,
      },
      buildRule({ resolver }),
    )
    expect(outcome.check.result).toBe('pass')
    expect(outcome.blocked).toBe(false)
    expect(outcome.changed).toBe(false)
  })

  it('drops references on unauthorized principal, wrong organization, and version mismatch', async () => {
    const scopeContainer = buildCoreContainer()
    const denied = await evaluateReferenceExists(
      {
        output: findings([COMPANY_ID]),
        input: {},
        toolCalls: [],
        guardrailSetVersion: 'i1-core',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID, principal: { userId: DENIED_USER } },
        container: scopeContainer,
      },
      buildRule({ resolver: 'customers.company' }),
    )
    expect(denied.output).toEqual(findings([]))
    expect(denied.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[0].ruleId', reason: 'not_found' }],
      dropped: 1,
    })

    const wrongOrg = await evaluateReferenceExists(
      {
        output: findings([ORDER_ID]),
        input: {},
        toolCalls: [],
        guardrailSetVersion: 'i1-core',
        scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID, principal: { userId: ALLOWED_USER } },
        container: scopeContainer,
      },
      buildRule({ resolver: 'sales.order' }),
    )
    expect(wrongOrg.output).toEqual(findings([]))

    const wrongVersion = await evaluateReferenceExists(
      {
        output: findings(['CREDIT_LIMIT@999']),
        input: {},
        toolCalls: [],
        guardrailSetVersion: 'i1-core',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID, principal: { userId: ALLOWED_USER } },
        container: scopeContainer,
      },
      buildRule({ resolver: 'business_rules.rule' }),
    )
    expect(wrongVersion.check.evidence).toMatchObject({
      violations: [{ itemPath: 'findings[0].ruleId', reason: 'version_mismatch' }],
      dropped: 1,
    })
  })

  it('blocks with resolver_missing when an optional module (sales) is not registered', async () => {
    const scopeContainer = buildCoreContainer({ includeSales: false })
    const outcome = await evaluateReferenceExists(
      {
        output: findings([ORDER_ID]),
        input: {},
        toolCalls: [],
        guardrailSetVersion: 'i1-core',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID, principal: { userId: ALLOWED_USER } },
        container: scopeContainer,
      },
      buildRule({ resolver: 'sales.order' }),
    )
    expect(outcome.blocked).toBe(true)
    expect(outcome.check.result).toBe('block')
    expect(outcome.check.evidence).toMatchObject({ detail: 'resolver_missing' })
  })
})
