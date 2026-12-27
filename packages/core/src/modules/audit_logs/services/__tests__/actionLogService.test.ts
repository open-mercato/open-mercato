import { ActionLogService, SCHEMA_UUID_REGEX } from '../actionLogService'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { uuid } from '@open-mercato/core/modules/audit_logs/data/validators'
import {
  buildActionLogQueryHarness,
  type ActionLogQueryRow,
} from './actionLogServiceQueryHarness'

type OrGroup = { __group: 'or'; children: unknown[] }
type ExpressionBuilderMock = ((...args: unknown[]) => unknown) & {
  and: (children: unknown[]) => unknown
  or: (children: unknown[]) => unknown
}
type WhereCallback = (eb: ExpressionBuilderMock) => unknown
type FakeQueryBuilder = {
  selectAll: () => FakeQueryBuilder
  where: (...args: unknown[]) => FakeQueryBuilder
  orderBy: () => FakeQueryBuilder
  _state: { wheres: WhereCallback[] }
}

describe('ActionLogService.updateTransactionalContext', () => {
  it('updates only the scoped managed row context through the owning flush path', async () => {
    const correctScope = { id: 'log-1', tenantId: 'tenant-1', organizationId: 'org-1' }
    const managed = { ...correctScope, contextJson: { source: 'ui' }, commandPayload: { label: 'existing' } }
    const findOne = jest.fn(async (_entity, where) =>
      where.tenantId === correctScope.tenantId && where.organizationId === correctScope.organizationId ? managed : null)
    const flush = jest.fn(async () => {
      expect(managed).toMatchObject({ contextJson: { source: 'ui', extensions: {} }, commandPayload: { label: 'existing' } })
    })
    const em = { findOne, flush, isInTransaction: () => true } as unknown as ConstructorParameters<typeof ActionLogService>[0]
    const actionLogs = new ActionLogService(em)
    const context = { source: 'ui', extensions: {} }
    await expect(actionLogs.updateTransactionalContext({ ...correctScope, tenantId: 'other-tenant', context }, em)).resolves.toBe(false)
    expect(flush).not.toHaveBeenCalled()
    await expect(actionLogs.updateTransactionalContext({ ...correctScope, context }, em)).resolves.toBe(true)
    expect(findOne).toHaveBeenLastCalledWith(ActionLog, correctScope, undefined)
    expect(flush).toHaveBeenCalledTimes(1)
  })
})

function buildServiceForQueryInspection(): {
  service: ActionLogService
  build: (query: Record<string, unknown>) => { orGroup: OrGroup | null }
} {
  const fakeKysely = {
    selectFrom(_table: string) {
      const state: FakeQueryBuilder['_state'] = { wheres: [] }
      const builder: FakeQueryBuilder = {
        selectAll: () => builder,
        where: (...args: unknown[]) => {
          if (typeof args[0] === 'function') {
            state.wheres.push(args[0] as WhereCallback)
          }
          return builder
        },
        orderBy: () => builder,
        _state: state,
      }
      return builder
    },
  }
  const fakeEm = { getKysely: () => fakeKysely }
  const service = new ActionLogService(fakeEm as unknown as ConstructorParameters<typeof ActionLogService>[0])
  const serviceWithPrivate = service as unknown as {
    buildListQuery: (scope: Record<string, unknown>, parsed: Record<string, unknown>) => FakeQueryBuilder
    parseListQuery: (query: Record<string, unknown>) => Record<string, unknown>
    scopeFromListQuery: (parsed: Record<string, unknown>) => Record<string, unknown>
  }
  return {
    service,
    build: (query) => {
      const parsed = serviceWithPrivate.parseListQuery(query)
      const builder = serviceWithPrivate.buildListQuery(serviceWithPrivate.scopeFromListQuery(parsed), parsed)
      let orGroup: OrGroup | null = null
      const ebMock = ((..._args: unknown[]) => ({ __leaf: true })) as ExpressionBuilderMock
      ebMock.and = (children: unknown[]) => ({ __group: 'and', children })
      ebMock.or = (children: unknown[]) => {
        const group: OrGroup = { __group: 'or', children }
        orGroup = group
        return group
      }
      for (const w of builder._state.wheres) {
        try {
          w(ebMock)
        } catch {
          continue
        }
      }
      return { orGroup }
    },
  }
}

describe('ActionLogService.buildListQuery - related resource filter', () => {
  it('adds a generic related-resource OR branch with includeRelated', () => {
    const { build } = buildServiceForQueryInspection()
    const { orGroup } = build({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      resourceKind: 'customers.deal',
      resourceId: 'deal-1',
      includeRelated: true,
    })
    expect(orGroup).not.toBeNull()
    expect(orGroup!.children.length).toBe(3)
  })

  it('uses the same related-resource branch for non-deal resources with includeRelated', () => {
    const { build } = buildServiceForQueryInspection()
    const { orGroup } = build({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      resourceKind: 'customers.person',
      resourceId: 'person-1',
      includeRelated: true,
    })
    expect(orGroup).not.toBeNull()
    expect(orGroup!.children.length).toBe(3)
  })

  it('emits no OR group when includeRelated is false for deals', () => {
    const { build } = buildServiceForQueryInspection()
    const { orGroup } = build({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      resourceKind: 'customers.deal',
      resourceId: 'deal-1',
      includeRelated: false,
    })
    expect(orGroup).toBeNull()
  })
})

