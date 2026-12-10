import { beforeEach, describe, expect, jest, test } from '@jest/globals'

const runLlmJudgeForRun = jest.fn<(...args: unknown[]) => Promise<{ judged: number; skipped: number }>>()
const enqueueOtelExportForRunEvent = jest.fn<(...args: unknown[]) => Promise<boolean>>()
const queueEnqueue = jest.fn<(...args: unknown[]) => Promise<string>>()
const getAgentOrchestratorQueue = jest.fn((_name: string) => ({ enqueue: queueEnqueue }))

const em = { fork: () => em }
const container = { resolve: (_name: string) => em }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))

jest.mock('../lib/eval/llmJudge', () => ({
  createModelJudge: () => async () => ({ passed: true, score: 1, feedback: '' }),
  runLlmJudgeForRun: (...args: unknown[]) => runLlmJudgeForRun(...args),
}))

jest.mock('../lib/trace/otel/exportJob', () => ({
  enqueueOtelExportForRunEvent: (...args: unknown[]) => enqueueOtelExportForRunEvent(...args),
}))

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE: 'agent-orchestrator-llm-judge',
  AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE: 'agent-orchestrator-otel-export',
  getAgentOrchestratorQueue: (name: string) => getAgentOrchestratorQueue(name),
}))

import handle from '../workers/llm-judge'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import type { LlmJudgeJobPayload } from '../lib/queue'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'

function job(payload: LlmJudgeJobPayload): QueuedJob<LlmJudgeJobPayload> {
  return { payload } as unknown as QueuedJob<LlmJudgeJobPayload>
}

const ctx = {} as JobContext

beforeEach(() => {
  runLlmJudgeForRun.mockReset()
  enqueueOtelExportForRunEvent.mockReset()
  enqueueOtelExportForRunEvent.mockResolvedValue(true)
  queueEnqueue.mockReset()
  getAgentOrchestratorQueue.mockClear()
})

describe('llm-judge worker re-exports the run once judge results are written', () => {
  test('enqueues an OTel re-export for the judged run through the run-event gate', async () => {
    runLlmJudgeForRun.mockResolvedValue({ judged: 2, skipped: 0 })
    await handle(job({ runId: RUN_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }), ctx)
    expect(enqueueOtelExportForRunEvent).toHaveBeenCalledTimes(1)
    const [payload, gateContainer, deps] = enqueueOtelExportForRunEvent.mock.calls[0] as [
      unknown,
      unknown,
      { enqueue: (job: unknown, options?: unknown) => Promise<unknown> },
    ]
    expect(payload).toEqual({ id: RUN_ID, tenantId: TENANT_ID })
    expect(gateContainer).toBe(container)
    await deps.enqueue({ runId: RUN_ID, attempt: 0 }, { delayMs: 10 })
    expect(getAgentOrchestratorQueue).toHaveBeenCalledWith('agent-orchestrator-otel-export')
    expect(queueEnqueue).toHaveBeenCalledWith({ runId: RUN_ID, attempt: 0 }, { delayMs: 10 })
  })

  test('re-exports results an earlier delivery of the job already committed', async () => {
    runLlmJudgeForRun.mockResolvedValue({ judged: 0, skipped: 3 })
    await handle(job({ runId: RUN_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }), ctx)
    expect(enqueueOtelExportForRunEvent).toHaveBeenCalledTimes(1)
    expect(enqueueOtelExportForRunEvent.mock.calls[0][0]).toEqual({ id: RUN_ID, tenantId: TENANT_ID })
  })

  test('does not re-export when the run has no judge results', async () => {
    runLlmJudgeForRun.mockResolvedValue({ judged: 0, skipped: 0 })
    await handle(job({ runId: RUN_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }), ctx)
    expect(enqueueOtelExportForRunEvent).not.toHaveBeenCalled()
  })

  test('fails the job when the export enqueue fails, so the retry re-sends the committed results', async () => {
    runLlmJudgeForRun.mockResolvedValue({ judged: 1, skipped: 0 })
    const queueDown = new Error('redis down')
    queueEnqueue.mockRejectedValue(queueDown)
    enqueueOtelExportForRunEvent.mockImplementation(async (...args: unknown[]) => {
      const deps = args[2] as { enqueue: (job: unknown, options?: unknown) => Promise<unknown> }
      try {
        await deps.enqueue({ runId: RUN_ID, attempt: 0 }, { delayMs: 0 })
        return true
      } catch {
        return false
      }
    })
    await expect(handle(job({ runId: RUN_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }), ctx)).rejects.toMatchObject({
      cause: queueDown,
    })
  })

  test('completes the job when the export gate declines without an enqueue failure', async () => {
    runLlmJudgeForRun.mockResolvedValue({ judged: 1, skipped: 0 })
    enqueueOtelExportForRunEvent.mockResolvedValue(false)
    await expect(handle(job({ runId: RUN_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }), ctx)).resolves.toBeUndefined()
    expect(queueEnqueue).not.toHaveBeenCalled()
  })

  test('does not re-export when the judge failed', async () => {
    runLlmJudgeForRun.mockRejectedValue(new Error('provider down'))
    await expect(handle(job({ runId: RUN_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }), ctx)).resolves.toBeUndefined()
    expect(enqueueOtelExportForRunEvent).not.toHaveBeenCalled()
  })

  test('ignores a job without a run id or scope', async () => {
    await handle(job({ runId: '', scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }), ctx)
    expect(runLlmJudgeForRun).not.toHaveBeenCalled()
    expect(enqueueOtelExportForRunEvent).not.toHaveBeenCalled()
  })
})
