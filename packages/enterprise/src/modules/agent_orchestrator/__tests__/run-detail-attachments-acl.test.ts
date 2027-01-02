/**
 * Phase 3 Step 13 & Step 15 tests:
 * - Viewer-gated GET /api/agent_orchestrator/runs/[id] `inputAttachments` filtering
 * - evalRuntimeService golden-match lookup with `reconstructRunInputWithFiles`
 * - evalReplayService API-key trigger (`onBehalfOfUserId: null`) & unauthorized CLI 'ci' rejection
 */

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveRequestOrganizationId = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockLoadInvokerAcl = jest.fn()
const mockResolveVerifiedApiKeySessionUserId = jest.fn()
const mockResolveRunOtelLink = jest.fn()
const mockResolveUserDisplayNameAccess = jest.fn()
const mockLoadUserDisplayNames = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: (...args: unknown[]) => mockResolveRequestOrganizationId(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('../lib/access/agentInvokeAccess', () => ({
  loadInvokerAcl: (...args: unknown[]) => mockLoadInvokerAcl(...args),
  resolveInvoker: (ctx: { invoker?: unknown; userId?: string }) =>
    ctx.invoker ?? (ctx.userId ? { kind: 'user', userId: ctx.userId } : null),
}))

jest.mock('../lib/runtime/nativeAttachmentResolver', () => ({
  resolveVerifiedApiKeySessionUserId: (...args: unknown[]) => mockResolveVerifiedApiKeySessionUserId(...args),
}))

jest.mock('../lib/trace/otel/traceLink', () => ({
  resolveRunOtelLink: (...args: unknown[]) => mockResolveRunOtelLink(...args),
}))

jest.mock('../lib/identity/userDisplayNames', () => ({
  displayNameOf: () => null,
  loadUserDisplayNames: (...args: unknown[]) => mockLoadUserDisplayNames(...args),
  resolveUserDisplayNameAccess: (...args: unknown[]) => mockResolveUserDisplayNameAccess(...args),
}))

import { GET as getRunDetail } from '../api/runs/[id]/route'
import { evaluateRun } from '../lib/eval/evalRuntimeService'
import { canonicalInputKey } from '../lib/eval/canonicalInputKey'
import { executeCaseRun } from '../lib/eval/evalReplayService'
import { AgentAttachmentError } from '../lib/runtime/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const API_KEY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const ATT_ALLOWED = '66666666-6666-4666-8666-666666666661'
const ATT_REVOKED = '66666666-6666-4666-8666-666666666662'

const SAMPLE_ATTACHMENTS = [
  {
    attachmentId: ATT_ALLOWED,
    as: 'allowed.pdf',
    fileName: 'allowed.pdf',
    mimeType: 'application/pdf',
    fileSize: 100,
    sha256: 'a'.repeat(64),
    delivery: 'bytes' as const,
  },
  {
    attachmentId: ATT_REVOKED,
    as: 'revoked.pdf',
    fileName: 'revoked.pdf',
    mimeType: 'application/pdf',
    fileSize: 200,
    sha256: 'b'.repeat(64),
    delivery: 'bytes' as const,
  },
]

function setupRunDetailMocks(opts: {
  auth?: Record<string, unknown>
  runInputAttachments?: unknown
  spans?: unknown[]
  viewerAcl?: { features: string[]; isSuperAdmin: boolean }
  describeManyAuthorized?: jest.Mock | null
  attachmentServiceThrows?: boolean
}) {
  const emFork = {
    fork: jest.fn(),
    find: jest.fn().mockImplementation(async (entity) => {
      if (entity?.name === 'AgentSpan' && Array.isArray(opts.spans)) {
        return opts.spans
      }
      return []
    }),
  }
  emFork.fork.mockReturnValue(emFork)

  mockGetAuthFromRequest.mockResolvedValue(
    opts.auth ?? {
      sub: USER_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      roles: ['trace-viewer'],
    },
  )
  mockResolveRequestOrganizationId.mockResolvedValue(ORG_ID)
  mockResolveRunOtelLink.mockResolvedValue(null)
  mockResolveUserDisplayNameAccess.mockResolvedValue({ includeUsers: false, includeApiKeys: false })
  mockLoadUserDisplayNames.mockResolvedValue({})
  mockFindWithDecryption.mockResolvedValue([])
  mockFindOneWithDecryption.mockImplementation(async (_em, entity) => {
    if (entity?.name === 'AgentRun') {
      return {
        id: RUN_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        ...(opts.auth?.isApiKey === true
          ? { invokerKind: 'api_key', invokerApiKeyId: API_KEY_ID }
          : { invokerKind: 'user', invokerUserId: USER_ID }),
        agentId: 'support.doc_reader',
        input: { question: 'hi' },
        inputAttachments: opts.runInputAttachments === undefined ? SAMPLE_ATTACHMENTS : opts.runInputAttachments,
        rawOutputKey: null,
        goldenCaseId: null,
      }
    }
    return null
  })
  mockLoadInvokerAcl.mockResolvedValue(
    opts.viewerAcl ?? { features: ['agent_orchestrator.trace.view', 'attachments.view'], isSuperAdmin: false },
  )

  mockCreateRequestContainer.mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'em') return emFork
      if (token === 'attachmentService') {
        if (opts.attachmentServiceThrows) throw new Error('not registered')
        if (opts.describeManyAuthorized === null) return {}
        return { describeManyAuthorized: opts.describeManyAuthorized }
      }
      throw new Error(`Unexpected token ${token}`)
    },
  })
}