describe('ActionLogService normalizeInput', () => {
  it('maps optional strings to undefined and parent fields to null', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      normalizeInput: (input: Record<string, unknown>) => Record<string, unknown>
    }
    const normalized = serviceWithPrivateAccess.normalizeInput({
      commandId: 'cmd-1',
      actionLabel: null,
      resourceKind: '',
      resourceId: undefined,
      undoToken: null,
      parentResourceKind: '',
      parentResourceId: undefined,
      relatedResourceKind: 'customers.deal',
      relatedResourceId: 'deal-1',
    })

    expect(normalized.actionLabel).toBeUndefined()
    expect(normalized.resourceKind).toBeUndefined()
    expect(normalized.resourceId).toBeUndefined()
    expect(normalized.undoToken).toBeUndefined()
    expect(normalized.parentResourceKind).toBeNull()
    expect(normalized.parentResourceId).toBeNull()
    expect(normalized.relatedResourceKind).toBe('customers.deal')
    expect(normalized.relatedResourceId).toBe('deal-1')
  })

  it('defaults related resource fields to null when fallback normalization receives no input', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      normalizeInput: (input: null) => Record<string, unknown>
    }
    const normalized = serviceWithPrivateAccess.normalizeInput(null)

    expect(normalized.relatedResourceKind).toBeNull()
    expect(normalized.relatedResourceId).toBeNull()
  })

  it('normalizes onBehalfOfUserId: keeps a valid uuid, defaults null otherwise (Wave 4 P2)', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      normalizeInput: (input: Record<string, unknown> | null) => Record<string, unknown>
    }

    // Additive default: absent on-behalf-of is null (existing rows/readers unaffected).
    expect(serviceWithPrivateAccess.normalizeInput(null).onBehalfOfUserId).toBeNull()
    expect(serviceWithPrivateAccess.normalizeInput({ commandId: 'cmd' }).onBehalfOfUserId).toBeNull()
    expect(serviceWithPrivateAccess.normalizeInput({
      commandId: 'cmd',
      onBehalfOfUserId: '33333333-3333-4333-8333-333333333333',
    }).onBehalfOfUserId).toBe('33333333-3333-4333-8333-333333333333')
  })

  it('normalizes only UUID actor ids into the uuid-backed actor column', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      normalizeInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    expect(serviceWithPrivateAccess.normalizeInput({
      commandId: 'example.todos.create',
      actorUserId: 'system:example_customers_sync:outbound',
    }).actorUserId).toBeNull()

    expect(serviceWithPrivateAccess.normalizeInput({
      commandId: 'customers.people.update',
      actorUserId: '11111111-1111-4111-8111-111111111111',
    }).actorUserId).toBe('11111111-1111-4111-8111-111111111111')

    expect(serviceWithPrivateAccess.normalizeInput({
      commandId: 'api.something',
      actorUserId: 'api_key:22222222-2222-4222-8222-222222222222',
    }).actorUserId).toBe('22222222-2222-4222-8222-222222222222')

    expect(serviceWithPrivateAccess.normalizeInput({
      commandId: 'test',
      actorUserId: 'not-a-uuid',
    }).actorUserId).toBeNull()
  })

  it('rejects non-UUID actorUserId so system-originated commands (sync workers, scheduler) never blow up the action log driver with `invalid input syntax for type uuid`', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      normalizeInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const systemSub = serviceWithPrivateAccess.normalizeInput({
      commandId: 'example.todos.create',
      actorUserId: 'system:example_customers_sync:outbound',
    })
    expect(systemSub.actorUserId).toBeNull()

    const realUser = serviceWithPrivateAccess.normalizeInput({
      commandId: 'customers.people.update',
      actorUserId: '11111111-1111-4111-8111-111111111111',
    })
    expect(realUser.actorUserId).toBe('11111111-1111-4111-8111-111111111111')

    const apiKey = serviceWithPrivateAccess.normalizeInput({
      commandId: 'api.something',
      actorUserId: 'api_key:22222222-2222-4222-8222-222222222222',
    })
    expect(apiKey.actorUserId).toBe('22222222-2222-4222-8222-222222222222')

    const garbage = serviceWithPrivateAccess.normalizeInput({
      commandId: 'test',
      actorUserId: 'not-a-uuid',
    })
    expect(garbage.actorUserId).toBeNull()
  })

  it('keeps the system actor identifier in the log context instead of discarding it', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const parsed = serviceWithPrivateAccess.parseCreateInput({
      commandId: 'example.todos.create',
      actorUserId: 'system:example_customers_sync:outbound',
      tenantId: '33333333-3333-4333-8333-333333333333',
    })

    expect(parsed.actorUserId).toBeNull()
    expect(parsed.context).toEqual({ systemActor: 'system:example_customers_sync:outbound' })
    expect(parsed.tenantId).toBe('33333333-3333-4333-8333-333333333333')
  })

  it('merges the system actor into an existing context without clobbering it', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const parsed = serviceWithPrivateAccess.parseCreateInput({
      commandId: 'scheduler.schedules.run',
      actorUserId: 'system:scheduler',
      context: { source: 'system', scheduleId: 'schedule-1' },
    })

    expect(parsed.context).toEqual({
      source: 'system',
      scheduleId: 'schedule-1',
      systemActor: 'system:scheduler',
    })
  })

  it('persists canonical user and api-key subjects without changing the UUID actor column', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const realUser = serviceWithPrivateAccess.parseCreateInput({
      commandId: 'customers.people.update',
      actorUserId: '11111111-1111-4111-8111-111111111111',
    })
    expect(realUser.actorUserId).toBe('11111111-1111-4111-8111-111111111111')
    expect(realUser.context).toEqual({ actorSubject: '11111111-1111-4111-8111-111111111111' })

    const apiKey = serviceWithPrivateAccess.parseCreateInput({
      commandId: 'api.something',
      actorUserId: 'api_key:22222222-2222-4222-8222-222222222222',
    })
    expect(apiKey.actorUserId).toBe('22222222-2222-4222-8222-222222222222')
    expect(apiKey.context).toEqual({ actorSubject: 'api_key:22222222-2222-4222-8222-222222222222' })
  })

  it('marks a system-originated entry as a system source while keeping the actor column null', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
      createLogEntity: (
        fork: { create: (_entity: unknown, payload: Record<string, unknown>) => Record<string, unknown> },
        query: Record<string, unknown>,
      ) => Record<string, unknown>
    }

    const parsed = serviceWithPrivateAccess.parseCreateInput({
      commandId: 'example.todos.create',
      actorUserId: 'system:example_customers_sync:outbound',
    })
    const created = serviceWithPrivateAccess.createLogEntity({
      create: (_entity, payload) => payload,
    }, parsed)

    expect(created.actorUserId).toBeNull()
    expect(created.sourceKey).toBe('system')
    expect(created.contextJson).toEqual({ systemActor: 'system:example_customers_sync:outbound' })
  })

  it('keeps every actor id the create schema accepts in the uuid-backed actor column', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const schemaAcceptedActors = [
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '01900000-0000-7000-8000-000000000000',
      '44444444-4444-6444-8444-444444444444',
      '11111111-1111-4111-8111-111111111111',
    ]

    for (const actorUserId of schemaAcceptedActors) {
      const parsed = serviceWithPrivateAccess.parseCreateInput({
        commandId: 'scheduler.schedules.run',
        actorUserId,
      })

      expect(parsed.actorUserId).toBe(actorUserId)
      expect(parsed.context).toEqual({ actorSubject: actorUserId })
    }
  })

  it('leaves the scheduler system actor queryable so undo and redo keep resolving its entries', () => {
    const schedulerSystemActorId = '00000000-0000-0000-0000-000000000000'
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
      createLogEntity: (
        fork: { create: (_entity: unknown, payload: Record<string, unknown>) => Record<string, unknown> },
        query: Record<string, unknown>,
      ) => Record<string, unknown>
    }

    const created = serviceWithPrivateAccess.createLogEntity({
      create: (_entity, payload) => payload,
    }, serviceWithPrivateAccess.parseCreateInput({
      commandId: 'scheduler.schedules.run',
      actorUserId: schedulerSystemActorId,
    }))

    expect(created.actorUserId).toBe(schedulerSystemActorId)
    expect(created.sourceKey).toBe('ui')
    expect(created.contextJson).toEqual({ actorSubject: schedulerSystemActorId })
  })

  it('drops an unrecognized actor instead of recording it as an automated principal', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
      createLogEntity: (
        fork: { create: (_entity: unknown, payload: Record<string, unknown>) => Record<string, unknown> },
        query: Record<string, unknown>,
      ) => Record<string, unknown>
    }

    for (const actorUserId of ['not-a-uuid', 'system:', 'api_key:not-a-uuid']) {
      const parsed = serviceWithPrivateAccess.parseCreateInput({
        commandId: 'example.todos.create',
        actorUserId,
      })
      const created = serviceWithPrivateAccess.createLogEntity({
        create: (_entity, payload) => payload,
      }, parsed)

      expect(created.actorUserId).toBeNull()
      expect(created.sourceKey).toBe('system')
      expect(created.contextJson).toBeNull()
    }
  })

  it('unwraps an api key actor to any uuid the create schema accepts, not only v4', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const wrappedActors = [
      '00000000-0000-0000-0000-000000000000',
      '01900000-0000-7000-8000-000000000000',
      '22222222-2222-4222-8222-222222222222',
    ]

    for (const actorUserId of wrappedActors) {
      const parsed = serviceWithPrivateAccess.parseCreateInput({
        commandId: 'api.something',
        actorUserId: `api_key:${actorUserId}`,
      })

      expect(parsed.actorUserId).toBe(actorUserId)
      expect(parsed.context).toEqual({ actorSubject: `api_key:${actorUserId}` })
    }
  })

  it('trims a padded actor id into the actor column rather than treating it as a system actor', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const parsed = serviceWithPrivateAccess.parseCreateInput({
      commandId: 'customers.people.update',
      actorUserId: '  11111111-1111-4111-8111-111111111111  ',
    })

    expect(parsed.actorUserId).toBe('11111111-1111-4111-8111-111111111111')
    expect(parsed.context).toEqual({ actorSubject: '11111111-1111-4111-8111-111111111111' })
  })

  it('caps the preserved system actor identifier so a corrupted subject cannot bloat the context column', () => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivateAccess = service as unknown as {
      parseCreateInput: (input: Record<string, unknown>) => Record<string, unknown>
    }

    const parsed = serviceWithPrivateAccess.parseCreateInput({
      commandId: 'example.todos.create',
      actorUserId: `system:${'a'.repeat(600)}`,
    })

    expect(parsed.actorUserId).toBeNull()
    expect((parsed.context as Record<string, unknown>).systemActor).toBe(`system:${'a'.repeat(248)}`)
  })

  it('keeps the zod-runtime-missing fallback regex in parity with the create schema', () => {
    const candidates = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-1222-8222-222222222222',
      '33333333-3333-5333-9333-333333333333',
      '44444444-4444-6444-a444-444444444444',
      '01900000-0000-7000-8000-000000000000',
      '55555555-5555-8555-b555-555555555555',
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '66666666-6666-9666-8666-666666666666',
      '77777777-7777-4777-7777-777777777777',
      '11111111-1111-4111-8111-11111111111',
      'system:example_customers_sync:outbound',
      'not-a-uuid',
      '',
    ]

    for (const candidate of candidates) {
      expect([candidate, SCHEMA_UUID_REGEX.test(candidate)])
        .toEqual([candidate, uuid.safeParse(candidate).success])
    }
  })

  it('populates projection columns when creating a log entity', () => {
    const service = new ActionLogService(
      {} as unknown as ConstructorParameters<typeof ActionLogService>[0],
      { isEnabled: () => true } as unknown as ConstructorParameters<typeof ActionLogService>[1],
    )

    const serviceWithPrivateAccess = service as unknown as {
      createLogEntity: (
        fork: { create: (_entity: unknown, payload: Record<string, unknown>) => Record<string, unknown> },
        query: Record<string, unknown>,
      ) => Record<string, unknown>
    }

    const created = serviceWithPrivateAccess.createLogEntity({
      create: (_entity, payload) => payload,
    }, {
      actorUserId: 'user-1',
      actionLabel: 'Update company',
      changes: {
        'entity.displayName': { from: 'Acme', to: 'Copperleaf' },
      },
      commandId: 'customers.companies.update',
      context: {
        source: 'ui',
      },
      createdAt: new Date('2026-04-12T10:00:00.000Z'),
      executionState: 'done',
      organizationId: 'org-1',
      resourceId: 'company-1',
      resourceKind: 'customers.company',
      relatedResourceKind: 'customers.deal',
      relatedResourceId: 'deal-1',
      snapshotBefore: { entity: { displayName: 'Acme' } },
      tenantId: 'tenant-1',
    })

    expect(created.actionType).toBe('edit')
    expect(created.sourceKey).toBe('ui')
    expect(created.changedFields).toEqual(['entity.displayName'])
    expect(created.primaryChangedField).toBe('entity.displayName')
    expect(created.relatedResourceKind).toBe('customers.deal')
    expect(created.relatedResourceId).toBe('deal-1')
    expect(created.correlationKeys).toEqual([])
  })

  it('populates correlation keys from context.correlation when creating a log entity', () => {
    const service = new ActionLogService(
      {} as unknown as ConstructorParameters<typeof ActionLogService>[0],
    )
    const serviceWithPrivateAccess = service as unknown as {
      createLogEntity: (
        fork: { create: (_entity: unknown, payload: Record<string, unknown>) => Record<string, unknown> },
        query: Record<string, unknown>,
      ) => Record<string, unknown>
    }

    const created = serviceWithPrivateAccess.createLogEntity({
      create: (_entity, payload) => payload,
    }, {
      commandId: 'customers.deals.update',
      context: {
        source: 'agent',
        correlation: { proposalId: 'prop-1', agentRunId: 'run-1', note: 'free text here' },
      },
      executionState: 'done',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    })

    expect(created.correlationKeys).toEqual(['agentRunId:run-1', 'proposalId:prop-1'])
    expect(created.contextJson).toEqual({
      source: 'agent',
      correlation: { proposalId: 'prop-1', agentRunId: 'run-1', note: 'free text here' },
    })
  })
})

