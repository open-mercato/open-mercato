import type { EntityManager } from '@mikro-orm/postgresql'
import {
  createAgentDelegationsPrivacyHandler,
  createAgentOrchestratorPrivacyHandler,
} from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const mockedFind = findWithDecryption as jest.Mock

function createMockEm() {
  const nativeDelete = jest.fn(async () => 1)
  const tx = { nativeDelete } as unknown as EntityManager
  const em = {
    nativeDelete,
    fork: jest.fn(() => ({
      transactional: jest.fn(async (fn: (txEm: EntityManager) => Promise<unknown>) => fn(tx)),
    })),
  } as unknown as EntityManager
  return { em, nativeDelete }
}

describe('agent_orchestrator privacy handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('blocks running processes with open_case and deletes terminal process trees with delegated child runs', async () => {
    const { em, nativeDelete } = createMockEm()
    const workflowPrivacyService = { deleteTerminalInstance: jest.fn(async () => true) }
    const handler = createAgentOrchestratorPrivacyHandler(em, { workflowPrivacyService })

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
      .mockResolvedValueOnce([]) // sessions
      .mockResolvedValueOnce([{ id: 'art-1', storageKey: 'k1', promotedAttachmentId: 'att-1', tenantId: 't1', organizationId: 'org-1' }]) // artifacts
      .mockResolvedValueOnce([]) // evalCaseRuns
      .mockResolvedValueOnce([]) // evalResults
      .mockResolvedValueOnce([]) // evalCases

    const result = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'customers:person', id: 'p1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(result.deleted).toBe(6)
    expect(result.filesToDelete).toEqual(['att-1'])
    expect(workflowPrivacyService.deleteTerminalInstance).toHaveBeenCalledWith(
      { tenantId: 't1', organizationId: 'org-1' },
      'wf-1',
    )
    expect(nativeDelete).toHaveBeenCalled()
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
