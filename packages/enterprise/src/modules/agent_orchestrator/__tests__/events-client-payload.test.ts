import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import { eventsConfig } from '../events'

/** Ids, counters, verdicts and timings: what a browser of the organization may receive. */
const ALLOWED_CLIENT_FIELDS = new Set([
  'id',
  'tenantId',
  'organizationId',
  'recipientUserId',
  'runId',
  'agentRunId',
  'clientRunId',
  'agentId',
  'agentDefinitionId',
  'agentPrincipalId',
  'grantId',
  'proposalId',
  'selectedOptionId',
  'suiteRunId',
  'evalCaseId',
  'processDefinitionId',
  'workflowId',
  'workflowInstanceId',
  'stepId',
  'callId',
  'adapterId',
  'artifactId',
  'artifactIds',
  'attachmentId',
  'entityId',
  'recordId',
  'dispositionByUserId',
  'reviewedByUserId',
  'revokedByUserId',
  'reviewedAt',
  'status',
  'resultKind',
  'disposition',
  'dispositionRule',
  'outcome',
  'result',
  'passed',
  'score',
  'passScore',
  'errorCount',
  'safetyRegressions',
  'count',
  'optionCount',
  'resultCount',
  'spansAppended',
  'toolCallsAppended',
  'created',
  'latencyMs',
  'sequence',
  'trialIndex',
  'stepIndex',
  'maxSteps',
  'source',
  'runtime',
  'issuer',
  'capability',
  'kind',
  'phase',
  'stage',
  'event',
  'channel',
  'external',
  'tool',
  'toolNames',
  'guardrailSetVersion',
  'version',
  'archivedVersion',
  'archivedVersions',
])

/** Filled only in frames addressed to one person; see `toProgressPayload`. */
const ADDRESSED_CLIENT_FIELDS = new Map([['agent_orchestrator.web_search.progress', ['query', 'detail']]])

const broadcastEvents = eventsConfig.events.filter((event) => event.clientBroadcast === true)

describe('agent_orchestrator events in the browser', () => {
  it('covers the broadcast events of the module', () => {
    expect(broadcastEvents.length).toBeGreaterThanOrEqual(20)
  })

  it.each(broadcastEvents.map((event) => event.id))('%s lists the metadata it sends', (eventId) => {
    const fields = getDeclaredEvent(eventId)?.clientPayloadFields ?? []
    const addressed = ADDRESSED_CLIENT_FIELDS.get(eventId) ?? []
    expect(fields).toEqual(expect.arrayContaining(['tenantId', 'organizationId', ...(addressed.length > 0 ? ['recipientUserId'] : [])]))
    expect(fields.filter((field) => !ALLOWED_CLIENT_FIELDS.has(field) && !addressed.includes(field))).toEqual([])
  })

  it('keeps the subject of a proposal with the server-side subscribers', () => {
    const payload = {
      id: 'proposal-1',
      runId: 'run-1',
      agentId: 'deals.health_check',
      source: 'production',
      optionCount: 2,
      workflowInstanceId: 'instance-1',
      stepId: 'review',
      subject: { type: 'deal', title: 'Renewal', value: 1200, facets: { owner: 'Anna' } },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }
    const { subject, ...metadata } = payload
    const fields = getDeclaredEvent('agent_orchestrator.proposal.created')!.clientPayloadFields!
    expect(projectClientEventPayload(payload, fields)).toEqual(metadata)
    expect(payload.subject).toBe(subject)
  })
})
