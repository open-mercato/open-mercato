import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { resolveJudgeSampleRate, shouldSampleForJudge } from '../lib/eval/sampling'
import {
  deleteAgentProposalsByIds,
  deleteAgentRunsWithTraceByIds,
  insertAgentProposalFixtures,
} from './helpers/agentPerfFixtures'
import {
  OTEL_DEPLOYMENT_DISABLED_REASON,
  OTEL_INGEST_SKIP_REASON,
  OTEL_RECEIVER_PORT_BUSY_REASON,
  attributeString,
  countOtherEnabledJudgeAssertions,
  deleteEvalAssertionsByIds,
  ingestSignedRun,
  insertUnresolvableJudgeAssertion,
  readOtelSettings,
  requestsForRun,
  restoreOtelSettings,
  saveOtelSettings,
  spanEvents,
  spansOf,
  startFakeOtlpReceiver,
  type FakeOtlpReceiver,
  type OtelExportSettingsResponse,
  type OtlpSpan,
  type ReceivedOtlpRequest,
} from './helpers/otelExportFixtures'

/**
 * TC-AGENT-OTEL-005: results committed after a run's first OTel export are
 * re-exported under the run's original trace id.
 *
 * Gated like TC-AGENT-OTEL-002: the delivery cases run only when the app under
 * test is started with the OTel export env below, and skip with an explicit
 * reason otherwise (CI does not set them), when port 4319 is taken, or when the
 * test process cannot sign ingests for the app (different `JWT_SECRET`):
 *
 *   OM_AGENT_OTEL_EXPORT=on \
 *   OM_AGENT_OTEL_EXPORT_ENDPOINT=http://127.0.0.1:4319/v1/traces \
 *   OM_AGENT_OTEL_EXPORT_DELAY_MS=0 \
 *   OM_AGENT_OTEL_TRACE_URL_TEMPLATE='http://127.0.0.1:16686/trace/{traceId}' \
 *   OM_AGENT_LLM_JUDGE_SAMPLE_RATE=1 \
 *   yarn test:integration:ephemeral:start
 *
 * Delivery goes through the persistent subscribers and the export and judge
 * queue workers, which the ephemeral runner spawns in-process
 * (`AUTO_SPAWN_WORKERS=true`). Both cases seed rows over SQL, so the spec must
 * run against the database of the app under test (`DATABASE_URL`).
 *
 * Late decision: an ingested run is exported once with no disposition span. A
 * pending proposal is then seeded for it and approved through
 * `POST /api/agent_orchestrator/proposals/:id/dispose`; the
 * `agent_orchestrator.proposal.disposed` subscriber re-exports the run, and the
 * new request carries an `om.proposal.disposition` span for that proposal with
 * disposition `approved`, every span on the trace id from `GET /runs/:id`.
 *
 * Late judge result: an enabled `llm_judge` assertion whose `rubricRef` names
 * no rubric is seeded for the spec's agent (the API refuses such a ref, so it
 * is inserted over SQL). The judge worker records it as a SKIPPED result
 * without calling a model, so no LLM provider is needed. Ingest enqueues the
 * judge only for sampled runs, and sampling is a pure hash of the run id, so the
 * spec ingests until a run falls inside the DEFAULT rate: such a run is judged
 * at the default rate and at `OM_AGENT_LLM_JUDGE_SAMPLE_RATE=1` alike. If no
 * judge result is recorded (a lower configured rate, or no judge worker) the
 * case fails with that reason rather than passing. Another enabled `llm_judge`
 * assertion applying to every agent would need a live model and abort the
 * judge pass, so the case skips when one exists. A request after the first
 * export then carries a `gen_ai.evaluation.result` event named after the
 * assertion key on the run's `invoke_agent` span, on the run's trace id.
 */

const DECISION_AGENT_ID = 'it.otel_late_decision'
const JUDGE_AGENT_ID = 'it.otel_late_judge'
const DELIVERY_TIMEOUT_MS = 30_000
const JUDGE_TIMEOUT_MS = 60_000
const MAX_SAMPLING_INGESTS = 60
const SEEDED_OPTION_ID = 'primary'
const DISPOSITION_SPAN = 'om.proposal.disposition'
const PROPOSAL_ID_ATTRIBUTE = 'om.proposal.id'
const DISPOSITION_ATTRIBUTE = 'om.proposal.disposition'
const EVALUATION_RESULT_EVENT = 'gen_ai.evaluation.result'
const EVALUATION_NAME_ATTRIBUTE = 'gen_ai.evaluation.name'
const OTHER_JUDGE_ASSERTION_REASON =
  'another enabled llm_judge assertion applies to every agent — it needs a live model, and its failure aborts the judge pass that records the seeded result'