describe('ActionLogService.backfillProjections - correlation keys', () => {
  function buildBackfillService(rows: Record<string, unknown>[]) {
    const updates: Array<{ values: Record<string, unknown>; id: unknown }> = []
    let served = false
    const selectBuilder = {
      select: () => selectBuilder,
      where: () => selectBuilder,
      orderBy: () => selectBuilder,
      limit: () => selectBuilder,
      execute: async () => {
        if (served) return []
        served = true
        return rows
      },
    }
    const fakeKysely = {
      selectFrom: () => selectBuilder,
      updateTable: () => ({
        set: (values: Record<string, unknown>) => ({
          where: (_column: string, _operator: string, id: unknown) => ({
            execute: async () => {
              updates.push({ values, id })
            },
          }),
        }),
      }),
    }
    const service = new ActionLogService(
      { getKysely: () => fakeKysely } as unknown as ConstructorParameters<typeof ActionLogService>[0],
    )
    return { service, updates }
  }

  const baseRow = {
    tenant_id: 'tenant-1',
    organization_id: 'org-1',
    actor_user_id: null,
    command_id: 'customers.deals.update',
    action_label: null,
    snapshot_before: null,
    changes_json: null,
    action_type: 'edit',
    source_key: 'agent',
    changed_fields: [],
    primary_changed_field: null,
    created_at: new Date('2026-10-01T00:00:00.000Z'),
  }

  it('fills correlation_keys for rows whose context carries correlation ids', async () => {
    const { service, updates } = buildBackfillService([
      {
        ...baseRow,
        id: 'log-1',
        correlation_keys: null,
        context_json: { source: 'agent', correlation: { agentRunId: 'run-1' } },
      },
    ])

    const result = await service.backfillProjections()

    expect(result).toEqual({ errors: 0, scanned: 1, skipped: 0, updated: 1 })
    expect(updates).toHaveLength(1)
    expect(updates[0].id).toBe('log-1')
    expect(updates[0].values.correlation_keys).toEqual(['agentRunId:run-1'])
  })

  it('skips rows whose correlation keys already match and marks uncorrelated rows as computed', async () => {
    const { service, updates } = buildBackfillService([
      {
        ...baseRow,
        id: 'log-2',
        correlation_keys: ['agentRunId:run-2'],
        context_json: { source: 'agent', correlation: { agentRunId: 'run-2' } },
      },
      {
        ...baseRow,
        id: 'log-3',
        correlation_keys: null,
        context_json: { source: 'agent' },
      },
    ])

    const result = await service.backfillProjections({ batchSize: 10 })

    expect(result).toEqual({ errors: 0, scanned: 2, skipped: 1, updated: 1 })
    expect(updates).toHaveLength(1)
    expect(updates[0].id).toBe('log-3')
    expect(updates[0].values.correlation_keys).toEqual([])
  })

  it('leaves an uncorrelated row alone once its empty projection is stored', async () => {
    const { service, updates } = buildBackfillService([
      {
        ...baseRow,
        id: 'log-4',
        correlation_keys: [],
        context_json: { source: 'agent' },
      },
    ])

    const result = await service.backfillProjections()

    expect(result).toEqual({ errors: 0, scanned: 1, skipped: 1, updated: 0 })
    expect(updates).toHaveLength(0)
  })
})