describe('GET /api/agent_orchestrator/runs/[id] viewer-gated inputAttachments', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveVerifiedApiKeySessionUserId.mockResolvedValue(null)
  })

  it('returns inputAttachments: [] when viewer lacks attachments.view', async () => {
    const describeSpy = jest.fn()
    setupRunDetailMocks({
      viewerAcl: { features: ['agent_orchestrator.trace.view'], isSuperAdmin: false },
      describeManyAuthorized: describeSpy,
    })

    const res = await getRunDetail(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.run.inputAttachments).toEqual([])
    expect(describeSpy).not.toHaveBeenCalled()
  })

  it('filters out denied, revoked, or deleted attachments via describeManyAuthorized(onDenied: omit)', async () => {
    const describeSpy = jest.fn().mockResolvedValue([{ id: ATT_ALLOWED }])
    setupRunDetailMocks({ describeManyAuthorized: describeSpy })

    const res = await getRunDetail(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.run.inputAttachments).toHaveLength(1)
    expect(body.run.inputAttachments[0].attachmentId).toBe(ATT_ALLOWED)
    expect(describeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentIds: [ATT_ALLOWED, ATT_REVOKED],
        requirePrivateReadFeature: true,
        onDenied: 'omit',
        auth: expect.objectContaining({ tenantId: TENANT_ID, orgId: ORG_ID }),
      }),
    )
  })

  it('fails closed to [] when attachmentService is unavailable or throws', async () => {
    setupRunDetailMocks({ attachmentServiceThrows: true })
    const res = await getRunDetail(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.run.inputAttachments).toEqual([])
  })

  it('strips unverified auth.userId for API-key viewers and only uses verified sessionBoundUserId', async () => {
    const describeSpy = jest.fn().mockResolvedValue([])
    mockResolveVerifiedApiKeySessionUserId.mockResolvedValue(null)
    setupRunDetailMocks({
      auth: {
        sub: `api_key:${API_KEY_ID}`,
        isApiKey: true,
        keyId: API_KEY_ID,
        userId: USER_ID, // unverified creator userId — MUST be stripped!
        tenantId: TENANT_ID,
        orgId: ORG_ID,
      },
      describeManyAuthorized: describeSpy,
    })

    const res = await getRunDetail(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.run.inputAttachments).toEqual([])
    expect(mockResolveVerifiedApiKeySessionUserId).toHaveBeenCalledWith(expect.anything(), API_KEY_ID, TENANT_ID, ORG_ID)
    const passedAuth = describeSpy.mock.calls[0][0].auth
    expect(passedAuth.isApiKey).toBe(true)
    expect(passedAuth.keyId).toBe(API_KEY_ID)
    expect(passedAuth.userId).toBeUndefined()
  })

  it('preserves inputAttachments: null for attachment-free runs', async () => {
    setupRunDetailMocks({ runInputAttachments: null })
    const res = await getRunDetail(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.run.inputAttachments).toBeNull()
  })

  it('filters om.input.attachments.digests on spans against viewer-authorized attachments', async () => {
    const llmSpan = {
      id: 'span-1',
      kind: 'llm',
      attributes: {
        'om.input.attachments.count': 2,
        'om.input.attachments.digests': ['a'.repeat(64), 'b'.repeat(64)],
      },
    }

    // Viewer authorized for ATT_ALLOWED only: keeps 'a' digest, omits 'b' digest
    const describePartial = jest.fn().mockResolvedValue([{ id: ATT_ALLOWED }])
    setupRunDetailMocks({ describeManyAuthorized: describePartial, spans: [llmSpan] })
    const partialRes = await getRunDetail(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(partialRes.status).toBe(200)
    const partialBody = await partialRes.json()
    expect(partialBody.spans[0].attributes['om.input.attachments.digests']).toEqual(['a'.repeat(64)])

    // Viewer lacking attachments.view: omits om.input.attachments.digests completely
    setupRunDetailMocks({
      viewerAcl: { features: ['agent_orchestrator.trace.view'], isSuperAdmin: false },
      describeManyAuthorized: jest.fn(),
      spans: [llmSpan],
    })
    const deniedRes = await getRunDetail(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(deniedRes.status).toBe(200)
    const deniedBody = await deniedRes.json()
    expect(deniedBody.run.inputAttachments).toEqual([])
    expect(deniedBody.spans[0].attributes['om.input.attachments.digests']).toBeUndefined()
    expect(JSON.stringify(deniedBody)).not.toContain('a'.repeat(64))
    expect(JSON.stringify(deniedBody)).not.toContain('b'.repeat(64))
  })
})