type RunDetail = {
  otel?: { traceId?: string } | null
  evalResults?: Array<{ assertionKey?: string }>
}

function buildTrace(agentId: string) {
  return {
    runtime: 'integration-test',
    externalRunId: `it-otel-005-${randomUUID()}`,
    agentId,
    status: 'ok' as const,
    input: { question: 'late results' },
    output: { kind: 'research', data: { answer: 'late results' } },
    spans: [
      {
        externalSpanId: 'llm-1',
        sequence: 0,
        name: 'chat gpt-4o-mini',
        kind: 'llm' as const,
        startedAt: new Date(Date.now() - 3_000).toISOString(),
        durationMs: 500,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-4o-mini',
        },
      },
    ],
  }
}

async function readRunDetail(request: APIRequestContext, token: string, runId: string): Promise<RunDetail> {
  const response = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${runId}`, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<RunDetail>(response)) ?? {}
}

async function readTraceId(request: APIRequestContext, token: string, runId: string): Promise<string> {
  const traceId = (await readRunDetail(request, token, runId)).otel?.traceId
  expect(typeof traceId, 'the run detail carries the exported trace id').toBe('string')
  return traceId!
}

async function waitForFirstExport(receiver: FakeOtlpReceiver, runId: string): Promise<void> {
  await expect
    .poll(() => requestsForRun(receiver.requests, runId).length, {
      message: 'the export worker delivers the run to the receiver',
      timeout: DELIVERY_TIMEOUT_MS,
      intervals: [500, 1_000],
    })
    .toBeGreaterThan(0)
}

function dispositionSpan(received: ReceivedOtlpRequest, proposalId: string): OtlpSpan | undefined {
  return spansOf(received.body).find(
    (span) => span.name === DISPOSITION_SPAN && attributeString(span.attributes, PROPOSAL_ID_ATTRIBUTE) === proposalId,
  )
}

function evaluationSpan(received: ReceivedOtlpRequest, assertionKey: string): OtlpSpan | undefined {
  return spansOf(received.body).find((span) =>
    spanEvents(span, EVALUATION_RESULT_EVENT).some(
      (event) => attributeString(event.attributes, EVALUATION_NAME_ATTRIBUTE) === assertionKey,
    ),
  )
}

function lateRequests(receiver: FakeOtlpReceiver, runId: string): ReceivedOtlpRequest[] {
  return requestsForRun(receiver.requests, runId).slice(1)
}

async function optIn(request: APIRequestContext, token: string, initial: OtelExportSettingsResponse): Promise<void> {
  const enable = await saveOtelSettings(
    request,
    token,
    { enabled: true, content: 'none', exportUserIds: false },
    initial.updatedAt,
  )
  expect(enable.status(), await enable.text()).toBe(200)
}

test.describe('TC-AGENT-OTEL-005: late decisions and judge results reach the OTLP receiver', () => {
  test('a decision committed after the first export is re-exported on the original trace', async ({ request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const initial = await readOtelSettings(request, adminToken)
    test.skip(!initial.deployment?.enabled, OTEL_DEPLOYMENT_DISABLED_REASON)

    const receiver: FakeOtlpReceiver | null = await startFakeOtlpReceiver()
    test.skip(!receiver, OTEL_RECEIVER_PORT_BUSY_REASON)

    const scope = getTokenScope(adminToken)
    const runIds: string[] = []
    const proposalIds: string[] = []
    try {
      await optIn(request, adminToken, initial)

      const runId = await ingestSignedRun(request, adminToken, buildTrace(DECISION_AGENT_ID))
      test.skip(runId === null, OTEL_INGEST_SKIP_REASON)
      runIds.push(runId!)

      await waitForFirstExport(receiver!, runId!)
      expect(requestsForRun(receiver!.requests, runId!)).toHaveLength(1)
      const traceId = await readTraceId(request, adminToken, runId!)

      const [proposalId] = await insertAgentProposalFixtures([
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          agentId: DECISION_AGENT_ID,
          runId: runId!,
          createdAt: new Date(),
        },
      ])
      proposalIds.push(proposalId)
      expect(dispositionSpan(requestsForRun(receiver!.requests, runId!)[0], proposalId)).toBeUndefined()

      const dispose = await apiRequest(request, 'POST', `/api/agent_orchestrator/proposals/${proposalId}/dispose`, {
        token: adminToken,
        data: { disposition: 'approved', selectedOptionId: SEEDED_OPTION_ID },
      })
      expect(dispose.status(), await dispose.text()).toBe(200)

      await expect
        .poll(() => lateRequests(receiver!, runId!).some((received) => Boolean(dispositionSpan(received, proposalId))), {
          message: 'the proposal.disposed subscriber re-exports the run with the decision',
          timeout: DELIVERY_TIMEOUT_MS,
          intervals: [500, 1_000],
        })
        .toBe(true)

      const reExport = lateRequests(receiver!, runId!).find((received) => Boolean(dispositionSpan(received, proposalId)))!
      const span = dispositionSpan(reExport, proposalId)!
      expect(attributeString(span.attributes, DISPOSITION_ATTRIBUTE)).toBe('approved')
      expect(span.traceId).toBe(traceId)
      const root = spansOf(reExport.body).find((candidate) => candidate.name === `invoke_agent ${DECISION_AGENT_ID}`)
      expect(root, 'the re-export carries the run root').toBeTruthy()
      expect(span.parentSpanId).toBe(root!.spanId)
      for (const exported of spansOf(reExport.body)) expect(exported.traceId).toBe(traceId)
    } finally {
      await receiver?.close()
      await restoreOtelSettings(request, adminToken, initial.settings ?? null)
      await deleteAgentProposalsByIds(proposalIds).catch(() => undefined)
      await deleteAgentRunsWithTraceByIds(runIds).catch(() => undefined)
    }
  })

  test('a judge result committed after the first export is re-exported on the original trace', async ({ request }) => {
    test.setTimeout(240_000)
    const adminToken = await getAuthToken(request, 'admin')
    const initial = await readOtelSettings(request, adminToken)
    test.skip(!initial.deployment?.enabled, OTEL_DEPLOYMENT_DISABLED_REASON)

    const scope = getTokenScope(adminToken)
    const assertionIds: string[] = []
    const runIds: string[] = []
    let receiver: FakeOtlpReceiver | null = null
    try {
      const assertion = await insertUnresolvableJudgeAssertion(scope, JUDGE_AGENT_ID)
      assertionIds.push(assertion.id)
      const otherJudges = await countOtherEnabledJudgeAssertions(scope, JUDGE_AGENT_ID, assertionIds)
      test.skip(otherJudges > 0, OTHER_JUDGE_ASSERTION_REASON)

      receiver = await startFakeOtlpReceiver()
      test.skip(!receiver, OTEL_RECEIVER_PORT_BUSY_REASON)
      await optIn(request, adminToken, initial)

      const defaultRate = resolveJudgeSampleRate({})
      let runId: string | null = null
      for (let attempt = 0; attempt < MAX_SAMPLING_INGESTS && runId === null; attempt += 1) {
        const ingested = await ingestSignedRun(request, adminToken, buildTrace(JUDGE_AGENT_ID))
        test.skip(ingested === null, OTEL_INGEST_SKIP_REASON)
        runIds.push(ingested!)
        if (shouldSampleForJudge(ingested!, defaultRate)) runId = ingested
      }
      expect(runId, `one of ${MAX_SAMPLING_INGESTS} ingested runs falls inside the default judge sample rate`).not.toBeNull()

      await waitForFirstExport(receiver!, runId!)
      const traceId = await readTraceId(request, adminToken, runId!)

      await expect
        .poll(
          async () =>
            ((await readRunDetail(request, adminToken, runId!)).evalResults ?? []).some(
              (result) => result.assertionKey === assertion.key,
            ),
          {
            message:
              'the llm_judge worker records the seeded assertion for a run sampled at the default rate — check that OM_AGENT_LLM_JUDGE_SAMPLE_RATE is unset or 1 and that the judge worker runs',
            timeout: JUDGE_TIMEOUT_MS,
            intervals: [500, 1_000, 2_000],
          },
        )
        .toBe(true)

      await expect
        .poll(() => lateRequests(receiver!, runId!).some((received) => Boolean(evaluationSpan(received, assertion.key))), {
          message: 'the judge worker re-exports the run once its result is committed',
          timeout: DELIVERY_TIMEOUT_MS,
          intervals: [500, 1_000],
        })
        .toBe(true)

      const reExport = lateRequests(receiver!, runId!).find((received) => Boolean(evaluationSpan(received, assertion.key)))!
      const span = evaluationSpan(reExport, assertion.key)!
      expect(span.name).toBe(`invoke_agent ${JUDGE_AGENT_ID}`)
      expect(attributeString(span.attributes, 'om.run.id')).toBe(runId)
      expect(span.traceId).toBe(traceId)
      for (const exported of spansOf(reExport.body)) expect(exported.traceId).toBe(traceId)
    } finally {
      await receiver?.close()
      await restoreOtelSettings(request, adminToken, initial.settings ?? null)
      await deleteAgentRunsWithTraceByIds(runIds).catch(() => undefined)
      await deleteEvalAssertionsByIds(assertionIds).catch(() => undefined)
    }
  })
})