describe('ActionLogService.backfillProjections - query scoping and cursor', () => {
  type Pred = (row: Record<string, unknown>) => boolean

  function compare(cell: unknown, op: string, value: unknown): boolean {
    const left = cell instanceof Date ? cell.getTime() : cell
    const right = value instanceof Date ? value.getTime() : value
    if (op === 'is') return cell === null || cell === undefined
    if (op === '=') return left === right
    if (op === '>') return (left as number | string) > (right as number | string)
    throw new Error(`[internal] unsupported operator ${op}`)
  }

  function columnPred(column: string, op: string, value: unknown): Pred {
    const key = column.replace('action_logs.', '')
    return (row) => compare(row[key], op, value)
  }

  function buildImmutableKysely(rows: Record<string, unknown>[]) {
    const selectCalls: number[] = []
    const updates: Array<{ values: Record<string, unknown>; id: unknown }> = []
    const expressionBuilder = Object.assign(
      (column: string, op: string, value: unknown) => columnPred(column, op, value),
      {
        or: (list: Pred[]): Pred => (row) => list.some((fn) => fn(row)),
        and: (list: Pred[]): Pred => (row) => list.every((fn) => fn(row)),
      },
    )
    const makeBuilder = (preds: Pred[], limit: number | null): Record<string, unknown> => ({
      select: () => makeBuilder(preds, limit),
      where: (arg: unknown, op?: string, value?: unknown) => {
        const pred = typeof arg === 'function'
          ? (arg as (eb: typeof expressionBuilder) => Pred)(expressionBuilder)
          : columnPred(arg as string, op as string, value)
        return makeBuilder([...preds, pred], limit)
      },
      orderBy: () => makeBuilder(preds, limit),
      limit: (next: number) => makeBuilder(preds, next),
      execute: async () => {
        const matched = rows
          .filter((row) => preds.every((fn) => fn(row)))
          .sort((left, right) => {
            const byDate = (left.created_at as Date).getTime() - (right.created_at as Date).getTime()
            return byDate !== 0 ? byDate : String(left.id).localeCompare(String(right.id))
          })
        selectCalls.push(matched.length)
        if (selectCalls.length > 50) throw new Error('[internal] backfill did not terminate')
        return limit === null ? matched : matched.slice(0, limit)
      },
    })
    const fakeKysely = {
      selectFrom: () => makeBuilder([], null),
      updateTable: () => ({
        set: (values: Record<string, unknown>) => ({
          where: (_column: string, _operator: string, id: unknown) => ({
            execute: async () => {
              updates.push({ values, id })
            },
          }),
        }),
      }),
    }
    const service = new ActionLogService(
      { getKysely: () => fakeKysely } as unknown as ConstructorParameters<typeof ActionLogService>[0],
    )
    return { service, updates, selectCalls }
  }

  const completeRow = {
    tenant_id: 'tenant-1',
    organization_id: 'org-1',
    actor_user_id: null,
    command_id: 'customers.deals.update',
    action_label: null,
    snapshot_before: null,
    changes_json: null,
    action_type: 'edit',
    source_key: 'agent',
    changed_fields: [],
    primary_changed_field: null,
    correlation_keys: ['agentRunId:run-1'],
    context_json: { source: 'agent', correlation: { agentRunId: 'run-1' } },
    deleted_at: null,
  }

  function rowAt(id: string, minute: number, overrides: Record<string, unknown> = {}) {
    return {
      ...completeRow,
      id,
      created_at: new Date(Date.UTC(2026, 9, 1, 0, minute)),
      ...overrides,
    }
  }

  it('applies tenant and organization scope filters', async () => {
    const { service, updates } = buildImmutableKysely([
      rowAt('in-scope', 1, { correlation_keys: null }),
      rowAt('other-tenant', 2, { tenant_id: 'tenant-2', correlation_keys: null }),
      rowAt('other-org', 3, { organization_id: 'org-2', correlation_keys: null }),
      rowAt('deleted', 4, { correlation_keys: null, deleted_at: new Date() }),
    ])

    const result = await service.backfillProjections({ tenantId: 'tenant-1', organizationId: 'org-1' })

    expect(result).toEqual({ errors: 0, scanned: 1, skipped: 0, updated: 1 })
    expect(updates.map((update) => update.id)).toEqual(['in-scope'])
  })

  it('only scans rows with missing projections when not forced', async () => {
    const { service, updates } = buildImmutableKysely([
      rowAt('complete', 1),
      rowAt('missing-correlation', 2, { correlation_keys: null }),
      rowAt('missing-type', 3, { action_type: null }),
    ])

    const result = await service.backfillProjections()

    expect(result.scanned).toBe(2)
    expect(updates.map((update) => update.id)).toEqual(['missing-correlation', 'missing-type'])
  })

  it('advances the cursor so a forced run processes each row once and terminates', async () => {
    const { service, updates, selectCalls } = buildImmutableKysely([
      rowAt('log-c', 2),
      rowAt('log-a', 1),
      rowAt('log-b', 1),
      rowAt('log-d', 3),
    ])

    const result = await service.backfillProjections({ force: true, batchSize: 2 })

    expect(result).toEqual({ errors: 0, scanned: 4, skipped: 0, updated: 4 })
    expect(updates.map((update) => update.id)).toEqual(['log-a', 'log-b', 'log-c', 'log-d'])
    expect(selectCalls).toEqual([4, 2, 0])
  })
})

