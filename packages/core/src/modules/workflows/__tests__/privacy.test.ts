import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  StepInstance,
  UserTask,
  WorkflowBranchInstance,
  WorkflowEvent,
  WorkflowInstance,
} from '../data/entities'
import { createWorkflowPrivacyService, createWorkflowsPrivacyHandler } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const TERM_INST_ID = '44444444-4444-4444-8444-444444444441'
const RUN_INST_ID = '44444444-4444-4444-8444-444444444442'

describe('workflows privacy', () => {
  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('workflows', privacy)
    expect(validated.dataClasses).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'workflows.instances',
        identifierKinds: ['person_id', 'portal_user_id', 'user_id'],
      }),
      expect.objectContaining({
        id: 'workflows.staff_attribution',
        identifierKinds: ['user_id'],
        capabilities: ['erase', 'retention'],
      }),
    ]))
  })

  it('deletes terminal instance graph via workflowPrivacyService and refuses active instances', async () => {
    const terminal = Object.assign(new WorkflowInstance(), {
      id: TERM_INST_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      workflowId: 'onboarding',
      version: 1,
      status: 'COMPLETED',
      currentStepId: 'end',
      context: { personId: PERSON_ID },
      startedAt: new Date(),
    })
    const active = Object.assign(new WorkflowInstance(), {
      id: RUN_INST_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      workflowId: 'approval',
      version: 1,
      status: 'RUNNING',
      currentStepId: 'wait',
      context: { personId: PERSON_ID },
      startedAt: new Date(),
    })
    const step = Object.assign(new StepInstance(), {
      id: '55555555-5555-4555-8555-555555555551',
      workflowInstanceId: TERM_INST_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const task = Object.assign(new UserTask(), {
      id: '55555555-5555-4555-8555-555555555552',
      workflowInstanceId: TERM_INST_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const evt = Object.assign(new WorkflowEvent(), {
      id: '101',
      workflowInstanceId: TERM_INST_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const em = {
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(em)),
      findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if (where.id === TERM_INST_ID) return terminal
        if (where.id === RUN_INST_ID) return active
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === StepInstance) return [step]
        if (entity === UserTask) return [task]
        if (entity === WorkflowEvent) return [evt]
        if (entity === WorkflowBranchInstance) return []
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
    }

    const service = createWorkflowPrivacyService(em as never)
    const deleted = await service.deleteTerminalInstance(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      TERM_INST_ID,
    )
    expect(deleted.deleted).toBe(true)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.findOne).toHaveBeenCalledWith(WorkflowInstance, expect.objectContaining({ id: TERM_INST_ID }), expect.objectContaining({ refresh: true, lockMode: expect.anything() }))
    expect(deleted.counts).toEqual({ instances: 1, steps: 1, branches: 0, tasks: 1, events: 1 })
    expect(em.nativeDelete).toHaveBeenCalledWith(WorkflowInstance, {
      id: TERM_INST_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    await expect(
      service.deleteTerminalInstance({ tenantId: TENANT_ID, organizationId: ORG_ID }, RUN_INST_ID),
    ).rejects.toThrow(/non-terminal/)
  })

  it('anonymizes staff references in place without disclosing or removing customer records', async () => {
    const staffId = '66666666-6666-4666-8666-666666666666'
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const request = { scope, subject: { kind: 'auth:user', id: staffId }, lookup: {} }
    const instance = { ...scope, id: TERM_INST_ID, status: 'COMPLETED', context: { customer: PERSON_ID } }
    const task = { ...scope, id: 'task', workflowInstanceId: TERM_INST_ID, reassignedBy: staffId, escalatedTo: staffId, reassignReason: 'private' }
    const event = { ...scope, id: '101', workflowInstanceId: TERM_INST_ID, userId: staffId, eventData: { reviewer: staffId, amount: 10 } }
    const rows = new Map<unknown, unknown>([[WorkflowInstance, instance], [UserTask, task], [WorkflowEvent, event]])
    const em = {
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(em)),
      find: jest.fn(async (entity: unknown) => rows.has(entity) ? [rows.get(entity)] : []),
      findOne: jest.fn(async (entity: unknown) => rows.get(entity)),
      flush: jest.fn(),
      nativeDelete: jest.fn(),
    }
    const handler = createWorkflowsPrivacyHandler(em as never)
    const exported = await handler.exportSubject!(request)
    expect(JSON.stringify(exported)).not.toContain(PERSON_ID)
    expect(JSON.stringify(exported)).not.toContain(staffId)
    expect(JSON.stringify(exported)).not.toContain('private')
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(preview).toMatchObject({ deleted: 0, anonymized: 2 })
    expect(task.reassignedBy).toBe(staffId)
    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(result).toMatchObject({ deleted: 0, anonymized: 2, deletedRefs: [] })
    expect(task).toMatchObject({ reassignedBy: null, escalatedTo: null, reassignReason: null })
    expect(event).toMatchObject({ id: '101', userId: null, eventData: { reviewer: null, amount: 10 } })
    expect(instance.context.customer).toBe(PERSON_ID)
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('finds sparse matches for multiple candidates in one scoped, projected traversal', async () => {
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const staffId = '66666666-6666-4666-8666-666666666666'
    const unrelated = Array.from({ length: 200 }, (_, index) => ({ id: String(index + 1) }))
    const matchingEvent = { id: '201', workflowInstanceId: TERM_INST_ID, eventData: { person: PERSON_ID }, userId: staffId }
    const find = jest.fn(async (
      entity: unknown,
      where: { id?: { $gt?: string; $in?: string[] }; tenantId: string; organizationId: string },
      options: { fields?: string[]; limit: number },
    ) => {
      if (entity === WorkflowInstance && where.id?.$in?.includes(TERM_INST_ID)) return [{ id: TERM_INST_ID }]
      if (entity === WorkflowEvent) {
        expect(options.fields).toEqual(['id', 'organizationId', 'workflowInstanceId', 'userId', 'eventData'])
        expect(options.limit).toBe(200)
        return where.id?.$gt === '200' ? [matchingEvent] : unrelated
      }
      return []
    })
    const handler = createWorkflowsPrivacyHandler({ find } as never)
    const lookup = { identifiers: [{ kind: 'person_id', value: PERSON_ID }, { kind: 'user_id', value: staffId }] }

    await expect(handler.findSubjects!(scope, lookup)).resolves.toEqual([
      { kind: 'customers:person', id: PERSON_ID },
      { kind: 'auth:user', id: staffId },
    ])
    expect(find).toHaveBeenCalledTimes(7)
    expect(find).toHaveBeenCalledWith(
      WorkflowEvent,
      { ...scope, id: { $gt: '200' } },
      expect.objectContaining({ limit: 200, orderBy: { id: 'asc' } }),
    )
    for (const [, where] of find.mock.calls) expect(where).toMatchObject(scope)
  })

  it('discards partial matches and prevents preview or apply after budget exhaustion', async () => {
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { identifiers: [{ kind: 'person_id', value: PERSON_ID }] },
    }
    const clock = jest.spyOn(Date, 'now')
    const find = jest.fn(async (entity: unknown) => {
      if (entity === WorkflowInstance) return [{ id: TERM_INST_ID, context: { person: PERSON_ID } }]
      clock.mockReturnValue(31_000)
      return []
    })
    const nativeDelete = jest.fn()
    const withReceipt = jest.fn(async (_operation: string, execute: (tx: unknown) => Promise<unknown>) => execute(em))
    const em = { find, nativeDelete }
    const handler = createWorkflowsPrivacyHandler(em as never)
    const markScanIncomplete = jest.fn()
    try {
      clock.mockReturnValue(0)
      await expect(handler.findSubjects!(request.scope, request.lookup, { deadlineMs: 100, markScanIncomplete }))
        .resolves.toEqual([])
      expect(markScanIncomplete).toHaveBeenCalledTimes(1)

      clock.mockReturnValue(0)
      await expect(handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })).rejects.toThrow(/deadline/)
      clock.mockReturnValue(0)
      await expect(handler.eraseSubject!(request, {
        dryRun: false, mode: 'hard_delete', execution: { withReceipt } as never,
      })).rejects.toThrow(/deadline/)
      expect(withReceipt).toHaveBeenCalledTimes(1)
      expect(nativeDelete).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('returns open_case blocker (canFallbackAnonymize: false) when active instances reference subject', async () => {
    const running = Object.assign(new WorkflowInstance(), {
      id: RUN_INST_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      workflowId: 'kyc',
      version: 1,
      status: 'PAUSED',
      currentStepId: 'review',
      context: { applicant: { personId: PERSON_ID } },
      startedAt: new Date(),
    })

    const em = {
      find: jest.fn(async (entity: unknown) => (entity === WorkflowInstance ? [running] : [])),
      nativeDelete: jest.fn(async () => 0),
    }

    const handler = createWorkflowsPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.blockers).toEqual([
      expect.objectContaining({
        table: 'workflow_instances',
        count: 1,
        reason: 'open_case',
        canFallbackAnonymize: false,
      }),
    ])
    expect(result.deleted).toBe(0)
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })
})
