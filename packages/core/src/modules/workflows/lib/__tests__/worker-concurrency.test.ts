import { describe, test, expect } from '@jest/globals'
import {
  DEFAULT_WORKFLOW_ACTIVITIES_CONCURRENCY,
  DEFAULT_WORKFLOW_INVOKE_AGENT_CONCURRENCY,
  MAX_WORKFLOW_WORKER_CONCURRENCY,
  parsePositiveWorkerConcurrency,
  resolveWorkflowActivitiesConcurrency,
  resolveWorkflowInvokeAgentConcurrency,
} from '../worker-concurrency'
import { metadata as activitiesMetadata } from '../../workers/workflow-activities.worker'
import { metadata as invokeAgentMetadata } from '../../workers/workflow-invoke-agent.worker'

describe('workflow worker concurrency resolution', () => {
  test('defaults both workflow queues to concurrency 5', () => {
    expect(resolveWorkflowActivitiesConcurrency({})).toBe(5)
    expect(resolveWorkflowInvokeAgentConcurrency({})).toBe(5)
    expect(DEFAULT_WORKFLOW_ACTIVITIES_CONCURRENCY).toBe(5)
    expect(DEFAULT_WORKFLOW_INVOKE_AGENT_CONCURRENCY).toBe(5)
  })

  test('prefers canonical WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY over legacy WORKFLOW_WORKER_CONCURRENCY', () => {
    expect(
      resolveWorkflowActivitiesConcurrency({
        WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY: '8',
        WORKFLOW_WORKER_CONCURRENCY: '3',
      }),
    ).toBe(8)
  })

  test('falls back to legacy WORKFLOW_WORKER_CONCURRENCY when canonical env var is unset or blank', () => {
    expect(
      resolveWorkflowActivitiesConcurrency({
        WORKFLOW_WORKER_CONCURRENCY: '7',
      }),
    ).toBe(7)
    expect(
      resolveWorkflowActivitiesConcurrency({
        WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY: '   ',
        WORKFLOW_WORKER_CONCURRENCY: '4',
      }),
    ).toBe(4)
  })

  test.each([undefined, '', '   ', 'abc', '0', '-1', '3.5', '5abc', 'NaN', 'Infinity'])(
    'rejects invalid concurrency value %p and falls back to default',
    (raw) => {
      expect(parsePositiveWorkerConcurrency(raw, 5)).toBe(5)
      expect(
        resolveWorkflowActivitiesConcurrency({
          WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY: raw,
        }),
      ).toBe(5)
      expect(
        resolveWorkflowInvokeAgentConcurrency({
          WORKERS_WORKFLOW_INVOKE_AGENT_CONCURRENCY: raw,
        }),
      ).toBe(5)
    },
  )

  test('clamps values above MAX_WORKFLOW_WORKER_CONCURRENCY (20)', () => {
    expect(parsePositiveWorkerConcurrency('50', 5)).toBe(MAX_WORKFLOW_WORKER_CONCURRENCY)
    expect(
      resolveWorkflowActivitiesConcurrency({ WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY: '99' }),
    ).toBe(20)
    expect(
      resolveWorkflowInvokeAgentConcurrency({ WORKERS_WORKFLOW_INVOKE_AGENT_CONCURRENCY: '42' }),
    ).toBe(20)
  })

  test('worker metadata exports positive integer concurrency (default 5 when env unset)', () => {
    expect(activitiesMetadata.queue).toBe('workflow-activities')
    expect(invokeAgentMetadata.queue).toBe('workflow-invoke-agent')
    expect(Number.isInteger(activitiesMetadata.concurrency)).toBe(true)
    expect(activitiesMetadata.concurrency).toBeGreaterThanOrEqual(1)
    expect(activitiesMetadata.concurrency).toBeLessThanOrEqual(20)
    expect(Number.isInteger(invokeAgentMetadata.concurrency)).toBe(true)
    expect(invokeAgentMetadata.concurrency).toBeGreaterThanOrEqual(1)
    expect(invokeAgentMetadata.concurrency).toBeLessThanOrEqual(20)
    if (!process.env.WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY && !process.env.WORKFLOW_WORKER_CONCURRENCY) {
      expect(activitiesMetadata.concurrency).toBe(5)
    }
    if (!process.env.WORKERS_WORKFLOW_INVOKE_AGENT_CONCURRENCY) {
      expect(invokeAgentMetadata.concurrency).toBe(5)
    }
  })
})
