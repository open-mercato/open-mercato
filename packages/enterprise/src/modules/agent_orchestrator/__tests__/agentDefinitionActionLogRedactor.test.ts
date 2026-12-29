/** @jest-environment node */
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import type { ActionLogRedactorContext } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { agentDefinitionActionLogRedactor } from '../lib/authoring/agentDefinitionActionLogRedactor'
import { AGENT_DEFINITION_RESOURCE_KIND, AGENTS_AUTHOR_FEATURE } from '../lib/authoring/agentDefinitionValidation'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'

function makeEntry(overrides: Partial<ActionLog> = {}): ActionLog {
  return {
    id: 'log-1',
    resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
    resourceId: 'def-1',
    tenantId: TENANT,
    organizationId: ORG_A,
    snapshotBefore: {
      label: 'Before Label',
      instructions: 'SECRET BEFORE PROMPT',
      sampleInput: { email: 'secret@example.com' },
    },
    snapshotAfter: {
      label: 'After Label',
      instructions: 'SECRET AFTER PROMPT',
      sample_input: { dealId: 'deal-secret' },
      rows: [{ instructions: 'NESTED SECRET', label: 'Keep me' }],
    },
    changesJson: {
      instructions: { from: 'OLD SECRET', to: 'NEW SECRET' },
      sampleInput: { from: { a: 1 }, to: { a: 2 } },
      label: { from: 'Before Label', to: 'After Label' },
    },
    ...overrides,
  } as unknown as ActionLog
}

function makeCtx(opts: {
  viewerUserId?: string | null
  tenantId?: string | null
  hasAuthorByOrg?: Record<string, boolean>
  omitRbac?: boolean
  rbacThrows?: boolean
}): { ctx: ActionLogRedactorContext; userHasAllFeatures: jest.Mock } {
  const userHasAllFeatures = jest.fn(async (_userId: string, _features: string[], scope: { organizationId: string | null }) => {
    if (opts.rbacThrows) throw new Error('rbac unavailable')
    return Boolean(opts.hasAuthorByOrg?.[scope.organizationId ?? '__null__'])
  })
  const container = {
    hasRegistration: (name: string) => name === 'rbacService' && !opts.omitRbac,
    resolve: <R = unknown>(name: string): R => {
      if (name === 'rbacService' && !opts.omitRbac) {
        return { userHasAllFeatures } as unknown as R
      }
      throw new Error(`unregistered: ${name}`)
    },
  }
  return {
    ctx: {
      container,
      em: {} as never,
      tenantId: opts.tenantId === undefined ? TENANT : opts.tenantId,
      organizationId: ORG_A,
      viewerUserId: opts.viewerUserId === undefined ? USER : opts.viewerUserId,
    },
    userHasAllFeatures,
  }
}

