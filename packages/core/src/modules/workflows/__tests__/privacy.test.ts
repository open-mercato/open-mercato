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