describe('ActionLogService.list pagination', () => {
  function buildServiceWithSpies(items: unknown[], total: number) {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const loadEntries = jest.spyOn(service as any, 'loadEntries').mockResolvedValue(items as any)
    const count = jest.spyOn(service as any, 'count').mockResolvedValue(total)
    return { service, loadEntries, count }
  }

  it('returns pagination envelope derived from page/pageSize', async () => {
    const mockItems = [{ id: '1' }, { id: '2' }]
    const { service } = buildServiceWithSpies(mockItems, 42)

    const result = await service.list({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      page: 3,
      pageSize: 10,
    })

    expect(result.items).toBe(mockItems)
    expect(result.total).toBe(42)
    expect(result.page).toBe(3)
    expect(result.pageSize).toBe(10)
    expect(result.totalPages).toBe(5)
  })

  it('defaults to page=1 pageSize=50 when not provided', async () => {
    const { service } = buildServiceWithSpies([], 0)

    const result = await service.list({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
    })

    expect(result.page).toBe(1)
    expect(result.pageSize).toBe(50)
    expect(result.totalPages).toBe(1)
    expect(result.total).toBe(0)
  })

  it('computes totalPages correctly for partial last page', async () => {
    const { service } = buildServiceWithSpies([], 101)

    const result = await service.list({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      pageSize: 25,
    })

    expect(result.totalPages).toBe(5)
  })

  it('sizes the envelope from limit when no page size is given', async () => {
    const { service } = buildServiceWithSpies([], 480)

    const result = await service.list({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      limit: 200,
      offset: 0,
      sortField: 'createdAt',
      sortDir: 'asc',
    })

    expect(result.pageSize).toBe(200)
    expect(result.totalPages).toBe(3)
  })

  it.each([
    [{}, { limit: 50, offset: 0 }],
    [{ page: 3, pageSize: 25 }, { limit: 25, offset: 50 }],
    [{ page: 2 }, { limit: 50, offset: 50 }],
    [{ limit: 20 }, { limit: 20, offset: 0 }],
    [{ limit: 1000 }, { limit: 1000, offset: 0 }],
    [{ limit: 200, offset: 0 }, { limit: 200, offset: 0 }],
    [{ limit: 50, offset: 100 }, { limit: 50, offset: 100 }],
    [{ page: 3, limit: 20 }, { limit: 20, offset: 40 }],
    [{ pageSize: 10, limit: 500 }, { limit: 10, offset: 0 }],
    [{ page: 4, pageSize: 10, offset: 7 }, { limit: 10, offset: 7 }],
  ])('resolves the query window for %j', (query, expected) => {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const serviceWithPrivate = service as unknown as {
      parseListQuery: (query: Record<string, unknown>) => Record<string, unknown>
    scopeFromListQuery: (parsed: Record<string, unknown>) => Record<string, unknown>
      resolvePagination: (parsed: Record<string, unknown>) => { limit: number; offset: number }
    }
    const window = serviceWithPrivate.resolvePagination(serviceWithPrivate.parseListQuery(query))
    expect({ limit: window.limit, offset: window.offset }).toEqual(expected)
  })

  it('rejects a page size above the documented maximum', async () => {
    const { service } = buildServiceWithSpies([], 0)
    await expect(service.list({ pageSize: 201 })).rejects.toThrow()
  })

  it('returns totalPages=1 when total is 0', async () => {
    const { service } = buildServiceWithSpies([], 0)

    const result = await service.list({
      tenantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
    })

    expect(result.totalPages).toBe(1)
  })
})

