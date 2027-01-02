/**
 * Phase 3 Step 15 verification (updated from Step 12 characterization):
 * Confirms rerun, evalCases.createFromRun, and corrections.create now
 * reconstruct `__files` from `inputAttachments` (storing only `{ attachmentId, as? }`
 * and omitting `fileName`/`mimeType`/`sha256`/bytes).
 */

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockDraftEvalCase = jest.fn()
const mockRecordCorrection = jest.fn()
const mockEmitAgentOrchestratorEvent = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('../lib/trace/correctionService', () => ({
  draftEvalCase: (...args: unknown[]) => mockDraftEvalCase(...args),
  recordCorrection: (...args: unknown[]) => mockRecordCorrection(...args),
}))

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => mockEmitAgentOrchestratorEvent(...args),
}))

import { POST as rerunPost } from '../api/runs/[id]/rerun/route'
import { createCorrectionCommand, createEvalCaseFromRunCommand } from '../commands/corrections'
import { AgentAttachmentError } from '../lib/runtime/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const NEW_RUN_ID = '77777777-7777-4777-8777-777777777777'
const PROPOSAL_ID = '55555555-5555-4555-8555-555555555555'
const ATTACHMENT_ID = '66666666-6666-4666-8666-666666666666'

describe('Native attachment rerun / eval / correction wiring (Step 15)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitAgentOrchestratorEvent.mockResolvedValue(undefined)
  })

  it('POST /runs/[id]/rerun reconstructs __files before runRouteMutationGuards and forwards to agentRuntime.run', async () => {
    const runSpy = jest.fn().mockResolvedValue({ proposalId: null })
    const emFork = { fork: jest.fn() }
    emFork.fork.mockReturnValue(emFork)

    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      roles: ['admin'],
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return emFork
        if (token === 'agentRuntime') return { run: runSpy }
        throw new Error(`Unexpected token ${token}`)
      },
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: ORG_ID })
    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: RUN_ID,
        agentId: 'support.doc_reader',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        invokerKind: 'user',
        invokerUserId: USER_ID,
        input: { question: 'summarize' },
        inputAttachments: [
          {
            attachmentId: ATTACHMENT_ID,
            as: 'invoice.pdf',
            fileName: 'secret-invoice.pdf',
            mimeType: 'application/pdf',
            fileSize: 128,
            sha256: 'a'.repeat(64),
            delivery: 'bytes',
          },
        ],
      })
      .mockResolvedValueOnce({
        id: NEW_RUN_ID,
        inputAttachments: [
          {
            attachmentId: ATTACHMENT_ID,
            as: 'invoice.pdf',
            fileName: 'secret-invoice.pdf',
            mimeType: 'application/pdf',
            fileSize: 128,
            sha256: 'b'.repeat(64),
            delivery: 'bytes',
          },
        ],
      })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      modifiedPayload: undefined,
      runAfterSuccess: jest.fn().mockResolvedValue(undefined),
    })

    const req = new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}/rerun`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const res = await rerunPost(req, {
      params: Promise.resolve({ id: RUN_ID }),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['admin'] },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ runId: NEW_RUN_ID })

    // Reconstructed BEFORE runRouteMutationGuards
    const guardArg = mockRunRouteMutationGuards.mock.calls[0][0]
    expect(guardArg.input.mutationPayload.input).toEqual({
      question: 'summarize',
      __files: { attachments: [{ attachmentId: ATTACHMENT_ID, as: 'invoice.pdf' }] },
    })

    expect(runSpy).toHaveBeenCalledTimes(1)
    expect(runSpy.mock.calls[0][1]).toEqual({
      question: 'summarize',
      __files: { attachments: [{ attachmentId: ATTACHMENT_ID, as: 'invoice.pdf' }] },
    })
  })

  it('POST /runs/[id]/rerun maps AgentAttachmentError via agentAttachmentErrorResponse (404 on deleted attachment)', async () => {
    const runSpy = jest.fn().mockRejectedValue(
      new AgentAttachmentError('agent_attachment_not_found', 'Attachment deleted'),
    )
    const emFork = { fork: jest.fn() }
    emFork.fork.mockReturnValue(emFork)

    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      roles: ['admin'],
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return emFork
        if (token === 'agentRuntime') return { run: runSpy }
        throw new Error(`Unexpected token ${token}`)
      },
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: ORG_ID })
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: RUN_ID,
      agentId: 'support.doc_reader',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      invokerKind: 'user',
      invokerUserId: USER_ID,
      input: { question: 'summarize' },
      inputAttachments: [
        {
          attachmentId: ATTACHMENT_ID,
          as: 'invoice.pdf',
          fileName: 'secret-invoice.pdf',
          mimeType: 'application/pdf',
          fileSize: 128,
          sha256: 'a'.repeat(64),
          delivery: 'bytes',
        },
      ],
    })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      modifiedPayload: undefined,
      runAfterSuccess: jest.fn().mockResolvedValue(undefined),
    })

    const req = new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}/rerun`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const res = await rerunPost(req, {
      params: Promise.resolve({ id: RUN_ID }),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['admin'] },
    })
    expect(res.status).toBe(404)
    const json = await res.json()
    expect(json.code).toBe('agent_attachment_not_found')
    expect(json.attachmentId).toBeUndefined()
  })

  it('evalCases.createFromRun stores only { attachmentId, as? } in __files (no fileName/mimeType/sha256)', async () => {
    const emFork = {
      fork: jest.fn(),
      findOne: jest.fn().mockResolvedValue(null),
    }
    emFork.fork.mockReturnValue(emFork)

    mockFindOneWithDecryption.mockResolvedValue({
      id: RUN_ID,
      agentId: 'support.doc_reader',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      input: { question: 'summarize' },
      output: { summary: 'ok' },
      inputAttachments: [
        {
          attachmentId: ATTACHMENT_ID,
          as: 'invoice.pdf',
          fileName: 'secret-customer-file.pdf',
          mimeType: 'application/pdf',
          fileSize: 128,
          sha256: 'a'.repeat(64),
          delivery: 'bytes',
        },
      ],
    })
    mockDraftEvalCase.mockResolvedValue({
      id: '88888888-8888-4888-8888-888888888888',
      status: 'draft',
    })

    await createEvalCaseFromRunCommand.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, agentRunId: RUN_ID },
      { container: { resolve: () => emFork } } as never,
    )

    const evalInput = mockDraftEvalCase.mock.calls[0][1].input
    expect(evalInput).toEqual({
      question: 'summarize',
      __files: { attachments: [{ attachmentId: ATTACHMENT_ID, as: 'invoice.pdf' }] },
    })
    expect(JSON.stringify(evalInput)).not.toContain('secret-customer-file.pdf')
    expect(JSON.stringify(evalInput)).not.toContain('application/pdf')
    expect(JSON.stringify(evalInput)).not.toContain('a'.repeat(64))
  })

  it('corrections.create stores only { attachmentId, as? } in evalInput.__files', async () => {
    const emFork = {
      fork: jest.fn(),
    }
    emFork.fork.mockReturnValue(emFork)

    mockFindOneWithDecryption.mockResolvedValue({
      id: RUN_ID,
      agentId: 'support.doc_reader',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      input: { question: 'summarize' },
      inputAttachments: [
        {
          attachmentId: ATTACHMENT_ID,
          as: null,
          fileName: 'secret-customer-file.pdf',
          mimeType: 'application/pdf',
          fileSize: 128,
          sha256: 'a'.repeat(64),
          delivery: 'bytes',
        },
      ],
    })
    mockRecordCorrection.mockResolvedValue({
      correctionId: '99999999-9999-4999-8999-999999999999',
      evalCaseId: '88888888-8888-4888-8888-888888888888',
    })

    await createCorrectionCommand.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        proposalId: PROPOSAL_ID,
        agentRunId: RUN_ID,
        agentDefinitionId: 'support.doc_reader',
        correctedByUserId: USER_ID,
        action: 'edit',
        proposedValue: { summary: 'bad' },
        correctedValue: { summary: 'good' },
        reason: 'fix summary',
      },
      { container: { resolve: () => emFork } } as never,
    )

    const evalInput = mockRecordCorrection.mock.calls[0][1].evalInput
    expect(evalInput).toEqual({
      question: 'summarize',
      __files: { attachments: [{ attachmentId: ATTACHMENT_ID }] },
    })
    expect(JSON.stringify(evalInput)).not.toContain('secret-customer-file.pdf')
  })
})
