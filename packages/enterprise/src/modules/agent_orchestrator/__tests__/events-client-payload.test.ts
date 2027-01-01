import { describe, expect, it } from '@jest/globals'
import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent, getGlobalEventBus, setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { eventsConfig } from '../events'
import { createStepEmitter, toProgressPayload } from '../lib/webSearch/steps'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const PROPOSAL_ID = '44444444-4444-4444-8444-444444444444'
const WORKFLOW_INSTANCE_ID = '55555555-5555-4555-8555-555555555555'
const AGENT_ID = 'crm.deal_researcher'

const SECRET_ERROR = 'Model rejected unexpected field secret_ssn_12345 in customer prompt'
const SECRET_RECORD_NAME = 'Project Titan Confidential Deal'
const SECRET_SUBJECT_TITLE = 'Acquisition of Acme Corp — VIP Settlement'
const SECRET_SUBJECT_PARTY = 'Jane Confidential Doe'
const SECRET_QUERY = 'acme corp confidential merger terms'
const SECRET_URL = 'https://intranet.example.test/private-dossier?client=acme-vip'
const SECRET_DETAIL = 'HTTP 403 blocked while fetching https://intranet.example.test/private-dossier'
const SECRET_EXTERNAL_EXTRA = 'Caller disclosed secret account number 99887766'

const EXPECTED_ALLOWLISTS = {
  'agent_orchestrator.run.completed': [
    'id',
    'agentId',
    'status',
    'resultKind',
    'tenantId',
    'organizationId',
  ],
  'agent_orchestrator.proposal.created': [
    'id',
    'runId',
    'agentId',
    'source',
    'optionCount',
    'workflowInstanceId',
    'stepId',
    'tenantId',
    'organizationId',
  ],
  'agent_orchestrator.run.progress': [
    'id',
    'runId',
    'agentId',
    'tenantId',
    'organizationId',
    'sequence',
    'callId',
    'tool',
    'phase',
    'status',
    'external',
    'channel',
    'clientRunId',
    'stage',
    'stepIndex',
    'maxSteps',
    'toolNames',
  ],
  'agent_orchestrator.web_search.progress': [
    'id',
    'runId',
    'agentId',
    'tenantId',
    'organizationId',
    'sequence',
    'phase',
    'event',
    'adapterId',
    'latencyMs',
    'resultCount',
  ],
} as const