describe('agentDefinitionActionLogRedactor', () => {
  it('masks instructions, sampleInput, and sample_input for viewers without agents.author', async () => {
    const { ctx, userHasAllFeatures } = makeCtx({ hasAuthorByOrg: { [ORG_A]: false } })
    const entry = makeEntry()
    const [redacted] = await agentDefinitionActionLogRedactor.redact([entry], ctx)

    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, [AGENTS_AUTHOR_FEATURE], {
      tenantId: TENANT,
      organizationId: ORG_A,
    })
    expect(redacted.snapshotBefore).toEqual({
      label: 'Before Label',
      instructions: '[REDACTED]',
      sampleInput: '[REDACTED]',
    })
    expect(redacted.snapshotAfter).toEqual({
      label: 'After Label',
      instructions: '[REDACTED]',
      sample_input: '[REDACTED]',
      rows: [{ instructions: '[REDACTED]', label: 'Keep me' }],
    })
    expect(redacted.changesJson).toEqual({
      instructions: { from: '[REDACTED]', to: '[REDACTED]' },
      sampleInput: { from: '[REDACTED]', to: '[REDACTED]' },
      label: { from: 'Before Label', to: 'After Label' },
    })
    // Original entry is not mutated
    expect((entry.snapshotBefore as Record<string, unknown>).instructions).toBe('SECRET BEFORE PROMPT')
  })

  it('preserves unredacted instructions and sampleInput for callers holding agents.author', async () => {
    const { ctx } = makeCtx({ hasAuthorByOrg: { [ORG_A]: true } })
    const entry = makeEntry()
    const [result] = await agentDefinitionActionLogRedactor.redact([entry], ctx)
    expect(result).toBe(entry)
    expect((result.snapshotBefore as Record<string, unknown>).instructions).toBe('SECRET BEFORE PROMPT')
  })

  it('masks complete sample snapshots independently of their property names', async () => {
    const { ctx } = makeCtx({ hasAuthorByOrg: { [ORG_A]: false } })
    const sample = { from: 'source', to: 'destination', details: { label: 'private sample' } }
    const entry = makeEntry({
      snapshotBefore: { sampleInput: sample },
      snapshotAfter: { rows: [{ sample_input: sample }] },
    })

    const [redacted] = await agentDefinitionActionLogRedactor.redact([entry], ctx)

    expect(redacted.snapshotBefore).toEqual({ sampleInput: '[REDACTED]' })
    expect(redacted.snapshotAfter).toEqual({ rows: [{ sample_input: '[REDACTED]' }] })
    expect(entry.snapshotBefore).toEqual({ sampleInput: sample })
  })

  it('masks complete sensitive change values when they contain additional properties', async () => {
    const { ctx } = makeCtx({ hasAuthorByOrg: { [ORG_A]: false } })
    const entry = makeEntry({
      changesJson: {
        sampleInput: { from: 'source', to: 'destination', details: { label: 'private sample' } },
      },
    })

    const [redacted] = await agentDefinitionActionLogRedactor.redact([entry], ctx)

    expect(redacted.changesJson).toEqual({ sampleInput: '[REDACTED]' })
  })

  it('preserves null endpoints while masking sensitive change pairs', async () => {
    const { ctx } = makeCtx({ hasAuthorByOrg: { [ORG_A]: false } })
    const entry = makeEntry({
      changesJson: { sampleInput: { from: null, to: { label: 'private sample' } } },
    })

    const [redacted] = await agentDefinitionActionLogRedactor.redact([entry], ctx)

    expect(redacted.changesJson).toEqual({ sampleInput: { from: null, to: '[REDACTED]' } })
  })

  it('memoizes RBAC lookups per organization across a batch and leaves unrelated resources untouched', async () => {
    const { ctx, userHasAllFeatures } = makeCtx({ hasAuthorByOrg: { [ORG_A]: true, [ORG_B]: false } })
    const otherEntry = makeEntry({ id: 'log-other', resourceKind: 'customers.person' })
    const entries = [
      makeEntry({ id: 'log-a1', organizationId: ORG_A }),
      makeEntry({ id: 'log-a2', organizationId: ORG_A }),
      makeEntry({ id: 'log-b1', organizationId: ORG_B }),
      otherEntry,
    ]
    const results = await agentDefinitionActionLogRedactor.redact(entries, ctx)

    expect(userHasAllFeatures).toHaveBeenCalledTimes(2)
    expect((results[0].snapshotBefore as Record<string, unknown>).instructions).toBe('SECRET BEFORE PROMPT')
    expect((results[1].snapshotBefore as Record<string, unknown>).instructions).toBe('SECRET BEFORE PROMPT')
    expect((results[2].snapshotBefore as Record<string, unknown>).instructions).toBe('[REDACTED]')
    expect(results[3]).toBe(otherEntry)
  })

  it.each([
    ['null viewerUserId', { viewerUserId: null }],
    ['missing rbacService', { omitRbac: true }],
    ['rbacService throws', { rbacThrows: true }],
  ])('fails closed and redacts when %s', async (_label, opts) => {
    const { ctx } = makeCtx(opts)
    const [redacted] = await agentDefinitionActionLogRedactor.redact([makeEntry()], ctx)
    expect((redacted.snapshotBefore as Record<string, unknown>).instructions).toBe('[REDACTED]')
    expect((redacted.snapshotBefore as Record<string, unknown>).sampleInput).toBe('[REDACTED]')
  })
})