describe('Phase 3 Step 15 — evalRuntimeService golden-match & evalReplayService API-key / CLI ci triggers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('evaluateRun computes golden-match inputKey over reconstructRunInputWithFiles(run.input, run.inputAttachments)', async () => {
    const em = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    } as never
    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: RUN_ID,
        agentId: 'support.doc_reader',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        input: { question: 'summarize' },
        inputAttachments: [SAMPLE_ATTACHMENTS[0]],
      })
      .mockResolvedValueOnce(null)

    await evaluateRun(em, { tenantId: TENANT_ID, organizationId: ORG_ID }, RUN_ID)

    const expectedKey = canonicalInputKey({
      question: 'summarize',
      __files: { attachments: [{ attachmentId: ATT_ALLOWED, as: 'allowed.pdf' }] },
    })
    expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
      2,
      em,
      expect.anything(),
      expect.objectContaining({ inputKey: expectedKey, status: 'approved' }),
      expect.anything(),
      expect.anything(),
    )
  })

  it('evalReplayService maps api_key:<uuid> triggeredBy to api_key invoker with ownerUserId: null (onBehalfOfUserId: null)', async () => {
    const runtimeRun = jest.fn().mockRejectedValue(
      new AgentAttachmentError('agent_attachment_access_denied', 'denied'),
    )
    const caseRun = {
      id: '99999999-9999-4999-8999-999999999999',
      suiteRunId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      evalCaseId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      trial: 1,
      status: 'pending',
    }
    const suiteRun = {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      agentDefinitionId: 'support.doc_reader',
      evalSetSnapshotId: null,
      callSettings: null,
    }
    const em = {
      fork: jest.fn(),
      nativeUpdate: jest.fn().mockResolvedValue(1),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockImplementation(async (entity) => {
        if (entity?.name === 'AgentEvalCaseRun') return caseRun
        if (entity?.name === 'AgentEvalSuiteRun') return suiteRun
        return null
      }),
      persist: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
    }
    em.fork.mockReturnValue(em)

    mockFindOneWithDecryption.mockImplementation(async (_em, entity) => {
      if (entity?.name === 'AgentPrincipal') {
        return { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', enabled: true }
      }
      if (entity?.name === 'AgentEvalCase') {
        return {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          agentDefinitionId: 'support.doc_reader',
          input: { question: 'check', __files: { attachments: [{ attachmentId: ATT_ALLOWED }] } },
          expected: { ok: true },
          status: 'approved',
        }
      }
      return null
    })

    const container = {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'agentRuntime') return { run: runtimeRun }
        if (token === 'agentRegistry') return { get: jest.fn().mockResolvedValue(null) }
        throw new Error(`Unexpected token ${token}`)
      },
    }

    await executeCaseRun(
      container as never,
      caseRun.id,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      `api_key:${API_KEY_ID}`,
    )

    expect(runtimeRun).toHaveBeenCalledTimes(1)
    const runCtx = runtimeRun.mock.calls[0][2]
    expect(runCtx.invoker).toEqual({ kind: 'api_key', apiKeyId: API_KEY_ID, ownerUserId: null })
    expect(runCtx.runAs).toEqual({
      agentPrincipalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      agentUserId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      onBehalfOfUserId: null,
    })
  })

  it('evalReplayService fails the case cleanly when CLI ci replay has no principal and attachment check rejects', async () => {
    const runtimeRun = jest.fn().mockRejectedValue(
      new AgentAttachmentError('agent_attachment_access_denied', 'Non-UUID principal'),
    )
    const caseRun = {
      id: '99999999-9999-4999-8999-999999999999',
      suiteRunId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      evalCaseId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      trial: 1,
      status: 'pending',
    }
    const suiteRun = {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      agentDefinitionId: 'support.doc_reader',
      evalSetSnapshotId: null,
      callSettings: null,
    }
    const em = {
      fork: jest.fn(),
      nativeUpdate: jest.fn().mockResolvedValue(1),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockImplementation(async (entity) => {
        if (entity?.name === 'AgentEvalCaseRun') return caseRun
        if (entity?.name === 'AgentEvalSuiteRun') return suiteRun
        return null
      }),
      persist: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
    }
    em.fork.mockReturnValue(em)
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) => {
      if (entity?.name === 'AgentEvalCase') {
        return {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          agentDefinitionId: 'support.doc_reader',
          input: { question: 'check', __files: { attachments: [{ attachmentId: ATT_ALLOWED }] } },
          expected: { ok: true },
          status: 'approved',
        }
      }
      return null
    })

    const container = {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'agentRuntime') return { run: runtimeRun }
        if (token === 'agentRegistry') return { get: jest.fn().mockResolvedValue(null) }
        throw new Error(`Unexpected token ${token}`)
      },
    }

    const outcome = await executeCaseRun(
      container as never,
      caseRun.id,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      'ci',
    )

    expect(runtimeRun).toHaveBeenCalledTimes(1)
    expect(runtimeRun.mock.calls[0][2].invoker).toEqual({ kind: 'user', userId: 'ci' })
    expect(outcome.status).toBe('error')
  })
})
