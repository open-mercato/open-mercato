/** @jest-environment node */
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import {
  registerActionLogRedactor,
  type ActionLogRedactorContext,
} from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { CommandBus, registerCommand, unregisterCommand } from '@open-mercato/shared/lib/commands'
import { agentDefinitionActionLogRedactor } from '../lib/authoring/agentDefinitionActionLogRedactor'
import { AGENT_DEFINITION_RESOURCE_KIND, AGENTS_AUTHOR_FEATURE } from '../lib/authoring/agentDefinitionValidation'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()
const mockLoadAuditLogDisplayMaps = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...args),
}))

jest.mock('@open-mercato/core/modules/audit_logs/api/audit-logs/display', () => ({
  loadAuditLogDisplayMaps: (...args: unknown[]) => mockLoadAuditLogDisplayMaps(...args),
}))

import { GET as listAuditActions } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/route'
import { GET as exportAuditActions } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/export/route'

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

  it('redacts dotted keys starting with instructions., sampleInput., and sample_input. while preserving null endpoints', async () => {
    const { ctx } = makeCtx({ hasAuthorByOrg: { [ORG_A]: false } })
    const entry = makeEntry({
      changesJson: {
        'instructions.system': { from: 'OLD_INSTR_PART', to: 'NEW_INSTR_PART' },
        'sampleInput.secret': { from: 'OLD_SAMPLE_SECRET', to: 'NEW_SAMPLE_SECRET' },
        'sampleInput.nested.token': { from: null, to: 'ADDED_NESTED_TOKEN' },
        'sample_input.apiKey': { from: 'OLD_SNAKE_KEY', to: undefined },
        'draft.sampleInput.deep': { from: 'OLD_DRAFT_DEEP', to: 'NEW_DRAFT_DEEP' },
        label: { from: 'Before Label', to: 'After Label' },
        'modelSettings.temperature': { from: 0.2, to: 0.5 },
      },
    })

    const [redacted] = await agentDefinitionActionLogRedactor.redact([entry], ctx)

    expect(redacted.changesJson).toEqual({
      'instructions.system': { from: '[REDACTED]', to: '[REDACTED]' },
      'sampleInput.secret': { from: '[REDACTED]', to: '[REDACTED]' },
      'sampleInput.nested.token': { from: null, to: '[REDACTED]' },
      'sample_input.apiKey': { from: '[REDACTED]', to: undefined },
      'draft.sampleInput.deep': { from: '[REDACTED]', to: '[REDACTED]' },
      label: { from: 'Before Label', to: 'After Label' },
      'modelSettings.temperature': { from: 0.2, to: 0.5 },
    })
  })

  it('redacts CommandBus-computed dotted nested changes across real audit list and CSV export routes', async () => {
    const commandId = 'test.agent_definition.nested_redaction_update'
    const recordedLogs: ActionLog[] = []

    registerCommand({
      id: commandId,
      execute: async () => ({ id: 'def-nested-1' }),
      buildLog: async () => ({
        actionLabel: 'Update UI agent definition',
        resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
        resourceId: 'def-nested-1',
        tenantId: TENANT,
        organizationId: ORG_A,
        snapshotBefore: {
          label: 'Before Label',
          instructions: { system: 'OLD_INSTR_NESTED_SECRET' },
          sampleInput: { secret: 'OLD_SAMPLE_DOT_SECRET', nested: { token: 'OLD_NESTED_TOKEN' } },
          sample_input: { apiKey: 'OLD_SNAKE_DOT_SECRET' },
        },
        snapshotAfter: {
          label: 'After Label',
          instructions: { system: 'NEW_INSTR_NESTED_SECRET' },
          sampleInput: { secret: 'NEW_SAMPLE_DOT_SECRET', nested: { token: 'NEW_NESTED_TOKEN' } },
          sample_input: { apiKey: 'NEW_SNAKE_DOT_SECRET' },
        },
      }),
    })

    try {
      const busContainer = createContainer({ injectionMode: InjectionMode.CLASSIC })
      busContainer.register({
        actionLogService: asValue({
          log: async (input: Record<string, unknown>) => {
            const entry = {
              id: 'action-nested-1',
              commandId: String(input.commandId ?? commandId),
              actionLabel: String(input.actionLabel ?? 'Update UI agent definition'),
              actorUserId: USER,
              tenantId: TENANT,
              organizationId: ORG_A,
              resourceKind: String(input.resourceKind ?? AGENT_DEFINITION_RESOURCE_KIND),
              resourceId: String(input.resourceId ?? 'def-nested-1'),
              createdAt: new Date('2026-12-29T12:00:00.000Z'),
              contextJson: null,
              snapshotBefore: input.snapshotBefore ?? null,
              snapshotAfter: input.snapshotAfter ?? null,
              changesJson: input.changes ?? null,
            } as unknown as ActionLog
            recordedLogs.push(entry)
            return entry
          },
        }),
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn() }),
      })

      const bus = new CommandBus()
      await bus.execute(commandId, {
        input: {},
        ctx: {
          container: busContainer,
          auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
          organizationScope: null,
          selectedOrganizationId: ORG_A,
          organizationIds: [ORG_A],
        },
      })

      expect(recordedLogs).toHaveLength(1)
      expect(recordedLogs[0].changesJson).toEqual({
        label: { from: 'Before Label', to: 'After Label' },
        'instructions.system': { from: 'OLD_INSTR_NESTED_SECRET', to: 'NEW_INSTR_NESTED_SECRET' },
        'sampleInput.secret': { from: 'OLD_SAMPLE_DOT_SECRET', to: 'NEW_SAMPLE_DOT_SECRET' },
        'sampleInput.nested.token': { from: 'OLD_NESTED_TOKEN', to: 'NEW_NESTED_TOKEN' },
        'sample_input.apiKey': { from: 'OLD_SNAKE_DOT_SECRET', to: 'NEW_SNAKE_DOT_SECRET' },
      })

      const setupRouteMocks = (hasAuthorFeature: boolean) => {
        mockGetAuthFromRequest.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG_A })
        mockResolveFeatureCheckContext.mockResolvedValue({
          organizationId: ORG_A,
          scope: { allowedIds: [ORG_A], filterIds: [ORG_A], selectedId: ORG_A },
        })
        mockLoadAuditLogDisplayMaps.mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })

        const routeContainer = createContainer({ injectionMode: InjectionMode.CLASSIC })
        routeContainer.register({
          em: asValue({}),
          rbacService: asValue({
            userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) => {
              if (required.includes(AGENTS_AUTHOR_FEATURE)) return hasAuthorFeature
              return true
            }),
            resolveFeatureOrganizationAccess: jest.fn(async () => ({
              allowed: true,
              organizationIds: [ORG_A],
            })),
          }),
          actionLogService: asValue({
            list: jest.fn(async () => ({
              items: recordedLogs,
              total: recordedLogs.length,
              page: 1,
              pageSize: 50,
              totalPages: 1,
            })),
            log: jest.fn(async () => ({ id: 'export-audit-1' })),
          }),
        })
        registerActionLogRedactor(routeContainer, agentDefinitionActionLogRedactor)
        mockCreateRequestContainer.mockResolvedValue(routeContainer)
      }

      const secrets = [
        'OLD_INSTR_NESTED_SECRET',
        'NEW_INSTR_NESTED_SECRET',
        'OLD_SAMPLE_DOT_SECRET',
        'NEW_SAMPLE_DOT_SECRET',
        'OLD_NESTED_TOKEN',
        'NEW_NESTED_TOKEN',
        'OLD_SNAKE_DOT_SECRET',
        'NEW_SNAKE_DOT_SECRET',
      ]

      // Non-author viewer: list and CSV export redact all dotted from/to values
      setupRouteMocks(false)
      const listRes = await listAuditActions(new Request('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(listRes.status).toBe(200)
      const listText = await listRes.text()
      const listBody = JSON.parse(listText) as { items: Array<{ changes: Record<string, unknown> }> }
      expect(listBody.items[0]?.changes).toEqual({
        label: { from: 'Before Label', to: 'After Label' },
        'instructions.system': { from: '[REDACTED]', to: '[REDACTED]' },
        'sampleInput.secret': { from: '[REDACTED]', to: '[REDACTED]' },
        'sampleInput.nested.token': { from: '[REDACTED]', to: '[REDACTED]' },
        'sample_input.apiKey': { from: '[REDACTED]', to: '[REDACTED]' },
      })

      const exportRes = await exportAuditActions(new Request('http://localhost/api/audit_logs/audit-logs/actions/export'))
      expect(exportRes.status).toBe(200)
      const exportText = await exportRes.text()
      for (const secret of secrets) {
        expect(listText).not.toContain(secret)
        expect(exportText).not.toContain(secret)
      }
      expect(exportText).toContain('[REDACTED]')
      expect(exportText).toContain('After Label')

      // Author viewer: list and CSV export retain unredacted values
      setupRouteMocks(true)
      const authorListRes = await listAuditActions(new Request('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(authorListRes.status).toBe(200)
      const authorListText = await authorListRes.text()
      expect(authorListText).toContain('NEW_SAMPLE_DOT_SECRET')

      const authorExportRes = await exportAuditActions(
        new Request('http://localhost/api/audit_logs/audit-logs/actions/export'),
      )
      expect(authorExportRes.status).toBe(200)
      const authorExportText = await authorExportRes.text()
      expect(authorExportText).toContain('NEW_SAMPLE_DOT_SECRET')
    } finally {
      unregisterCommand(commandId)
    }
  })
})
