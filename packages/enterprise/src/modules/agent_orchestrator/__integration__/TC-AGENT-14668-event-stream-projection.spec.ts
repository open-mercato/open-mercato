import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { resolveIntegrationDatabaseUrl, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'

export const integrationMeta = {
  description:
    'Agent orchestrator browser SSE events omit errorMessage, subject, label, query, and detail for unprivileged staff (#14668)',
  dependsOnModules: ['agent_orchestrator', 'events'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES_AGENTS'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'
const POSTGRES_BRIDGE_CHANNEL = 'om_event_bridge'

type SseEventFrame = {
  raw: string
  id?: string
  payload?: Record<string, unknown>
  timestamp?: number
  organizationId?: string
}

type StaffEventStream = {
  events: SseEventFrame[]
  close: () => Promise<void>
}

async function openStaffEventStream(token: string): Promise<StaffEventStream> {
  const controller = new AbortController()
  const response = await fetch(new URL(EVENTS_STREAM_PATH, BASE_URL).toString(), {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    signal: controller.signal,
  })
  const reader = response.body?.getReader() ?? null
  let pump: Promise<void> = Promise.resolve()

  const close = async () => {
    controller.abort()
    await reader?.cancel().catch(() => undefined)
    await pump
  }

  try {
    expect(response.status, 'authenticated staff user can open /api/events/stream').toBe(200)
    expect(response.headers.get('content-type') ?? '').toContain('text/event-stream')
    expect(reader, 'SSE stream provides a readable body').toBeTruthy()

    const events: SseEventFrame[] = []
    let connected = false
    const decoder = new TextDecoder()

    pump = (async () => {
      let buffer = ''
      for (;;) {
        const { value, done } = await reader!.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          if (frame.split('\n').some((line) => line.startsWith(': connected'))) connected = true
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice(6))
            .join('\n')
          if (!data || data === ':heartbeat') continue
          try {
            const parsed = JSON.parse(data) as Omit<SseEventFrame, 'raw'>
            events.push({ ...parsed, raw: data })
          } catch {
            continue
          }
        }
      }
    })().catch(() => undefined)

    await expect
      .poll(() => connected, { timeout: 15_000, message: 'staff SSE stream flushes its connected comment' })
      .toBe(true)

    return { events, close }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * Publishes a cross-process browser bridge envelope over the default PostgreSQL
 * `LISTEN/NOTIFY` transport (`om_event_bridge`). Carries `options.tenantId` and
 * `options.organizationId` so strict database-runtime / RLS bridge validation
 * accepts the envelope and enforces organization scoping.
 */
async function publishBridgeEnvelope(event: string, payload: Record<string, unknown>): Promise<void> {
  const options = {
    ...(typeof payload.tenantId === 'string' ? { tenantId: payload.tenantId } : {}),
    ...(typeof payload.organizationId === 'string' ? { organizationId: payload.organizationId } : {}),
  }
  const envelope = JSON.stringify({
    event,
    payload,
    ...(Object.keys(options).length > 0 ? { options } : {}),
    originPid: process.pid,
    originInstanceId: `tc-agent-14668-${randomUUID()}`,
  })
  await withClient(async (client) => {
    await client.query('SELECT pg_notify($1, $2)', [POSTGRES_BRIDGE_CHANNEL, envelope])
  })
}

const EXPECTED_CLIENT_PAYLOAD_FIELDS: Record<string, string[]> = {
  'agent_orchestrator.run.completed': ['id', 'agentId', 'status', 'resultKind', 'tenantId', 'organizationId'],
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
}

test.describe('TC-AGENT-14668: agent_orchestrator SSE stream projects away sensitive fields', () => {
  test('declares safe clientPayloadFields and omits errorMessage, subject, label, query, and detail on /api/events/stream', async ({
    request,
  }) => {
    test.slow()
    expect(resolveIntegrationDatabaseUrl(), 'integration runner must provide DATABASE_URL').toBeTruthy()

    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenScope(adminToken)
    expect(tenantId).toBeTruthy()

    // 1. Live server event registry declares explicit clientPayloadFields allowlists for all four events.
    const eventsResponse = await apiRequest(
      request,
      'GET',
      '/api/events?module=agent_orchestrator&excludeTriggerExcluded=false',
      { token: superadminToken },
    )
    expect(eventsResponse.status(), 'GET /api/events succeeds for superadmin').toBe(200)
    const eventsBody = await readJsonSafe<{
      data?: Array<{ id?: string; clientBroadcast?: boolean; clientPayloadFields?: string[] }>
    }>(eventsResponse)
    const byId = new Map((eventsBody?.data ?? []).map((entry) => [entry.id, entry]))
    for (const [eventId, expectedFields] of Object.entries(EXPECTED_CLIENT_PAYLOAD_FIELDS)) {
      const declared = byId.get(eventId)
      expect(declared, `event ${eventId} is registered on the live server`).toBeDefined()
      expect(declared?.clientBroadcast).toBe(true)
      expect(declared?.clientPayloadFields).toEqual(expectedFields)
    }

    const stamp = uniqueStamp()
    let orgAId: string | null = null
    let orgBId: string | null = null
    const roleIds: string[] = []
    const userIds: string[] = []
    let sameOrgStream: StaffEventStream | null = null
    let foreignOrgStream: StaffEventStream | null = null

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-AGENT-14668 Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-AGENT-14668 Org B ${stamp}`,
        tenantId,
      })

      const createUnprivilegedStaff = async (label: string, organizationId: string) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          name: `qa-tc-agent-14668-${label}-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, {
          roleId,
          features: [],
          organizations: [organizationId],
        })
        const email = `qa-tc-agent-14668-${label}-${stamp}@example.com`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password: FIXTURE_PASSWORD,
          organizationId,
          roles: [roleId],
        })
        userIds.push(userId)
        return {
          userId,
          token: await getAuthToken(request, email, FIXTURE_PASSWORD),
        }
      }

      const unprivilegedOrgA = await createUnprivilegedStaff('org-a', orgAId)
      const unprivilegedOrgB = await createUnprivilegedStaff('org-b', orgBId)

      // 2. Control: zero-feature staff user gets 403 on agent_orchestrator APIs.
      for (const path of [
        '/api/agent_orchestrator/runs',
        '/api/agent_orchestrator/proposals',
        '/api/agent_orchestrator/agents',
      ]) {
        const forbidden = await apiRequest(request, 'GET', path, { token: unprivilegedOrgA.token })
        expect(forbidden.status(), `zero-feature user gets 403 on ${path}`).toBe(403)
      }

      // 3. Open live SSE streams for both same-org and foreign-org unprivileged staff users.
      sameOrgStream = await openStaffEventStream(unprivilegedOrgA.token)
      foreignOrgStream = await openStaffEventStream(unprivilegedOrgB.token)

      const runId = randomUUID()
      const nativeProgressRunId = randomUUID()
      const nativeClientRunId = randomUUID()
      const proposalId = randomUUID()
      const workflowInstanceId = randomUUID()
      const secretError = `SECRET-ERR-${stamp}-model-prompt-excerpt`
      const secretRecordName = `SECRET-DEAL-${stamp}-Acme-Acquisition`
      const secretSubjectTitle = `SECRET-TITLE-${stamp}-Settlement`
      const secretLabel = `https://private.example.test/secret-${stamp}`
      const secretExternalExtra = `SECRET-EXTRA-${stamp}-transcript`
      const secretQuery = `SECRET-QUERY-${stamp}-confidential-search`
      const secretDetail = `SECRET-DETAIL-${stamp}-adapter-error`

      const fixtures: Array<{ event: string; matchKey: 'id' | 'runId'; matchValue: string; payload: Record<string, unknown> }> = [
        {
          event: 'agent_orchestrator.run.completed',
          matchKey: 'id',
          matchValue: runId,
          payload: {
            id: runId,
            agentId: 'crm.deal_researcher',
            status: 'error',
            errorMessage: secretError,
            tenantId,
            organizationId: orgAId,
          },
        },
        {
          event: 'agent_orchestrator.proposal.created',
          matchKey: 'id',
          matchValue: proposalId,
          payload: {
            id: proposalId,
            runId,
            agentId: 'crm.deal_researcher',
            source: 'runtime',
            optionCount: 2,
            workflowInstanceId,
            stepId: 'step_agent_review',
            subject: {
              subjectType: 'deal',
              subjectId: randomUUID(),
              subjectLabel: secretRecordName,
              subjectTitle: secretSubjectTitle,
              valueMinor: 500000,
              currency: 'EUR',
              fraud: true,
            },
            tenantId,
            organizationId: orgAId,
          },
        },
        {
          event: 'agent_orchestrator.run.progress',
          matchKey: 'runId',
          matchValue: runId,
          payload: {
            id: runId,
            runId,
            agentId: 'crm.deal_researcher',
            tenantId,
            organizationId: orgAId,
            sequence: 1,
            callId: 'tc-1',
            tool: 'web_search',
            phase: 'started',
            status: 'ok',
            external: true,
            channel: 'external-runtime',
            label: secretLabel,
            transcriptSnippet: secretExternalExtra,
          },
        },
        {
          event: 'agent_orchestrator.run.progress',
          matchKey: 'runId',
          matchValue: nativeProgressRunId,
          payload: {
            id: nativeProgressRunId,
            runId: nativeProgressRunId,
            agentId: 'crm.deal_researcher',
            tenantId,
            organizationId: orgAId,
            recipientUserId: unprivilegedOrgA.userId,
            clientRunId: nativeClientRunId,
            sequence: 2,
            stage: 'tools_started',
            stepIndex: 1,
            maxSteps: 5,
            toolNames: ['sales.get_order'],
            label: secretLabel,
            transcriptSnippet: secretExternalExtra,
          },
        },
        {
          event: 'agent_orchestrator.web_search.progress',
          matchKey: 'runId',
          matchValue: runId,
          payload: {
            id: runId,
            runId,
            agentId: 'crm.deal_researcher',
            tenantId,
            organizationId: orgAId,
            sequence: 2,
            phase: 'adapter',
            event: 'blocked',
            adapterId: 'tavily',
            latencyMs: 320,
            resultCount: 0,
            query: secretQuery,
            detail: secretDetail,
          },
        },
      ]

      // Publish over PostgreSQL LISTEN/NOTIFY bridge (retrying only missing events in case
      // the freshly opened SSE connection is still finishing its initial LISTEN handshake).
      await expect
        .poll(
          async () => {
            const missing = fixtures.filter(
              (fixture) =>
                !sameOrgStream!.events.some(
                  (frame) =>
                    frame.id === fixture.event && frame.payload?.[fixture.matchKey] === fixture.matchValue,
                ),
            )
            for (const fixture of missing) {
              await publishBridgeEnvelope(fixture.event, fixture.payload)
            }
            return fixtures.every((fixture) =>
              sameOrgStream!.events.some(
                (frame) =>
                  frame.id === fixture.event && frame.payload?.[fixture.matchKey] === fixture.matchValue,
              ),
            )
          },
          { timeout: 15_000, intervals: [250, 500, 1000], message: 'same-org SSE stream receives all four projected agent events' },
        )
        .toBe(true)

      const runCompletedFrame = sameOrgStream.events.find(
        (frame) => frame.id === 'agent_orchestrator.run.completed' && frame.payload?.id === runId,
      )
      expect(runCompletedFrame?.payload).toEqual({
        id: runId,
        agentId: 'crm.deal_researcher',
        status: 'error',
        tenantId,
        organizationId: orgAId,
      })
      expect(runCompletedFrame?.payload).not.toHaveProperty('errorMessage')
      expect(runCompletedFrame?.raw).not.toContain(secretError)

      const proposalCreatedFrame = sameOrgStream.events.find(
        (frame) => frame.id === 'agent_orchestrator.proposal.created' && frame.payload?.id === proposalId,
      )
      expect(proposalCreatedFrame?.payload).toEqual({
        id: proposalId,
        runId,
        agentId: 'crm.deal_researcher',
        source: 'runtime',
        optionCount: 2,
        workflowInstanceId,
        stepId: 'step_agent_review',
        tenantId,
        organizationId: orgAId,
      })
      expect(proposalCreatedFrame?.payload).not.toHaveProperty('subject')
      expect(proposalCreatedFrame?.raw).not.toContain(secretRecordName)
      expect(proposalCreatedFrame?.raw).not.toContain(secretSubjectTitle)

      const runProgressFrame = sameOrgStream.events.find(
        (frame) => frame.id === 'agent_orchestrator.run.progress' && frame.payload?.runId === runId,
      )
      expect(runProgressFrame?.payload).toEqual({
        id: runId,
        runId,
        agentId: 'crm.deal_researcher',
        tenantId,
        organizationId: orgAId,
        sequence: 1,
        callId: 'tc-1',
        tool: 'web_search',
        phase: 'started',
        status: 'ok',
        external: true,
        channel: 'external-runtime',
      })
      expect(runProgressFrame?.payload).not.toHaveProperty('label')
      expect(runProgressFrame?.payload).not.toHaveProperty('transcriptSnippet')
      expect(runProgressFrame?.raw).not.toContain(secretLabel)
      expect(runProgressFrame?.raw).not.toContain(secretExternalExtra)

      const nativeProgressFrame = sameOrgStream.events.find(
        (frame) => frame.id === 'agent_orchestrator.run.progress' && frame.payload?.runId === nativeProgressRunId,
      )
      expect(nativeProgressFrame?.payload).toEqual({
        id: nativeProgressRunId,
        runId: nativeProgressRunId,
        agentId: 'crm.deal_researcher',
        tenantId,
        organizationId: orgAId,
        clientRunId: nativeClientRunId,
        sequence: 2,
        stage: 'tools_started',
        stepIndex: 1,
        maxSteps: 5,
        toolNames: ['sales.get_order'],
      })
      expect(nativeProgressFrame?.payload).not.toHaveProperty('label')
      expect(nativeProgressFrame?.payload).not.toHaveProperty('transcriptSnippet')
      expect(nativeProgressFrame?.payload).not.toHaveProperty('recipientUserId')
      expect(nativeProgressFrame?.raw).not.toContain(secretLabel)
      expect(nativeProgressFrame?.raw).not.toContain(secretExternalExtra)

      const webSearchFrame = sameOrgStream.events.find(
        (frame) => frame.id === 'agent_orchestrator.web_search.progress' && frame.payload?.runId === runId,
      )
      expect(webSearchFrame?.payload).toEqual({
        id: runId,
        runId,
        agentId: 'crm.deal_researcher',
        tenantId,
        organizationId: orgAId,
        sequence: 2,
        phase: 'adapter',
        event: 'blocked',
        adapterId: 'tavily',
        latencyMs: 320,
        resultCount: 0,
      })
      expect(webSearchFrame?.payload).not.toHaveProperty('query')
      expect(webSearchFrame?.payload).not.toHaveProperty('detail')
      expect(webSearchFrame?.raw).not.toContain(secretQuery)
      expect(webSearchFrame?.raw).not.toContain(secretDetail)

      // 4. Control: foreign-org staff user receives Org B's own event (proving its stream is live)
      //    and receives none of Org A's events.
      const orgBRunId = randomUUID()
      await expect
        .poll(
          async () => {
            if (
              !foreignOrgStream!.events.some(
                (frame) => frame.id === 'agent_orchestrator.run.completed' && frame.payload?.id === orgBRunId,
              )
            ) {
              await publishBridgeEnvelope('agent_orchestrator.run.completed', {
                id: orgBRunId,
                agentId: 'crm.deal_researcher',
                status: 'ok',
                resultKind: 'research',
                tenantId,
                organizationId: orgBId,
              })
            }
            return foreignOrgStream!.events.some(
              (frame) => frame.id === 'agent_orchestrator.run.completed' && frame.payload?.id === orgBRunId,
            )
          },
          { timeout: 15_000, intervals: [250, 500, 1000], message: 'foreign-org SSE stream receives its own Org B control event' },
        )
        .toBe(true)

      const foreignLeaks = foreignOrgStream.events.filter(
        (frame) =>
          frame.payload?.id === runId ||
          frame.payload?.id === nativeProgressRunId ||
          frame.payload?.id === proposalId ||
          frame.payload?.runId === runId ||
          frame.payload?.runId === nativeProgressRunId,
      )
      expect(foreignLeaks).toEqual([])
      expect(
        sameOrgStream.events.filter((frame) => frame.payload?.id === orgBRunId),
      ).toEqual([])
    } finally {
      await sameOrgStream?.close()
      await foreignOrgStream?.close()
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
    }
  })
})