describe('ActionLogService API-key replay freshness queries', () => {
  const keyId = '22222222-2222-4222-8222-222222222222'
  const keySubject = `api_key:${keyId}`
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const organizationId = '33333333-3333-4333-8333-333333333333'
  const baseTime = new Date('2026-10-04T10:00:00.000Z')

  const row = (
    id: string,
    overrides: Partial<ActionLogQueryRow> = {},
  ): ActionLogQueryRow => ({
    id,
    actorUserId: keyId,
    commandId: 'auth.users.update',
    contextJson: { actorSubject: keySubject },
    createdAt: baseTime,
    deletedAt: null,
    executionState: 'done',
    organizationId,
    resourceId: 'user-1',
    resourceKind: 'auth.user',
    tenantId,
    undoToken: `${id}-token`,
    updatedAt: baseTime,
    ...overrides,
  })

  const queries = [
    {
      name: 'latestUndoableForActor',
      executionState: 'done',
      invoke: (service: ActionLogService) => service.latestUndoableForActor(keySubject, { tenantId, organizationId }),
    },
    {
      name: 'latestUndoableForResource',
      executionState: 'done',
      invoke: (service: ActionLogService) => service.latestUndoableForResource({
        actorUserId: keySubject,
        tenantId,
        organizationId,
        resourceKind: 'auth.user',
        resourceId: 'user-1',
      }),
    },
    {
      name: 'latestUndoneForActor',
      executionState: 'undone',
      invoke: (service: ActionLogService) => service.latestUndoneForActor(keySubject, { tenantId, organizationId }),
    },
  ] as const
  const queryCases = queries.flatMap((query) => [
    { ...query, encryptionEnabled: false, storage: 'plaintext' },
    { ...query, encryptionEnabled: true, storage: 'encrypted' },
  ])

  it.each(queryCases)('$name ($storage) keeps an in-flight entry in scoped history until it settles', async ({ encryptionEnabled, executionState, invoke }) => {
    const inFlightState = executionState === 'done' ? 'undoing' : 'redoing'
    const settledState = executionState === 'done' ? 'undone' : 'redone'
    const undoToken = executionState === 'done' ? 'token' : null
    const inFlight = row('in-flight', {
      executionState: inFlightState,
      undoToken,
      ...(executionState === 'done'
        ? { createdAt: new Date(baseTime.getTime() + 1_000) }
        : { updatedAt: new Date(baseTime.getTime() + 1_000) }),
    })
    const { service } = buildActionLogQueryHarness([
      row('eligible', { executionState, undoToken }),
      inFlight,
      { ...inFlight, id: 'different-organization', organizationId: 'other-organization' },
      { ...inFlight, id: 'different-tenant', tenantId: 'other-tenant' },
      { ...inFlight, id: 'different-actor', actorUserId: 'other-actor' },
      { ...inFlight, id: 'deleted', deletedAt: baseTime },
    ], { encryptionEnabled })

    await expect(invoke(service)).resolves.toMatchObject({ id: 'in-flight', executionState: inFlightState })
    inFlight.executionState = settledState
    await expect(invoke(service)).resolves.toMatchObject({ id: 'eligible', executionState })
  })

  it.each(queryCases)('$name ($storage) keeps canonical key history ahead of newer same-UUID user and malformed rows', async ({ encryptionEnabled, executionState, invoke }) => {
    const undoToken = executionState === 'done' ? 'token' : null
    const rows = [
      row('canonical', { executionState, undoToken }),
      row('newer-legacy', {
        contextJson: { source: 'api' },
        createdAt: new Date('2026-10-04T10:03:00.000Z'),
        executionState,
        undoToken,
        updatedAt: new Date('2026-10-04T10:03:00.000Z'),
      }),
      row('same-uuid-user', {
        contextJson: { actorSubject: keyId },
        createdAt: new Date('2026-10-04T10:02:00.000Z'),
        executionState,
        undoToken,
        updatedAt: new Date('2026-10-04T10:02:00.000Z'),
      }),
      row('malformed', {
        contextJson: { actorSubject: `${keySubject}:malformed` },
        createdAt: new Date('2026-10-04T10:01:00.000Z'),
        executionState,
        undoToken,
        updatedAt: new Date('2026-10-04T10:01:00.000Z'),
      }),
    ]
    const { service } = buildActionLogQueryHarness(rows, { encryptionEnabled })

    await expect(invoke(service)).resolves.toMatchObject({ id: 'canonical' })
  })

  it.each(queryCases)('$name ($storage) retains the bounded legacy row fallback', async ({ encryptionEnabled, executionState, invoke }) => {
    const legacy = row('legacy', {
      contextJson: { source: 'api' },
      executionState,
      undoToken: executionState === 'done' ? 'legacy-token' : null,
    })
    const { service } = buildActionLogQueryHarness([legacy], { encryptionEnabled })

    await expect(invoke(service)).resolves.toMatchObject({ id: 'legacy' })
  })

  it.each(queryCases)('$name ($storage) fails closed when only same-UUID user and malformed rows exist', async ({ encryptionEnabled, executionState, invoke }) => {
    const undoToken = executionState === 'undone' ? null : 'token'
    const { service } = buildActionLogQueryHarness([
      row('same-uuid-user', { contextJson: { actorSubject: keyId }, executionState, undoToken }),
      row('malformed', { contextJson: { actorSubject: null }, executionState, undoToken }),
      row('malformed-context', { contextJson: [] as never, executionState, undoToken }),
    ], { encryptionEnabled })

    await expect(invoke(service)).resolves.toBeNull()
  })

  it.each(queries)('$name uses deletion-safe encrypted keyset scanning when an eligible row leaves the first page', async ({ executionState, invoke }) => {
    const undoToken = executionState === 'done' ? 'token' : null
    const legacyRows = Array.from({ length: 100 }, (_, index) => row(`legacy-${index}`, {
      contextJson: { source: 'api' },
      createdAt: new Date(baseTime.getTime() + (index + 1) * 1_000),
      executionState,
      undoToken,
      updatedAt: new Date(baseTime.getTime() + (index + 1) * 1_000),
    }))
    const rows = [
      ...legacyRows,
      row('canonical', { executionState, undoToken }),
    ]
    const { find, service } = buildActionLogQueryHarness(rows, {
      encryptionEnabled: true,
      afterFind: (mutableRows, callCount) => {
        if (callCount !== 1) return
        const firstPageRow = mutableRows.find((entry) => entry.id === 'legacy-99')
        if (firstPageRow) firstPageRow.executionState = executionState === 'done' ? 'undone' : 'redone'
      },
    })

    await expect(invoke(service))
      .resolves.toMatchObject({ id: 'canonical' })
    expect(find).toHaveBeenCalledTimes(2)
  })

  it.each(queries)('$name preserves the direct plaintext canonical-first query', async ({ executionState, invoke }) => {
    const undoToken = executionState === 'done' ? 'token' : null
    const legacyRows = Array.from({ length: 100 }, (_, index) => row(`legacy-${index}`, {
      contextJson: { source: 'api' },
      createdAt: new Date(baseTime.getTime() + (index + 1) * 1_000),
      executionState,
      undoToken,
      updatedAt: new Date(baseTime.getTime() + (index + 1) * 1_000),
    }))
    const { find, findOne, service } = buildActionLogQueryHarness([
      ...legacyRows,
      row('canonical', { executionState, undoToken }),
    ])

    await expect(invoke(service)).resolves.toMatchObject({ id: 'canonical' })
    expect(find).not.toHaveBeenCalled()
    expect(findOne).toHaveBeenCalledTimes(1)
  })
})

