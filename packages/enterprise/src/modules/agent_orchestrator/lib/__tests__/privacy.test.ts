import type { EntityManager } from '@mikro-orm/postgresql'
import type { PrivacyEraseOptions, PrivacyEraseReceiptTransaction, PrivacyEraseResult, PrivacyRequest } from '@open-mercato/shared/modules/privacy'
import { AgentEvalCase, AgentEvalSetSnapshot, AgentRun, AgentRunArtifact, ProcessInstance } from '../../data/entities'
import {
  createAgentDelegationsPrivacyHandler,
  createAgentOrchestratorPrivacyHandler,
} from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('../eval/evalReplayService', () => ({
  evictEvalSetManifests: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { evictEvalSetManifests } from '../eval/evalReplayService'

const mockedFind = findWithDecryption as jest.Mock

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

describe('agent_orchestrator privacy handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedFind.mockReset()
  })

  it('blocks running processes with open_case and deletes terminal process trees with delegated child runs', async () => {
    const { em, nativeDelete } = createMockEm()
    const workflowRef = { entityType: 'workflows:workflow_instance', recordId: 'wf-1', organizationId: 'org-1' }
    const workflowPrivacyService = { deleteTerminalInstance: jest.fn(async () => ({ touched: [workflowRef] })) }
    const handler = createAgentOrchestratorPrivacyHandler(em, {
      workflowPrivacyService,
      artifactStorage: { remove: jest.fn(async () => undefined) },
    })

    // Running process -> open_case blocker
    mockedFind.mockResolvedValueOnce([
      { id: 'proc-active', status: 'running', organizationId: 'org-1', tenantId: 't1' },
    ])
    const blocked = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(blocked.blockers).toEqual([
      expect.objectContaining({ table: 'process_instances', reason: 'open_case', canFallbackAnonymize: false }),
    ])

    // Terminal process with child + grandchild run
    mockedFind
      .mockResolvedValueOnce([{ id: 'proc-1', status: 'completed', workflowInstanceId: 'wf-1', organizationId: 'org-1', tenantId: 't1' }])
      .mockResolvedValueOnce([{ id: 'run-1', organizationId: 'org-1' }]) // initial runs
      .mockResolvedValueOnce([{ id: 'run-child', parentRunId: 'run-1', organizationId: 'org-1' }]) // child runs
      .mockResolvedValueOnce([]) // no further children
      .mockResolvedValueOnce([{ id: 'span-1', organizationId: 'org-1' }]) // spans
      .mockResolvedValueOnce([]) // toolCalls
      .mockResolvedValueOnce([]) // contextBundles
      .mockResolvedValueOnce([]) // guardrailChecks
      .mockResolvedValueOnce([{ id: 'prop-1', organizationId: 'org-1' }]) // proposals
      .mockResolvedValueOnce([]) // corrections
      .mockResolvedValueOnce([{ id: 'rev-1', agentRunId: 'run-1', organizationId: 'org-1' }]) // reviews
      .mockResolvedValueOnce([]) // sessions
      .mockResolvedValueOnce([{ id: 'art-1', storageKey: 'k1', promotedAttachmentId: 'att-1', tenantId: 't1', organizationId: 'org-1' }]) // artifacts
      .mockResolvedValueOnce([]) // evalCaseRuns
      .mockResolvedValueOnce([]) // evalResults
      .mockResolvedValueOnce([]) // evalCases

    const result = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(result.deleted).toBe(8)
    expect(result.touched).toContainEqual(workflowRef)
    expect(result.deletedRefs).toContainEqual(workflowRef)
    expect(result.filesToDelete).toEqual(['att-1'])
    expect(workflowPrivacyService.deleteTerminalInstance).toHaveBeenCalledWith(
      { tenantId: 't1', organizationId: 'org-1' },
      'wf-1',
    )
    expect(nativeDelete).toHaveBeenCalled()
  })

  it('commits hidden artifact intents before storage I/O and retries across storage and receipt failures', async () => {
    const { em, tx, nativeDelete, nativeUpdate } = createMockEm()
    const scope = { tenantId: 't1', organizationId: 'org-1' }
    const request: PrivacyRequest = { scope, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} }
    const artifact = { ...scope, id: 'art-1', storageKey: 'key-1' }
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
      return entity === AgentRunArtifact ? [artifact] : []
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
    expect(remove).toHaveBeenCalledWith(scope, 'key-1')
    expect(steps).toEqual([
      'intent committed', 'storage',
      'intent committed', 'storage', 'receipt rolled back',
      'intent committed', 'storage', 'receipt committed',
    ])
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
      { scope: { tenantId: 't1' }, subject: { kind: 'auth:user', id: 'agent-u1' }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(blocked.blockers).toEqual([
      expect.objectContaining({ table: 'agent_principals', reason: 'protected_principal', canFallbackAnonymize: false }),
    ])
    expect(nativeDelete).not.toHaveBeenCalled()

    // Human delegator
    mockedFind
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'grant-1', organizationId: 'org-1', agentPrincipalId: 'ap-1', scopes: ['sales:read'] }])
    const erased = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'auth:user', id: 'human-u1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(erased.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledTimes(1)
  })
})