describe('agent_orchestrator browser SSE event payload projection (#14668)', () => {
  it('declares safe clientPayloadFields allowlists on all four sensitive clientBroadcast events', () => {
    for (const [eventId, expectedFields] of Object.entries(EXPECTED_ALLOWLISTS)) {
      const localDef = eventsConfig.events.find((event) => event.id === eventId)
      expect(localDef?.clientBroadcast).toBe(true)
      expect(localDef?.clientPayloadFields).toEqual(expectedFields)

      const registered = getDeclaredEvent(eventId)
      expect(registered?.clientBroadcast).toBe(true)
      expect(registered?.clientPayloadFields).toEqual(expectedFields)

      for (const forbidden of ['errorMessage', 'subject', 'label', 'query', 'detail']) {
        expect(localDef?.clientPayloadFields).not.toContain(forbidden)
        expect(registered?.clientPayloadFields).not.toContain(forbidden)
      }
    }
  })

  it('projects agent_orchestrator.run.completed without encrypted errorMessage on failed and cancelled runs', () => {
    const definition = getDeclaredEvent('agent_orchestrator.run.completed')
    expect(definition?.clientPayloadFields).toBeDefined()

    const completedPayload: Record<string, unknown> = {
      id: RUN_ID,
      agentId: AGENT_ID,
      status: 'ok',
      resultKind: 'proposal',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    const failedPayload: Record<string, unknown> = {
      id: RUN_ID,
      agentId: AGENT_ID,
      status: 'error',
      errorMessage: SECRET_ERROR,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    const cancelledPayload: Record<string, unknown> = {
      id: RUN_ID,
      agentId: AGENT_ID,
      status: 'cancelled',
      errorMessage: SECRET_ERROR,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    expect(projectClientEventPayload(completedPayload, definition!.clientPayloadFields!)).toEqual({
      id: RUN_ID,
      agentId: AGENT_ID,
      status: 'ok',
      resultKind: 'proposal',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    for (const serverPayload of [failedPayload, cancelledPayload]) {
      const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)
      expect(projected).toEqual({
        id: RUN_ID,
        agentId: AGENT_ID,
        status: serverPayload.status,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(projected).not.toHaveProperty('errorMessage')
      expect(JSON.stringify(projected)).not.toContain(SECRET_ERROR)
      // Server payload object stays intact for server-side subscribers.
      expect(serverPayload.errorMessage).toBe(SECRET_ERROR)
    }
  })

  it('projects agent_orchestrator.proposal.created without subject while preserving server payload for subscribers', () => {
    const definition = getDeclaredEvent('agent_orchestrator.proposal.created')
    expect(definition?.clientPayloadFields).toBeDefined()

    const serverPayload: Record<string, unknown> = {
      id: PROPOSAL_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      source: 'runtime',
      optionCount: 2,
      workflowInstanceId: WORKFLOW_INSTANCE_ID,
      stepId: 'step_agent_review',
      subject: {
        subjectType: 'deal',
        subjectId: '66666666-6666-4666-8666-666666666666',
        subjectLabel: SECRET_RECORD_NAME,
        subjectTitle: SECRET_SUBJECT_TITLE,
        valueMinor: 2500000,
        currency: 'EUR',
        fraud: true,
        facets: { subjectParty: SECRET_SUBJECT_PARTY },
      },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      id: PROPOSAL_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      source: 'runtime',
      optionCount: 2,
      workflowInstanceId: WORKFLOW_INSTANCE_ID,
      stepId: 'step_agent_review',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(projected).not.toHaveProperty('subject')
    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain(SECRET_RECORD_NAME)
    expect(serialized).not.toContain(SECRET_SUBJECT_TITLE)
    expect(serialized).not.toContain(SECRET_SUBJECT_PARTY)
    // Server-side process-proposal-created subscriber still receives full subject.
    expect(serverPayload.subject).toMatchObject({ subjectLabel: SECRET_RECORD_NAME })
  })

  it('projects agent_orchestrator.run.progress without label or unallowlisted external fields', () => {
    const definition = getDeclaredEvent('agent_orchestrator.run.progress')
    expect(definition?.clientPayloadFields).toBeDefined()

    const openCodePayload: Record<string, unknown> = {
      id: RUN_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      sequence: 1,
      callId: 'tc-1',
      tool: 'web_search',
      phase: 'started',
      status: 'ok',
      label: SECRET_URL,
    }
    const externalRunPayload: Record<string, unknown> = {
      id: RUN_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      phase: 'on_call',
      status: 'on_call',
      external: true,
      channel: 'external-runtime',
      transcriptSnippet: SECRET_EXTERNAL_EXTRA,
      label: SECRET_QUERY,
    }

    const projectedOpenCode = projectClientEventPayload(openCodePayload, definition!.clientPayloadFields!)
    expect(projectedOpenCode).toEqual({
      id: RUN_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      sequence: 1,
      callId: 'tc-1',
      tool: 'web_search',
      phase: 'started',
      status: 'ok',
    })
    expect(projectedOpenCode).not.toHaveProperty('label')
    expect(JSON.stringify(projectedOpenCode)).not.toContain(SECRET_URL)
    expect(openCodePayload.label).toBe(SECRET_URL)

    const projectedExternal = projectClientEventPayload(externalRunPayload, definition!.clientPayloadFields!)
    expect(projectedExternal).toEqual({
      id: RUN_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      phase: 'on_call',
      status: 'on_call',
      external: true,
      channel: 'external-runtime',
    })
    expect(projectedExternal).not.toHaveProperty('transcriptSnippet')
    expect(projectedExternal).not.toHaveProperty('label')
    expect(JSON.stringify(projectedExternal)).not.toContain(SECRET_EXTERNAL_EXTRA)
    expect(JSON.stringify(projectedExternal)).not.toContain(SECRET_QUERY)

    const nativeRunPayload: Record<string, unknown> = {
      id: RUN_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      recipientUserId: '77777777-7777-4777-8777-777777777777',
      clientRunId: '88888888-8888-4888-8888-888888888888',
      sequence: 2,
      stage: 'tools_started',
      stepIndex: 1,
      maxSteps: 5,
      toolNames: ['sales.get_order'],
      label: SECRET_URL,
      extraSecret: SECRET_EXTERNAL_EXTRA,
    }
    const projectedNative = projectClientEventPayload(nativeRunPayload, definition!.clientPayloadFields!)
    expect(projectedNative).toEqual({
      id: RUN_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      clientRunId: '88888888-8888-4888-8888-888888888888',
      sequence: 2,
      stage: 'tools_started',
      stepIndex: 1,
      maxSteps: 5,
      toolNames: ['sales.get_order'],
    })
    expect(projectedNative).not.toHaveProperty('label')
    expect(projectedNative).not.toHaveProperty('extraSecret')
    expect(projectedNative).not.toHaveProperty('recipientUserId')
    expect(JSON.stringify(projectedNative)).not.toContain(SECRET_URL)
    expect(JSON.stringify(projectedNative)).not.toContain(SECRET_EXTERNAL_EXTRA)
    // Server payload retains recipientUserId for SSE audience matching.
    expect(nativeRunPayload.recipientUserId).toBe('77777777-7777-4777-8777-777777777777')
  })

  it('projects agent_orchestrator.web_search.progress without query, detail, or query-derived id', () => {
    const definition = getDeclaredEvent('agent_orchestrator.web_search.progress')
    expect(definition?.clientPayloadFields).toBeDefined()

    const withRunPayload = toProgressPayload(
      {
        seq: 4,
        at: '2026-12-28T00:00:00.000Z',
        phase: 'adapter',
        event: 'blocked',
        adapterId: 'tavily',
        detail: SECRET_DETAIL,
        metrics: { latencyMs: 420, resultCount: 0 },
      },
      {
        runId: RUN_ID,
        agentId: AGENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        query: SECRET_QUERY,
      },
    )

    const projectedWithRun = projectClientEventPayload(
      withRunPayload as unknown as Record<string, unknown>,
      definition!.clientPayloadFields!,
    )
    expect(projectedWithRun).toEqual({
      id: RUN_ID,
      runId: RUN_ID,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      sequence: 4,
      phase: 'adapter',
      event: 'blocked',
      adapterId: 'tavily',
      latencyMs: 420,
      resultCount: 0,
    })
    expect(projectedWithRun).not.toHaveProperty('query')
    expect(projectedWithRun).not.toHaveProperty('detail')
    expect(JSON.stringify(projectedWithRun)).not.toContain(SECRET_QUERY)
    expect(JSON.stringify(projectedWithRun)).not.toContain(SECRET_DETAIL)

    const withoutRunPayload = toProgressPayload(
      {
        seq: 1,
        at: '2026-12-28T00:00:00.000Z',
        phase: 'adapter',
        event: 'started',
        adapterId: 'tavily',
        detail: SECRET_DETAIL,
      },
      {
        runId: null,
        agentId: AGENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        query: SECRET_QUERY,
      },
    )

    const projectedWithoutRun = projectClientEventPayload(
      withoutRunPayload as unknown as Record<string, unknown>,
      definition!.clientPayloadFields!,
    )
    expect(typeof projectedWithoutRun.id).toBe('string')
    expect((projectedWithoutRun.id as string).length).toBeGreaterThan(0)
    expect(projectedWithoutRun.id).not.toBe(SECRET_QUERY)
    expect(projectedWithoutRun.runId).toBeNull()
    expect(projectedWithoutRun).not.toHaveProperty('query')
    expect(projectedWithoutRun).not.toHaveProperty('detail')
    expect(JSON.stringify(projectedWithoutRun)).not.toContain(SECRET_QUERY)
    expect(JSON.stringify(projectedWithoutRun)).not.toContain(SECRET_DETAIL)
  })

  it('emits opaque correlation ids from createStepEmitter outside a run and projects away query and detail', async () => {
    const emitted: Array<{ event: string; payload: Record<string, unknown> }> = []
    const previousBus = getGlobalEventBus()
    setGlobalEventBus({
      async emit(event: string, payload: unknown) {
        emitted.push({ event, payload: payload as Record<string, unknown> })
      },
    })

    try {
      const emitStep = createStepEmitter({
        runId: null,
        agentId: AGENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        query: SECRET_QUERY,
      })
      emitStep({
        seq: 1,
        at: '2026-12-28T00:00:00.000Z',
        phase: 'adapter',
        event: 'started',
        adapterId: 'tavily',
      })
      emitStep({
        seq: 2,
        at: '2026-12-28T00:00:01.000Z',
        phase: 'adapter',
        event: 'blocked',
        adapterId: 'tavily',
        detail: SECRET_DETAIL,
        metrics: { latencyMs: 125, resultCount: 0 },
      })
      await Promise.resolve()

      expect(emitted).toHaveLength(2)
      const definition = getDeclaredEvent('agent_orchestrator.web_search.progress')
      expect(definition?.clientPayloadFields).toBeDefined()

      const projectedFirst = projectClientEventPayload(emitted[0].payload, definition!.clientPayloadFields!)
      const projectedSecond = projectClientEventPayload(emitted[1].payload, definition!.clientPayloadFields!)
      expect(projectedFirst.id).toBe(projectedSecond.id)
      expect(typeof projectedFirst.id).toBe('string')
      expect(projectedFirst.id).not.toContain(SECRET_QUERY)
      expect(projectedSecond).not.toHaveProperty('query')
      expect(projectedSecond).not.toHaveProperty('detail')
      expect(JSON.stringify(projectedSecond)).not.toContain(SECRET_QUERY)
      expect(JSON.stringify(projectedSecond)).not.toContain(SECRET_DETAIL)
    } finally {
      setGlobalEventBus(previousBus as never)
    }
  })
})