describe('ActionLogService.claimForUndo / releaseUndoClaim (TOCTOU guard)', () => {
  function buildServiceWithNativeUpdate(affected: number) {
    const nativeUpdate = jest.fn(async () => affected)
    const fakeEm = { nativeUpdate }
    const service = new ActionLogService(
      fakeEm as unknown as ConstructorParameters<typeof ActionLogService>[0],
    )
    return { service, nativeUpdate }
  }

  it('claimForUndo issues a compare-and-set guarded on the done state', async () => {
    const { service, nativeUpdate } = buildServiceWithNativeUpdate(1)

    const claimed = await service.claimForUndo('log-1')

    expect(claimed).toBe(true)
    expect(nativeUpdate).toHaveBeenCalledTimes(1)
    const [, filter, update] = nativeUpdate.mock.calls[0]
    expect(filter).toMatchObject({ id: 'log-1', executionState: 'done', deletedAt: null })
    expect(update).toEqual({ executionState: 'undoing' })
  })

  it('claimForUndo returns false when the row was already claimed (0 rows affected)', async () => {
    const { service } = buildServiceWithNativeUpdate(0)

    expect(await service.claimForUndo('log-1')).toBe(false)
  })

  it('releaseUndoClaim reverts an undoing row back to done', async () => {
    const { service, nativeUpdate } = buildServiceWithNativeUpdate(1)

    const released = await service.releaseUndoClaim('log-1')

    expect(released).toBe(true)
    const [, filter, update] = nativeUpdate.mock.calls[0]
    expect(filter).toMatchObject({ id: 'log-1', executionState: 'undoing', deletedAt: null })
    expect(update).toEqual({ executionState: 'done' })
  })

  it('uses the supplied transactional EntityManager for an undo claim', async () => {
    const { service, nativeUpdate } = buildServiceWithNativeUpdate(0)
    const transactionalUpdate = jest.fn(async () => 1)
    const transactionalEm = { nativeUpdate: transactionalUpdate }

    expect(await service.claimForUndo('log-1', transactionalEm as never)).toBe(true)
    expect(transactionalUpdate).toHaveBeenCalledTimes(1)
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('claimForRedo atomically consumes only an undone source on the supplied transaction', async () => {
    const { service, nativeUpdate } = buildServiceWithNativeUpdate(0)
    const transactionalUpdate = jest.fn(async () => 1)
    const transactionalEm = { nativeUpdate: transactionalUpdate }

    expect(await service.claimForRedo('log-1', transactionalEm as never)).toBe(true)
    expect(nativeUpdate).not.toHaveBeenCalled()
    const [, filter, update] = transactionalUpdate.mock.calls[0]
    expect(filter).toMatchObject({ id: 'log-1', executionState: 'undone', deletedAt: null })
    expect(update).toEqual({ executionState: 'redone', undoToken: null })
  })

  it.each([
    ['complete', 'redone'],
    ['release', 'undone'],
  ] as const)('can %s an in-flight redo claim', async (settle, executionState) => {
    const { service, nativeUpdate } = buildServiceWithNativeUpdate(1)
    const transactionalUpdate = jest.fn(async (_entity: unknown, _where: unknown, _data: { updatedAt: Date }) => 1)
    const transactionalEm = { nativeUpdate: transactionalUpdate } as never

    const claim = await service.beginRedoReplay('log-1', transactionalEm)
    expect(transactionalUpdate).toHaveBeenNthCalledWith(
      1,
      ActionLog,
      { id: 'log-1', executionState: 'undone', strippedAt: null, deletedAt: null },
      expect.objectContaining({ executionState: 'redoing', undoToken: null, updatedAt: expect.any(Date) }),
    )
    await expect(claim?.[settle]()).resolves.toBe(true)
    expect(transactionalUpdate).toHaveBeenNthCalledWith(
      2,
      ActionLog,
      {
        id: 'log-1',
        executionState: 'redoing',
        updatedAt: transactionalUpdate.mock.calls[0]?.[2].updatedAt,
        deletedAt: null,
      },
      expect.objectContaining({ executionState, updatedAt: expect.any(Date) }),
    )
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('completes idempotently when another request already settled the redo claim', async () => {
    const { service, nativeUpdate } = buildServiceWithNativeUpdate(1)
    const transactionalEm = {
      nativeUpdate: jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0),
      count: jest.fn().mockResolvedValue(1),
    }
    const claim = await service.beginRedoReplay('log-1', transactionalEm as never)

    await expect(claim?.complete()).resolves.toBe(true)
    expect(transactionalEm.count).toHaveBeenCalledWith(
      ActionLog, { id: 'log-1', executionState: 'redone', deletedAt: null },
    )
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['committed successor', { id: 'log-successor' }, 'completed'],
    ['unknown outcome', null, 'active'],
  ] as const)('recovers a redo claim with %s only when its outcome is known', async (_, successor, outcome) => {
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const entry = {
      ...scope,
      id: 'log-source',
      commandId: 'customers.people.create',
      executionState: 'redoing',
      updatedAt: new Date('2026-12-16T11:50:00.000Z'),
      deletedAt: null,
    }
    const nativeUpdate = jest.fn(async () => 1)
    const findOne = jest.fn().mockResolvedValueOnce(entry).mockResolvedValueOnce(successor)
    const lookupEm = { findOne, nativeUpdate }
    const service = new ActionLogService({
      isInTransaction: () => false,
      fork: jest.fn(() => lookupEm),
    } as never)

    await expect(service.recoverStrandedRedoClaim(entry.id, scope)).resolves.toBe(outcome)
    expect(findOne).toHaveBeenNthCalledWith(1, ActionLog, {
      ...scope, id: entry.id, executionState: 'redoing', deletedAt: null,
    })
    expect(findOne).toHaveBeenNthCalledWith(2, ActionLog, expect.objectContaining({
      ...scope, commandId: entry.commandId, createdAt: { $gte: entry.updatedAt },
    }), { fields: ['id'] })
    if (successor) {
      expect(nativeUpdate).toHaveBeenCalledWith(
        ActionLog,
        { ...scope, id: entry.id, executionState: 'redoing', updatedAt: entry.updatedAt, deletedAt: null },
        expect.objectContaining({ executionState: 'redone', updatedAt: expect.any(Date) }),
      )
    } else {
      expect(nativeUpdate).not.toHaveBeenCalled()
    }
  })

  it('releaseRedoClaim reverts only a redone source back to undone on a forked EntityManager', async () => {
    const forkedUpdate = jest.fn(async () => 1)
    const requestUpdate = jest.fn(async () => 1)
    const fakeEm = {
      nativeUpdate: requestUpdate,
      isInTransaction: () => false,
      fork: jest.fn(() => ({ nativeUpdate: forkedUpdate })),
    }
    const service = new ActionLogService(
      fakeEm as unknown as ConstructorParameters<typeof ActionLogService>[0],
    )

    expect(await service.releaseRedoClaim('log-1')).toBe(true)
    expect(requestUpdate).not.toHaveBeenCalled()
    const [, filter, update] = forkedUpdate.mock.calls[0]
    expect(filter).toMatchObject({ id: 'log-1', executionState: 'redone', deletedAt: null })
    expect(update).toEqual({ executionState: 'undone' })
  })

  it('releaseRedoClaim stays on the request EntityManager while it holds an open transaction', async () => {
    const requestUpdate = jest.fn(async () => 1)
    const fork = jest.fn()
    const fakeEm = { nativeUpdate: requestUpdate, isInTransaction: () => true, fork }
    const service = new ActionLogService(
      fakeEm as unknown as ConstructorParameters<typeof ActionLogService>[0],
    )

    expect(await service.releaseRedoClaim('log-1')).toBe(true)
    expect(fork).not.toHaveBeenCalled()
    expect(requestUpdate).toHaveBeenCalledTimes(1)
  })

  it('releaseRedoClaim uses the supplied transactional EntityManager', async () => {
    const { service, nativeUpdate } = buildServiceWithNativeUpdate(0)
    const transactionalUpdate = jest.fn(async () => 1)

    expect(await service.releaseRedoClaim('log-1', { nativeUpdate: transactionalUpdate } as never)).toBe(true)
    expect(nativeUpdate).not.toHaveBeenCalled()
    expect(transactionalUpdate).toHaveBeenCalledTimes(1)
  })
})

describe('ActionLogService transactional return isolation', () => {
  it('decrypts a detached copy instead of mutating the transaction-managed log', async () => {
    const service = new ActionLogService({} as never)
    const managed = { id: 'log-1', executionState: 'done' }
    const detached = await (
      service as unknown as {
        decryptDetachedEntry: (entry: typeof managed) => Promise<typeof managed>
      }
    ).decryptDetachedEntry(managed)

    expect(detached).toEqual(managed)
    expect(detached).not.toBe(managed)
  })
})

describe('ActionLogService markRedone', () => {
  it('finalizes the redo source on a forked EntityManager instead of the shared request EM', async () => {
    const log = { id: 'log-1', executionState: 'undone', undoToken: 'token' }
    const fork = { findOne: jest.fn().mockResolvedValue(log), flush: jest.fn().mockResolvedValue(undefined) }
    const em = { fork: jest.fn(() => fork), findOne: jest.fn(), flush: jest.fn() }
    const service = new ActionLogService(em as unknown as ConstructorParameters<typeof ActionLogService>[0])

    await expect(service.markRedone('log-1')).resolves.toBe(log)

    expect(log).toMatchObject({ executionState: 'redone', undoToken: null })
    expect(fork.flush).toHaveBeenCalledTimes(1)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('ActionLogService array filters', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const organizationId = '22222222-2222-4222-8222-222222222222'
  const runKey = 'agentRunId:33333333-3333-4333-8333-333333333333'
  const proposalKey = 'proposalId:44444444-4444-4444-8444-444444444444'

  function captureWheres(query: Record<string, unknown>): unknown[] {
    const wheres: unknown[] = []
    const builder: Record<string, unknown> = {}
    builder.selectAll = () => builder
    builder.where = (...args: unknown[]) => {
      wheres.push(args)
      return builder
    }
    builder.orderBy = () => builder
    const fakeEm = { getKysely: () => ({ selectFrom: () => builder }) }
    const service = new ActionLogService(fakeEm as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const internals = service as unknown as {
      buildListQuery: (scope: Record<string, unknown>, parsed: Record<string, unknown>) => unknown
      parseListQuery: (input: Record<string, unknown>) => Record<string, unknown>
      scopeFromListQuery: (parsed: Record<string, unknown>) => Record<string, unknown>
    }
    internals.buildListQuery(internals.scopeFromListQuery(internals.parseListQuery(query)), internals.parseListQuery(query))
    return wheres
  }

  function serializeWheres(wheres: unknown[]): string {
    return JSON.stringify(wheres.map((args) => (args as unknown[]).map((arg) => {
      if (arg && typeof arg === 'object' && 'toOperationNode' in arg) {
        return (arg as { toOperationNode: () => unknown }).toOperationNode()
      }
      return arg
    })))
  }

  it.each([['status'], ['entity.displayName', 'status']])('matches any projected field including %s', (...fieldNames) => {
    const serialized = serializeWheres(captureWheres({ tenantId, organizationId, fieldNames }))
    expect(serialized).toContain('action_logs.changed_fields && ')
    expect(serialized).toContain('action_logs.changed_fields is null')
    expect(serialized).toContain('jsonb_exists_any')
    for (const field of fieldNames) expect(serialized).toContain(field)
  })

  it('adds an array-overlap predicate over correlation_keys with every requested key', () => {
    const serialized = serializeWheres(captureWheres({ tenantId, organizationId, correlationKeys: [runKey, proposalKey, runKey] }))
    expect(serialized).toContain('action_logs.correlation_keys && array[')
    expect(serialized).toContain(runKey)
    expect(serialized).toContain(proposalKey)
    expect(serialized.split(runKey)).toHaveLength(2)
  })

  it('adds no correlation predicate when no keys are requested', () => {
    expect(serializeWheres(captureWheres({ tenantId }))).not.toContain('correlation_keys')
  })

  function buildServiceWithListSpy() {
    const service = new ActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const emptyPage = { items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }
    const list = jest.spyOn(service as unknown as { listWithScope: () => Promise<typeof emptyPage> }, 'listWithScope')
      .mockResolvedValue(emptyPage)
    const deprecatedList = jest.spyOn(ActionLogService.prototype, 'list')
    return { service, list, deprecatedList }
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('lists by correlation keys within the tenant and organization scope, without going through list', async () => {
    const { service, list, deprecatedList } = buildServiceWithListSpy()

    await service.listByCorrelationKeys({ tenantId, organizationId, keys: [runKey, ' ', proposalKey], page: 2, pageSize: 25 })

    expect(list).toHaveBeenCalledWith(
      { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [organizationId] } },
      expect.objectContaining({ correlationKeys: [runKey, proposalKey], page: 2, pageSize: 25 }),
    )
    expect(deprecatedList).not.toHaveBeenCalled()
  })

  it('keeps calling a subclass list override for correlation history', async () => {
    const emptyPage = { items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }
    const override = jest.fn(async () => emptyPage)
    class MaskingActionLogService extends ActionLogService {
      override async list(query: Parameters<ActionLogService['list']>[0]) {
        return override(query) as ReturnType<ActionLogService['list']>
      }
    }
    const service = new MaskingActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])

    await service.listByCorrelationKeys({ tenantId, organizationId, keys: [runKey], page: 2, pageSize: 25 })

    expect(override).toHaveBeenCalledWith({ tenantId, organizationId, correlationKeys: [runKey], page: 2, pageSize: 25 })
  })

  it('routes correlation history through list so a subclass count override still sets the total', async () => {
    class CountingActionLogService extends ActionLogService {
      override async count() {
        return 77
      }
    }
    const service = new CountingActionLogService({} as unknown as ConstructorParameters<typeof ActionLogService>[0])
    jest.spyOn(service as unknown as { loadEntries: () => Promise<unknown[]> }, 'loadEntries').mockResolvedValue([])

    const result = await service.listByCorrelationKeys({ tenantId, organizationId, keys: [runKey], pageSize: 10 })

    expect(result.total).toBe(77)
    expect(result.totalPages).toBe(8)
  })

  it('caps the page size at 100', async () => {
    const { service, list } = buildServiceWithListSpy()

    await service.listByCorrelationKeys({ tenantId, organizationId, keys: [runKey], pageSize: 500 })

    expect(list).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ pageSize: 100, page: 1 }))
  })

  it('returns an empty page without querying when the scope or keys are missing', async () => {
    const { service, list } = buildServiceWithListSpy()

    const missingOrg = await service.listByCorrelationKeys({ tenantId, organizationId: '', keys: [runKey] })
    const missingKeys = await service.listByCorrelationKeys({ tenantId, organizationId, keys: [] })

    expect(list).not.toHaveBeenCalled()
    expect(missingOrg).toEqual({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 })
    expect(missingKeys.total).toBe(0)
  })
})

describe('ActionLogService id filter', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const logId = '55555555-5555-4555-8555-555555555555'

  function captureWheres(query: Record<string, unknown>): unknown[][] {
    const wheres: unknown[][] = []
    const builder: Record<string, unknown> = {}
    builder.selectAll = () => builder
    builder.where = (...args: unknown[]) => {
      wheres.push(args)
      return builder
    }
    builder.orderBy = () => builder
    const fakeEm = { getKysely: () => ({ selectFrom: () => builder }) }
    const service = new ActionLogService(fakeEm as unknown as ConstructorParameters<typeof ActionLogService>[0])
    const internals = service as unknown as {
      buildListQuery: (scope: Record<string, unknown>, parsed: Record<string, unknown>) => unknown
      parseListQuery: (input: Record<string, unknown>) => Record<string, unknown>
      scopeFromListQuery: (parsed: Record<string, unknown>) => Record<string, unknown>
    }
    internals.buildListQuery(internals.scopeFromListQuery(internals.parseListQuery(query)), internals.parseListQuery(query))
    return wheres
  }

  it('narrows to the requested ids on top of the tenant scope', () => {
    const wheres = captureWheres({ tenantId, ids: [logId, logId] })
    expect(wheres).toContainEqual(['action_logs.tenant_id', '=', tenantId])
    expect(wheres).toContainEqual(['action_logs.id', 'in', [logId]])
  })

  it('adds no id predicate when no ids are requested', () => {
    expect(captureWheres({ tenantId }).some((args) => args[0] === 'action_logs.id')).toBe(false)
  })

  it('rejects non-uuid ids', () => {
    expect(() => captureWheres({ tenantId, ids: ['not-a-uuid'] })).toThrow()
  })
})
