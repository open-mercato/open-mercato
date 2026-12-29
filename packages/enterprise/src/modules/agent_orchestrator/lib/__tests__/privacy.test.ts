import type { EntityManager } from '@mikro-orm/postgresql'
import {
  validatePrivacyDeclaration,
  type PrivacyEraseOptions,
  type PrivacyEraseReceiptTransaction,
  type PrivacyEraseResult,
  type PrivacyRequest,
} from '@open-mercato/shared/modules/privacy'
import {
  AgentContextBundle,
  AgentEvalCase,
  AgentEvalSetSnapshot,
  AgentGuardrailCheck,
  AgentRun,
  AgentRunArtifact,
  AgentSpan,
  AgentToolCall,
  ProcessInstance,
} from '../../data/entities'
import agentOrchestratorPrivacy from '../../privacy'
import {
  createAgentDelegationsPrivacyHandler,
  createAgentOrchestratorPrivacyHandler,
} from '../privacy'
import {
  classifyAgentStorageKey,
  MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE,
} from '../privacyStorage'
import { AGENT_ARTIFACT_FILE_NAMESPACE } from '../runtime/artifactFileStore'
import {
  AGENT_TRACE_ARTIFACT_NAMESPACE,
  AGENT_TRACE_CONTENT_NAMESPACE,
} from '../trace/artifactStore'
import { OM_LLM_ATTRIBUTES } from '../trace/genAiAttributes'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('../eval/evalReplayService', () => ({
  evictEvalSetManifests: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { evictEvalSetManifests } from '../eval/evalReplayService'

const mockedFind = findWithDecryption as jest.Mock

const TENANT_1 = 't1'
const ORG_1 = 'org-1'
const OTHER_ORG = 'org-other'

function scopedKey(namespace: string, fileName: string, orgId = ORG_1, tenantId = TENANT_1, prefix = ''): string {
  return `${prefix}${namespace}/org_${orgId}/tenant_${tenantId}/1700000000000_deadbeef_${fileName}`
}

function createMockEm() {
  const nativeDelete = jest.fn(async () => 1)
  const nativeUpdate = jest.fn(async () => 1)
  const tx = { nativeDelete, nativeUpdate } as unknown as EntityManager
  const em = {
    nativeDelete,
    fork: jest.fn(() => ({
      transactional: jest.fn(async (fn: (txEm: EntityManager) => Promise<unknown>) => fn(tx)),
    })),
  } as unknown as EntityManager
  return { em, tx, nativeDelete, nativeUpdate }
}

describe('agent_orchestrator privacy declaration & key scope classification', () => {
  it('declares all three owned S3 namespaces under agent_orchestrator.runs derivedStores', () => {
    const validated = validatePrivacyDeclaration('agent_orchestrator', agentOrchestratorPrivacy)
    const runsClass = validated.dataClasses.find((entry) => entry.id === 'agent_orchestrator.runs')
    expect(runsClass?.derivedStores).toEqual([
      AGENT_ARTIFACT_FILE_NAMESPACE,
      AGENT_TRACE_ARTIFACT_NAMESPACE,
      AGENT_TRACE_CONTENT_NAMESPACE,
    ])
  })

  it('classifies owned, shared, cross-scope, foreign-namespace, and unsafe keys accurately', () => {
    expect(
      classifyAgentStorageKey(
        scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'run-output.json'),
        AGENT_TRACE_ARTIFACT_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('owned')

    expect(
      classifyAgentStorageKey(
        scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'llm.json', ORG_1, TENANT_1, 'env/prod/'),
        AGENT_TRACE_CONTENT_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('owned')

    expect(
      classifyAgentStorageKey(
        `${AGENT_TRACE_CONTENT_NAMESPACE}/org_shared/tenant_shared/1700000000000_shared.json`,
        AGENT_TRACE_CONTENT_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('shared_key')

    expect(
      classifyAgentStorageKey(
        scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'other-org.json', OTHER_ORG, TENANT_1),
        AGENT_TRACE_ARTIFACT_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('out_of_scope')

    expect(
      classifyAgentStorageKey(
        scopedKey('attachments', 'invoice.pdf'),
        AGENT_TRACE_ARTIFACT_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('out_of_scope')

    expect(
      classifyAgentStorageKey(
        `data_exit/org_${ORG_1}/tenant_${TENANT_1}/archive.zip`,
        AGENT_ARTIFACT_FILE_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('out_of_scope')

    expect(
      classifyAgentStorageKey(
        `${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_1}/tenant_${TENANT_1}/../escape.json`,
        AGENT_TRACE_ARTIFACT_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('out_of_scope')

    expect(
      classifyAgentStorageKey(
        `s3://bucket/${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_1}/tenant_${TENANT_1}/x.json`,
        AGENT_TRACE_ARTIFACT_NAMESPACE,
        TENANT_1,
        ORG_1,
      ),
    ).toBe('out_of_scope')

    expect(
      classifyAgentStorageKey('bare-key-without-scope', AGENT_TRACE_ARTIFACT_NAMESPACE, TENANT_1, ORG_1),
    ).toBe('out_of_scope')
  })
})

describe('agent_orchestrator privacy handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedFind.mockReset()
  })

  it('blocks running processes with open_case and erases all owned trace/content and artifact S3 objects on terminal trees', async () => {
    const { em, nativeDelete } = createMockEm()
    const workflowRef = { entityType: 'workflows:workflow_instance', recordId: 'wf-1', organizationId: ORG_1 }
    const workflowPrivacyService = { deleteTerminalInstance: jest.fn(async () => ({ touched: [workflowRef] })) }
    const artifactRemove = jest.fn(async () => undefined)
    const traceRemove = jest.fn(async () => 'deleted' as const)
    const handler = createAgentOrchestratorPrivacyHandler(em, {
      workflowPrivacyService,
      artifactStorage: { remove: artifactRemove },
      traceArtifactStorage: { remove: traceRemove },
    })

    // Running process -> open_case blocker (no storage calls)
    mockedFind.mockResolvedValueOnce([
      { id: 'proc-active', status: 'running', organizationId: ORG_1, tenantId: TENANT_1 },
    ])
    const blocked = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_1 }, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(blocked.blockers).toEqual([
      expect.objectContaining({ table: 'process_instances', reason: 'open_case', canFallbackAnonymize: false }),
    ])
    expect(artifactRemove).not.toHaveBeenCalled()
    expect(traceRemove).not.toHaveBeenCalled()

    const runArtifactKey = scopedKey(AGENT_ARTIFACT_FILE_NAMESPACE, 'report.pdf.enc')
    const runOutputKey = scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'run-output.json')
    const toolReqKey = scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'tool-req.json')
    const toolResKey = scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'tool-res.json')
    const rawOutputKey = scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'raw-output.json')
    const llmReqKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'llm-req.json')
    const llmResKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'llm-res.json')
    const contextKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'context.json')

    // Terminal process with child run + every offloaded S3 object kind
    mockedFind.mockImplementation(async (_manager, entity, where) => {
      if (entity === ProcessInstance) {
        return [{ id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1', organizationId: ORG_1, tenantId: TENANT_1 }]
      }
      if (entity === AgentRun && where.workflowInstanceId) {
        return [{ id: 'run-1', tenantId: TENANT_1, organizationId: ORG_1, outputArtifactKey: runOutputKey }]
      }
      if (entity === AgentRun && where.parentRunId) {
        const ids = where.parentRunId.$in as string[]
        return ids.includes('run-1') ? [{ id: 'run-child', parentRunId: 'run-1', tenantId: TENANT_1, organizationId: ORG_1 }] : []
      }
      if (entity === AgentSpan && where.agentRunId) {
        return [
          {
            id: 'span-manifest',
            tenantId: TENANT_1,
            organizationId: ORG_1,
            kind: 'run',
            attributes: { [MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE]: rawOutputKey },
          },
          {
            id: 'span-llm',
            tenantId: TENANT_1,
            organizationId: ORG_1,
            kind: 'llm',
            attributes: {
              [OM_LLM_ATTRIBUTES.contentRequestKey]: llmReqKey,
              [OM_LLM_ATTRIBUTES.contentResponseKey]: llmResKey,
            },
          },
        ]
      }
      if (entity === AgentToolCall && where.agentRunId) {
        return [{
          id: 'tc-1',
          tenantId: TENANT_1,
          organizationId: ORG_1,
          requestArtifactKey: toolReqKey,
          responseArtifactKey: toolResKey,
        }]
      }
      if (entity === AgentContextBundle && where.agentRunId) {
        return [{ id: 'ctx-1', tenantId: TENANT_1, organizationId: ORG_1, payloadRef: contextKey }]
      }
      if (entity === AgentGuardrailCheck && where.agentRunId) {
        return [{
          id: 'gc-1',
          tenantId: TENANT_1,
          organizationId: ORG_1,
          evidence: { rawOutput: { key: rawOutputKey, status: 'stored' } },
        }]
      }
      if (entity === AgentRunArtifact && where.runId) {
        return [{
          id: 'art-1',
          storageKey: runArtifactKey,
          promotedAttachmentId: 'att-1',
          tenantId: TENANT_1,
          organizationId: ORG_1,
        }]
      }
      // Surviving reference checks (id: { $nin: ... }) return empty
      return []
    })

    const result = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_1 }, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(result.deleted).toBe(10)
    expect(result.retained).toEqual([])
    expect(result.touched).toContainEqual(workflowRef)
    expect(result.deletedRefs).toContainEqual(workflowRef)
    expect(result.filesToDelete).toEqual(['att-1'])
    expect(result.tableBreakdown).toEqual(
      expect.arrayContaining([
        { table: AGENT_ARTIFACT_FILE_NAMESPACE, action: 'delete', count: 1 },
        { table: AGENT_TRACE_ARTIFACT_NAMESPACE, action: 'delete', count: 4 },
        { table: AGENT_TRACE_CONTENT_NAMESPACE, action: 'delete', count: 3 },
      ]),
    )
    expect(artifactRemove).toHaveBeenCalledTimes(1)
    expect(artifactRemove).toHaveBeenCalledWith({ tenantId: TENANT_1, organizationId: ORG_1 }, runArtifactKey)

    // rawOutputKey appears on both guardrail check + manifest span and is deduplicated to 1 delete
    expect(traceRemove).toHaveBeenCalledTimes(7)
    expect(traceRemove.mock.calls.map(([, key]) => key)).toEqual(
      [rawOutputKey, runOutputKey, toolReqKey, toolResKey, contextKey, llmReqKey, llmResKey].sort(),
    )
    expect(workflowPrivacyService.deleteTerminalInstance).toHaveBeenCalledWith(
      { tenantId: TENANT_1, organizationId: ORG_1 },
      'wf-1',
    )
    expect(nativeDelete).toHaveBeenCalled()
  })

  it('preserves shared, DB-referenced, cross-scope, and foreign-namespace keys with explicit retained outcomes', async () => {
    const { em, nativeDelete } = createMockEm()
    const artifactRemove = jest.fn(async () => undefined)
    const traceRemove = jest.fn(async () => 'deleted' as const)
    const handler = createAgentOrchestratorPrivacyHandler(em, {
      artifactStorage: { remove: artifactRemove },
      traceArtifactStorage: { remove: traceRemove },
    })

    const eligibleOutputKey = scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'owned-output.json')
    const sharedPathContentKey = `${AGENT_TRACE_CONTENT_NAMESPACE}/org_shared/tenant_shared/1700000000000_shared-prompt.json`
    const dbSharedContentKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'shared-context.json')
    const dbSharedArtifactKey = scopedKey(AGENT_ARTIFACT_FILE_NAMESPACE, 'shared-report.pdf.enc')
    const foreignOrgKey = scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'other-org-tool.json', OTHER_ORG, TENANT_1)
    const foreignNamespaceKey = scopedKey('attachments', 'foreign-attachment.pdf')

    // Return a terminal process linked to a run containing mixed eligible & preserved keys
    mockedFind.mockImplementation(async (_manager, entity, where) => {
      if (entity === ProcessInstance) {
        return [{ id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1', tenantId: TENANT_1, organizationId: ORG_1 }]
      }
      if (entity === AgentRun && where.workflowInstanceId) {
        return [{ id: 'run-1', tenantId: TENANT_1, organizationId: ORG_1, outputArtifactKey: eligibleOutputKey }]
      }
      if (entity === AgentRun && where.parentRunId) return []
      if (entity === AgentToolCall && where.agentRunId) {
        return [{
          id: 'tc-1',
          tenantId: TENANT_1,
          organizationId: ORG_1,
          requestArtifactKey: foreignOrgKey,
          responseArtifactKey: foreignNamespaceKey,
        }]
      }
      if (entity === AgentSpan && where.agentRunId) {
        return [{
          id: 'span-1',
          tenantId: TENANT_1,
          organizationId: ORG_1,
          kind: 'llm',
          attributes: { [OM_LLM_ATTRIBUTES.contentRequestKey]: sharedPathContentKey },
        }]
      }
      if (entity === AgentContextBundle && where.agentRunId) {
        return [{ id: 'ctx-1', tenantId: TENANT_1, organizationId: ORG_1, payloadRef: dbSharedContentKey }]
      }
      if (entity === AgentRunArtifact && where.runId) {
        return [{ id: 'art-1', tenantId: TENANT_1, organizationId: ORG_1, storageKey: dbSharedArtifactKey }]
      }
      // Surviving reference queries
      if (entity === AgentRunArtifact && where.storageKey) {
        return [{ id: 'art-surviving', storageKey: dbSharedArtifactKey }]
      }
      if (entity === AgentContextBundle && where.payloadRef) {
        return [{ id: 'ctx-surviving', payloadRef: dbSharedContentKey }]
      }
      return []
    })

    const request: PrivacyRequest = {
      scope: { tenantId: TENANT_1, organizationId: ORG_1 },
      subject: { kind: 'customers:person', id: 'p1' },
      lookup: {},
    }

    // Dry run reports exact eligible + retained storage outcomes without deleting anything
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(artifactRemove).not.toHaveBeenCalled()
    expect(traceRemove).not.toHaveBeenCalled()
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(preview.retained).toEqual([
      { table: AGENT_ARTIFACT_FILE_NAMESPACE, count: 1, reason: 'other_party', retainedUntil: null, subject: request.subject },
      { table: AGENT_TRACE_ARTIFACT_NAMESPACE, count: 2, reason: 'other_party', retainedUntil: null, subject: request.subject },
      { table: AGENT_TRACE_CONTENT_NAMESPACE, count: 2, reason: 'other_party', retainedUntil: null, subject: request.subject },
    ])
    expect(preview.tableBreakdown).toEqual(
      expect.arrayContaining([
        { table: AGENT_ARTIFACT_FILE_NAMESPACE, action: 'retain', count: 1, reason: 'other_party' },
        { table: AGENT_TRACE_ARTIFACT_NAMESPACE, action: 'delete', count: 1 },
        { table: AGENT_TRACE_ARTIFACT_NAMESPACE, action: 'retain', count: 2, reason: 'other_party' },
        { table: AGENT_TRACE_CONTENT_NAMESPACE, action: 'retain', count: 2, reason: 'other_party' },
      ]),
    )

    // Apply deletes ONLY the eligible owned key and preserves all 5 shared/out-of-scope keys
    const applied = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(artifactRemove).not.toHaveBeenCalled()
    expect(traceRemove).toHaveBeenCalledTimes(1)
    expect(traceRemove).toHaveBeenCalledWith({ tenantId: TENANT_1, organizationId: ORG_1 }, eligibleOutputKey)
    expect(applied.retained).toEqual(preview.retained)
    expect(nativeDelete).toHaveBeenCalled()
  })

  it('commits hidden artifact intents before storage I/O and retries across storage and receipt failures', async () => {
    const { em, tx, nativeDelete, nativeUpdate } = createMockEm()
    const scope = { tenantId: TENANT_1, organizationId: ORG_1 }
    const request: PrivacyRequest = { scope, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} }
    const artifactKey = scopedKey(AGENT_ARTIFACT_FILE_NAMESPACE, 'key-1.pdf.enc')
    const artifact = { ...scope, id: 'art-1', storageKey: artifactKey }
    const steps: string[] = []
    let rowsExist = true
    let committedIntent = false
    let storageAvailable = false
    let receiptFailure = true
    let receipt: PrivacyEraseResult | undefined

    mockedFind.mockImplementation(async (_manager, entity, where) => {
      if (!rowsExist) return []
      if (entity === ProcessInstance) {
        return [{ ...scope, id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1' }]
      }
      if (entity === AgentRun && where.workflowInstanceId) return [{ ...scope, id: 'run-1' }]
      if (entity === AgentRunArtifact && where.runId) return [artifact]
      return []
    })
    const remove = jest.fn(async () => {
      expect(committedIntent).toBe(true)
      expect(rowsExist).toBe(true)
      steps.push('storage')
      if (!storageAvailable) throw new Error('storage outage')
    })
    const withReceipt: PrivacyEraseReceiptTransaction = async (kind, mutate) => {
      if (kind === 'erase' && receipt) return receipt as Awaited<ReturnType<typeof mutate>>
      const result = await mutate(tx)
      if ('pending' in result && result.pending) {
        committedIntent = true
        steps.push('intent committed')
      } else if ('deleted' in result) {
        if (receiptFailure) {
          steps.push('receipt rolled back')
          throw new Error('SQL rollback')
        }
        rowsExist = false
        receipt = result
        steps.push('receipt committed')
      }
      return result
    }
    const handler = createAgentOrchestratorPrivacyHandler(em, { artifactStorage: { remove } })
    const options: PrivacyEraseOptions = {
      dryRun: false,
      execution: { runId: 'erase-1', receiptId: 'receipt-1', leaseToken: 'lease-1', withReceipt },
    }

    await expect(handler.eraseSubject!(request, { dryRun: true })).resolves.toMatchObject({ deleted: 3 })
    expect(nativeUpdate).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    await expect(handler.eraseSubject!(request, options)).rejects.toThrow('storage outage')
    expect(nativeDelete).not.toHaveBeenCalled()

    storageAvailable = true
    await expect(handler.eraseSubject!(request, options)).rejects.toThrow('SQL rollback')
    expect(rowsExist).toBe(true)

    receiptFailure = false
    await expect(handler.eraseSubject!(request, options)).resolves.toMatchObject({ deleted: 3, filesToDelete: [] })
    await expect(handler.eraseSubject!(request, options)).resolves.toMatchObject({ deleted: 3, filesToDelete: [] })
    expect(nativeUpdate).toHaveBeenCalledWith(
      AgentRunArtifact,
      { ...scope, id: { $in: ['art-1'] }, deletedAt: null },
      { deletedAt: expect.any(Date) },
    )
    expect(remove).toHaveBeenCalledWith(scope, artifactKey)
    expect(steps).toEqual([
      'intent committed', 'storage',
      'intent committed', 'storage', 'receipt rolled back',
      'intent committed', 'storage', 'receipt committed',
    ])
  })

  it('fails closed on unavailable or partially failing trace storage and reconciles idempotently on retry', async () => {
    const { em, tx, nativeDelete } = createMockEm()
    const scope = { tenantId: TENANT_1, organizationId: ORG_1 }
    const request: PrivacyRequest = { scope, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} }
    const outputKey = scopedKey(AGENT_TRACE_ARTIFACT_NAMESPACE, 'a-output.json')
    const reqKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'b-req.json')
    const resKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'c-res.json')

    let rowsExist = true
    let mode: 'unavailable' | 'partial_503' | 'healthy' = 'unavailable'
    const deletedKeys = new Set<string>()
    let receipt: PrivacyEraseResult | undefined

    mockedFind.mockImplementation(async (_manager, entity, where) => {
      if (!rowsExist) return []
      if (entity === ProcessInstance) {
        return [{ ...scope, id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1' }]
      }
      if (entity === AgentRun && where.workflowInstanceId) {
        return [{ ...scope, id: 'run-1', outputArtifactKey: outputKey }]
      }
      if (entity === AgentSpan && where.agentRunId) {
        return [{
          ...scope,
          id: 'span-1',
          kind: 'llm',
          attributes: {
            [OM_LLM_ATTRIBUTES.contentRequestKey]: reqKey,
            [OM_LLM_ATTRIBUTES.contentResponseKey]: resKey,
          },
        }]
      }
      return []
    })

    const traceRemove = jest.fn(async (_scope, key: string) => {
      if (mode === 'unavailable') return 'unavailable' as const
      if (mode === 'partial_503' && key === reqKey) {
        throw new Error('S3 503 ServiceUnavailable')
      }
      deletedKeys.add(key)
      return 'deleted' as const
    })

    const withReceipt: PrivacyEraseReceiptTransaction = async (kind, mutate) => {
      if (kind === 'erase' && receipt) return receipt as Awaited<ReturnType<typeof mutate>>
      const result = await mutate(tx)
      if (!('pending' in result && result.pending) && 'deleted' in result) {
        rowsExist = false
        receipt = result
      }
      return result
    }

    const handler = createAgentOrchestratorPrivacyHandler(em, {
      traceArtifactStorage: { remove: traceRemove },
    })
    const options: PrivacyEraseOptions = {
      dryRun: false,
      execution: { runId: 'erase-trace-1', receiptId: 'receipt-trace-1', leaseToken: 'lease-1', withReceipt },
    }

    // Attempt 1: storage unavailable -> fails closed, zero DB deletes
    await expect(handler.eraseSubject!(request, options)).rejects.toThrow('[internal] agent_trace_artifact_storage_unavailable')
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(rowsExist).toBe(true)

    // Attempt 2: partial 503 on reqKey -> deletes outputKey & resKey, throws, zero DB deletes
    mode = 'partial_503'
    await expect(handler.eraseSubject!(request, options)).rejects.toThrow('S3 503 ServiceUnavailable')
    expect(deletedKeys.has(outputKey)).toBe(true)
    expect(deletedKeys.has(resKey)).toBe(true)
    expect(deletedKeys.has(reqKey)).toBe(false)
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(rowsExist).toBe(true)

    // Attempt 3: healthy -> idempotently acknowledges all 3 keys, deletes DB rows, commits receipt
    mode = 'healthy'
    const finalResult = await handler.eraseSubject!(request, options)
    expect(finalResult.deleted).toBe(3)
    expect(deletedKeys).toEqual(new Set([outputKey, reqKey, resKey]))
    expect(rowsExist).toBe(false)
    expect(nativeDelete).toHaveBeenCalled()

    // Attempt 4: post-commit replay returns cached receipt without touching storage again
    const callsBeforeReplay = traceRemove.mock.calls.length
    await expect(handler.eraseSubject!(request, options)).resolves.toEqual(finalResult)
    expect(traceRemove.mock.calls.length).toBe(callsBeforeReplay)
  })

  it('prunes expired process trees with trace/content S3 cleanup while preserving DB-shared keys', async () => {
    const { em, nativeDelete } = createMockEm()
    const scope = { tenantId: TENANT_1, organizationId: ORG_1 }
    const eligibleKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'expired-llm.json')
    const sharedKey = scopedKey(AGENT_TRACE_CONTENT_NAMESPACE, 'shared-bundle.json')
    const traceRemove = jest.fn(async () => 'deleted' as const)
    const handler = createAgentOrchestratorPrivacyHandler(em, {
      traceArtifactStorage: { remove: traceRemove },
    })

    mockedFind.mockImplementation(async (_manager, entity, where) => {
      if (entity === ProcessInstance) {
        return [{ ...scope, id: 'proc-old', status: 'completed', workflowInstanceId: 'wf-old' }]
      }
      if (entity === AgentRun && where.workflowInstanceId) {
        return [{ ...scope, id: 'run-old' }]
      }
      if (entity === AgentSpan && where.agentRunId) {
        return [{ ...scope, id: 'span-old', kind: 'llm', attributes: { [OM_LLM_ATTRIBUTES.contentRequestKey]: eligibleKey } }]
      }
      if (entity === AgentContextBundle && where.agentRunId) {
        return [{ ...scope, id: 'ctx-old', payloadRef: sharedKey }]
      }
      if (entity === AgentContextBundle && where.payloadRef) {
        return [{ id: 'ctx-fresh', payloadRef: sharedKey }]
      }
      return []
    })

    const pruned = await handler.pruneExpired!(scope, new Date('2025-01-01T00:00:00Z'), { dryRun: false, limit: 10 })
    expect(pruned).toEqual({ deleted: 4, anonymized: 0, done: true })
    expect(traceRemove).toHaveBeenCalledTimes(1)
    expect(traceRemove).toHaveBeenCalledWith(scope, eligibleKey)
    expect(nativeDelete).toHaveBeenCalled()
  })

  it('erases every frozen eval-set snapshot that copied an erased eval case, found by plain case ids', async () => {
    const { em, nativeDelete } = createMockEm()
    const scope = { tenantId: 't1', organizationId: 'org-1' }
    const snapshotQueries: Array<{ where: unknown; options: unknown }> = []
    mockedFind.mockImplementation(async (_manager, entity, where, options) => {
      if (entity === ProcessInstance) return [{ ...scope, id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1' }]
      if (entity === AgentRun && where.workflowInstanceId) return [{ ...scope, id: 'run-1' }]
      if (entity === AgentEvalCase) return [{ ...scope, id: 'case-erased', agentDefinitionId: 'agent-a', sourceId: 'run-1' }]
      if (entity === AgentEvalSetSnapshot) {
        snapshotQueries.push({ where, options })
        return [{ ...scope, id: 'snap-with-case' }]
      }
      return []
    })
    const handler = createAgentOrchestratorPrivacyHandler(em)
    const request: PrivacyRequest = { scope, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} }

    await handler.countSubject!(request)
    await handler.exportSubject!(request)
    expect(snapshotQueries).toEqual([])

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })

    expect(snapshotQueries).toEqual([
      {
        where: { ...scope, caseIds: { $overlap: ['case-erased'] } },
        options: { fields: ['id', 'tenantId', 'organizationId'] },
      },
    ])
    expect(result.deletedRefs).toContainEqual({
      entityType: 'agent_orchestrator:agent_eval_set_snapshot',
      recordId: 'snap-with-case',
      organizationId: 'org-1',
    })
    expect(nativeDelete).toHaveBeenCalledWith(AgentEvalSetSnapshot, { ...scope, id: { $in: ['snap-with-case'] } })
    expect(evictEvalSetManifests).toHaveBeenCalledWith([{ ...scope, id: 'snap-with-case' }])
  })

  it('erases snapshots of pruned eval cases during retention', async () => {
    const { em, nativeDelete } = createMockEm()
    const scope = { tenantId: 't1', organizationId: 'org-1' }
    mockedFind.mockImplementation(async (_manager, entity, where) => {
      if (entity === ProcessInstance) return [{ ...scope, id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1' }]
      if (entity === AgentRun && where.workflowInstanceId) return [{ ...scope, id: 'run-1' }]
      if (entity === AgentEvalCase) return [{ ...scope, id: 'case-old', agentDefinitionId: 'agent-a', sourceId: 'run-1' }]
      if (entity === AgentEvalSetSnapshot) return [{ ...scope, id: 'snap-old' }]
      return []
    })
    const handler = createAgentOrchestratorPrivacyHandler(em)

    const pruned = await handler.pruneExpired!(scope, new Date('2026-01-01T00:00:00.000Z'), { limit: 10, dryRun: false })

    expect(pruned.deleted).toBe(4)
    expect(nativeDelete).toHaveBeenCalledWith(AgentEvalSetSnapshot, { ...scope, id: { $in: ['snap-old'] } })
  })

  it('refuses erasing an agent principal account and deletes human delegator grants', async () => {
    const { em, nativeDelete } = createMockEm()
    const handler = createAgentDelegationsPrivacyHandler(em)

    // Protected agent principal
    mockedFind
      .mockResolvedValueOnce([{ id: 'ap-1', userId: 'agent-u1' }])
      .mockResolvedValueOnce([])
    const blocked = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_1 }, subject: { kind: 'auth:user', id: 'agent-u1' }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(blocked.blockers).toEqual([
      expect.objectContaining({ table: 'agent_principals', reason: 'protected_principal', canFallbackAnonymize: false }),
    ])
    expect(nativeDelete).not.toHaveBeenCalled()

    // Human delegator
    mockedFind
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'grant-1', organizationId: ORG_1, agentPrincipalId: 'ap-1', scopes: ['sales:read'] }])
    const erased = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_1 }, subject: { kind: 'auth:user', id: 'human-u1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(erased.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledTimes(1)
  })

  it('projects decrypted AgentRun.inputAttachments in exportSubject', async () => {
    const { em } = createMockEm()
    const scope = { tenantId: TENANT_1, organizationId: ORG_1 }
    const sampleAttachment = {
      attachmentId: '66666666-6666-4666-8666-666666666661',
      as: 'invoice.pdf',
      fileName: 'invoice.pdf',
      mimeType: 'application/pdf',
      fileSize: 512,
      sha256: 'a'.repeat(64),
      delivery: 'bytes' as const,
    }
    mockedFind.mockImplementation(async (_manager, entity, where) => {
      if (entity === ProcessInstance) {
        return [{ ...scope, id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1', openedAt: new Date('2026-01-01T00:00:00Z') }]
      }
      if (entity === AgentRun && where.workflowInstanceId) {
        return [
          {
            ...scope,
            id: 'run-1',
            agentId: 'support.doc_reader',
            status: 'ok',
            input: { question: 'summarize' },
            inputAttachments: [sampleAttachment],
            output: { summary: 'done' },
            createdAt: new Date('2026-01-01T00:00:01Z'),
            completedAt: new Date('2026-01-01T00:00:02Z'),
          },
        ]
      }
      return []
    })

    const handler = createAgentOrchestratorPrivacyHandler(em)
    const exported = await handler.exportSubject!({
      scope,
      subject: { kind: 'customers:person', id: 'p1' },
      lookup: {},
    })

    const runsSection = exported.sections.find((section) => section.key === 'agent_runs')
    expect(runsSection?.records).toEqual([
      expect.objectContaining({
        id: 'run-1',
        inputAttachments: [sampleAttachment],
      }),
    ])
  })
})
