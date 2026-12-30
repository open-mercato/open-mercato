/** @jest-environment node */
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AttachmentStorageConfigurationError } from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import { registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import { listUnguardedAttachmentReaders } from '@open-mercato/core/modules/attachments/lib/access-readers'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { AiAgentDispatchDeniedError } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-run-dispatcher'
import { enforcesOwnerAccessOnDirectReads } from '../data/attachment-access'
import { loadInvokerAcl } from '../lib/access/agentInvokeAccess'
import { resolveCallerAcl, type AgentRunCtx } from '../lib/runtime/persistence'
import {
  AGENT_ATTACHMENT_ERROR_CODES,
  AgentAttachmentError,
  isAgentAttachmentError,
  isProviderAttachmentUnsupportedError,
} from '../lib/runtime/errors'
import {
  parseFileInputStrict,
  reconstructRunInputWithFiles,
  sanitizeAttachmentDisplayName,
} from '../lib/runtime/fileInput'
import {
  resolveEffectiveAttachmentLimits,
  resolveNativeAttachments,
} from '../lib/runtime/nativeAttachmentResolver'
import { agentAttachmentErrorResponse, agentRunErrorResponse } from '../lib/runtime/agentRunHttp'
import { runErrorMessageKeyForCode } from '../components/playgroundRunError'
import { createAiAgentRunDispatcher } from '../lib/runtime/aiAgentRunDispatcher'
import { computeCodeAgentDefinitionHash } from '../lib/trace/definitionHash'
import { defineAgent, type AgentRegistryEntry } from '../lib/sdk/defineAgent'
import { withRunContext } from '../lib/runtime/runContext'

const resolveAgentTargetModelMetadataMock = jest.fn()

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime', () => ({
  ...jest.requireActual('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime'),
  resolveAgentTargetModelMetadata: (...args: unknown[]) => resolveAgentTargetModelMetadataMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const API_KEY_ID = '44444444-4444-4444-8444-444444444444'
const ATT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ATT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const baseEntry: AgentRegistryEntry = {
  id: 'test.att_agent',
  moduleId: 'test',
  resultKind: 'research',
  schema: z.object({ kind: z.literal('research'), data: z.unknown() }),
  tools: [],
  skills: [],
  subAgents: [],
  label: 'Att Agent',
  description: 'Att Agent',
  instructions: 'Test',
  runtime: 'native',
  acceptedMediaTypes: ['image', 'pdf', 'file'],
}

const baseCtx: AgentRunCtx = {
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  userId: USER_ID,
  invoker: { kind: 'user', userId: USER_ID },
}

function makeContainer(overrides: {
  attachmentService?: unknown
  em?: unknown
  rbacService?: unknown
} = {}): AwilixContainer {
  const defaultEm = {
    fork: () => ({
      findOne: jest.fn(async () => null),
    }),
  }
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'attachmentService') {
        if ('attachmentService' in overrides) return overrides.attachmentService
        throw new Error('attachmentService not registered')
      }
      if (name === 'em') return overrides.em ?? defaultEm
      if (name === 'rbacService') return overrides.rbacService
      throw new Error(`unexpected resolve: ${name}`)
    }),
  } as unknown as AwilixContainer
}

beforeEach(() => {
  resolveAgentTargetModelMetadataMock.mockReset().mockResolvedValue({
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    inputModalities: ['text', 'image', 'pdf'],
  })
})

describe('Step 7: agent opt-in, external rejection & conditional definitionHash', () => {
  it('rejects acceptedMediaTypes and attachmentLimits on external runtime agents', () => {
    expect(() =>
      defineAgent({
        id: 'test.ext_with_media',
        moduleId: 'test',
        label: 'Ext',
        description: 'Ext',
        instructions: 'Ext',
        runtime: 'external',
        externalRunner: 'stub',
        acceptedMediaTypes: ['pdf'],
        result: { kind: 'research', schema: z.object({}) },
      }),
    ).toThrow(/acceptedMediaTypes/)

    expect(() =>
      defineAgent({
        id: 'test.ext_with_limits',
        moduleId: 'test',
        label: 'Ext',
        description: 'Ext',
        instructions: 'Ext',
        runtime: 'external',
        externalRunner: 'stub',
        attachmentLimits: { maxCount: 2 },
        result: { kind: 'research', schema: z.object({}) },
      }),
    ).toThrow(/attachmentLimits/)
  })

  it('keeps computeCodeAgentDefinitionHash identical when acceptedMediaTypes/attachmentLimits are absent', () => {
    const base = {
      aiDefinitionHash: 'abc',
      resultKind: 'research' as const,
      outcomeSchema: { type: 'object' },
      agentType: null,
    }
    expect(computeCodeAgentDefinitionHash(base)).toBe(
      computeCodeAgentDefinitionHash({ ...base, acceptedMediaTypes: [], attachmentLimits: {} }),
    )
    expect(computeCodeAgentDefinitionHash(base)).not.toBe(
      computeCodeAgentDefinitionHash({ ...base, acceptedMediaTypes: ['pdf'] }),
    )
  })
})

describe('Step 8: loadInvokerAcl __all__ wildcard and resolveCallerAcl org enforcement', () => {
  it('accepts __all__ organization wildcard for non-superadmin users and rejects excluded orgs', async () => {
    const allOrgContainer = makeContainer({
      rbacService: {
        loadAcl: jest.fn(async () => ({
          isSuperAdmin: false,
          features: ['attachments.view'],
          organizations: ['__all__'],
        })),
      },
    })
    const aclAll = await loadInvokerAcl(allOrgContainer, { kind: 'user', userId: USER_ID }, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(aclAll).toEqual({ features: ['attachments.view'], isSuperAdmin: false })

    const excludedContainer = makeContainer({
      rbacService: {
        loadAcl: jest.fn(async () => ({
          isSuperAdmin: false,
          features: ['attachments.view'],
          organizations: ['99999999-9999-4999-8999-999999999999'],
        })),
      },
    })
    const callerAcl = await resolveCallerAcl(excludedContainer, baseCtx)
    expect(callerAcl).toEqual({ features: [], isSuperAdmin: false })

    const nullInvokerAcl = await resolveCallerAcl(allOrgContainer, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: '',
    })
    expect(nullInvokerAcl).toEqual({ features: [], isSuperAdmin: false })
  })
})

describe('Step 9 & 10: parseFileInputStrict, limits, resolver gates & direct-reader clearance', () => {
  it('sanitizes display names and reconstructs canonical __files safely', () => {
    expect(sanitizeAttachmentDisplayName('../../secret/file\x00name.pdf')).toBe('filename.pdf')
    expect(reconstructRunInputWithFiles({ orderId: '1' }, null)).toEqual({ orderId: '1' })
    expect(
      reconstructRunInputWithFiles({ orderId: '1' }, [{ attachmentId: ATT_1, as: '../doc.pdf' }]),
    ).toEqual({
      orderId: '1',
      __files: { attachments: [{ attachmentId: ATT_1, as: 'doc.pdf' }] },
    })
    expect(parseFileInputStrict({ a: 1 })).toEqual({ input: { a: 1 }, files: null })
  })

  it('clamps env limits to ceilings, falls back on malformed env, and narrows per-agent limits', () => {
    const limits = resolveEffectiveAttachmentLimits(
      { maxCount: 2, maxPdfBytes: 999_999_999 },
      {
        OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT: '50',
        OM_AGENT_NATIVE_ATTACHMENT_MAX_IMAGE_BYTES: 'not-a-number',
      },
    )
    expect(limits.maxCount).toBe(2) // narrowed below ceiling 20
    expect(limits.maxImageBytes).toBe(5 * 1024 * 1024) // malformed env -> default
    expect(limits.maxPdfBytes).toBe(10 * 1024 * 1024) // agent cannot widen above deployment default
  })

  it('enforces nested sub-run block, missing attachments.view, CI sentinel, regular API key isolation, and incomplete DI service', async () => {
    const files = { attachments: [{ attachmentId: ATT_1 }] }
    const describeManyAuthorized = jest.fn()
    const readAuthorized = jest.fn()
    const container = makeContainer({ attachmentService: { describeManyAuthorized, readAuthorized } })

    // Nested sub-run blocked via parentRunId or ALS run context
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files,
        ctx: { ...baseCtx, parentRunId: 'parent-1' },
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_not_accepted', httpStatus: 422 })

    await expect(
      withRunContext('active-parent-run', () =>
        resolveNativeAttachments({
          container,
          agentId: baseEntry.id,
          entry: baseEntry,
          files,
          ctx: baseCtx,
          effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
        }),
      ),
    ).rejects.toMatchObject({ code: 'agent_attachment_not_accepted', httpStatus: 422 })

    // Missing attachments.view fails pre-DB-lookup
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files,
        ctx: baseCtx,
        effectiveAcl: { features: ['customers.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_access_denied', httpStatus: 403 })
    expect(describeManyAuthorized).not.toHaveBeenCalled()

    // Non-UUID sentinel ('ci') fails closed with 403
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files,
        ctx: { ...baseCtx, userId: 'ci', invoker: { kind: 'workflow', actingUserId: 'ci' } },
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_access_denied', httpStatus: 403 })

    // Incomplete custom attachmentService DI override fails with 503
    const incompleteContainer = makeContainer({ attachmentService: { readScoped: jest.fn() } })
    await expect(
      resolveNativeAttachments({
        container: incompleteContainer,
        agentId: baseEntry.id,
        entry: baseEntry,
        files,
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_service_unavailable', httpStatus: 503 })

    // Regular API key never forwards unverified ownerUserId to attachmentService
    describeManyAuthorized.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Attachment not found' }))
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files,
        ctx: {
          ...baseCtx,
          userId: `api_key:${API_KEY_ID}`,
          invoker: { kind: 'api_key', apiKeyId: API_KEY_ID, ownerUserId: USER_ID },
        },
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_not_found', httpStatus: 404 })
    expect(describeManyAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          sub: `api_key:${API_KEY_ID}`,
          isApiKey: true,
          keyId: API_KEY_ID,
        }),
      }),
    )
    expect(describeManyAuthorized.mock.calls[0][0].auth.userId).toBeUndefined()
  })

  it('enforces batch atomicity, remaining-budget mid-batch clamping, invalid UTF-8, empty text, model modality, 503/504 & storage config pass-through', async () => {
    const readAuthorized = jest.fn()
    const describeManyAuthorized = jest.fn()
    const container = makeContainer({ attachmentService: { describeManyAuthorized, readAuthorized } })

    // Batch atomicity: second item unsupported MIME -> zero readAuthorized calls
    describeManyAuthorized.mockResolvedValueOnce([
      { id: ATT_1, fileName: 'ok.txt', mimeType: 'text/plain', fileSize: 10, partitionCode: 'p', entityId: 'e', recordId: 'r' },
      { id: ATT_2, fileName: 'bad.zip', mimeType: 'application/zip', fileSize: 10, partitionCode: 'p', entityId: 'e', recordId: 'r' },
    ])
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files: { attachments: [{ attachmentId: ATT_1 }, { attachmentId: ATT_2 }] },
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_unsupported_type', httpStatus: 422 })
    expect(readAuthorized).not.toHaveBeenCalled()

    // Text-only model rejects PDF pre-Phase-B
    resolveAgentTargetModelMetadataMock.mockResolvedValueOnce({
      providerId: 'deepinfra',
      modelId: 'Qwen/Qwen3-Coder-30B-A3B-Instruct',
      inputModalities: ['text'],
    })
    describeManyAuthorized.mockResolvedValueOnce([
      { id: ATT_1, fileName: 'doc.pdf', mimeType: 'application/pdf', fileSize: 100, partitionCode: 'p', entityId: 'e', recordId: 'r' },
    ])
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files: { attachments: [{ attachmentId: ATT_1 }] },
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_model_unsupported', httpStatus: 422 })
    expect(readAuthorized).not.toHaveBeenCalled()

    // Mid-batch remaining budget clamping passes remainingBudget to second readAuthorized
    describeManyAuthorized.mockResolvedValueOnce([
      { id: ATT_1, fileName: 'a.txt', mimeType: 'text/plain', fileSize: 4, partitionCode: 'p', entityId: 'e', recordId: 'r' },
      { id: ATT_2, fileName: 'b.txt', mimeType: 'text/plain', fileSize: 4, partitionCode: 'p', entityId: 'e', recordId: 'r' },
    ])
    readAuthorized
      .mockResolvedValueOnce({
        id: ATT_1,
        fileName: 'a.txt',
        mimeType: 'text/plain',
        fileSize: 4,
        partitionCode: 'p',
        entityId: 'e',
        recordId: 'r',
        buffer: Buffer.from('12345678', 'utf8'), // actual 8 bytes of 10-byte total cap
      })
      .mockRejectedValueOnce(
        new CrudHttpError(413, { error: 'too big', code: 'ATTACHMENT_SIZE_LIMIT_EXCEEDED' }),
      )
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: { ...baseEntry, attachmentLimits: { maxTotalBytes: 10 } },
        files: { attachments: [{ attachmentId: ATT_1 }, { attachmentId: ATT_2 }] },
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_limit_exceeded', httpStatus: 422 })
    expect(readAuthorized).toHaveBeenNthCalledWith(2, expect.objectContaining({ maxBytes: 2 }))

    // Non-streaming driver 503 maps to agent_attachment_bounded_read_unsupported
    describeManyAuthorized.mockResolvedValueOnce([
      { id: ATT_1, fileName: 'a.txt', mimeType: 'text/plain', fileSize: 4, partitionCode: 'p', entityId: 'e', recordId: 'r' },
    ])
    readAuthorized.mockRejectedValueOnce(
      new CrudHttpError(503, { error: 'no stream', code: 'ATTACHMENT_BOUNDED_READ_UNSUPPORTED' }),
    )
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files: { attachments: [{ attachmentId: ATT_1 }] },
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_bounded_read_unsupported', httpStatus: 503 })

    // Invalid UTF-8 rejected with 422 agent_attachment_unsupported_type
    describeManyAuthorized.mockResolvedValueOnce([
      { id: ATT_1, fileName: 'fake.txt', mimeType: 'text/plain', fileSize: 4, partitionCode: 'p', entityId: 'e', recordId: 'r' },
    ])
    readAuthorized.mockResolvedValueOnce({
      id: ATT_1,
      fileName: 'fake.txt',
      mimeType: 'text/plain',
      fileSize: 4,
      partitionCode: 'p',
      entityId: 'e',
      recordId: 'r',
      buffer: Buffer.from([0xff, 0xfe, 0xfd, 0xfc]),
    })
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files: { attachments: [{ attachmentId: ATT_1 }] },
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_unsupported_type', httpStatus: 422 })

    // 504 timeout and AttachmentStorageConfigurationError pass-through
    describeManyAuthorized.mockRejectedValueOnce(new CrudHttpError(504, { error: 'timeout' }))
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files: { attachments: [{ attachmentId: ATT_1 }] },
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'agent_attachment_access_timeout', httpStatus: 504 })

    describeManyAuthorized.mockRejectedValueOnce(new AttachmentStorageConfigurationError('partition_missing'))
    await expect(
      resolveNativeAttachments({
        container,
        agentId: baseEntry.id,
        entry: baseEntry,
        files: { attachments: [{ attachmentId: ATT_1 }] },
        ctx: baseCtx,
        effectiveAcl: { features: ['attachments.view'], isSuperAdmin: false },
      }),
    ).rejects.toBeInstanceOf(AttachmentStorageConfigurationError)
  })

  it('clears agent_orchestrator from listUnguardedAttachmentReaders() via real data/attachment-access.ts declaration', () => {
    expect(enforcesOwnerAccessOnDirectReads).toBe(true)
    registerModules([{ id: 'agent_orchestrator' } as unknown as Parameters<typeof registerModules>[0][number]])
    registerAttachmentAccessResolvers([
      {
        moduleId: 'agent_orchestrator',
        resolvers: [],
        enforcesOwnerAccessOnDirectReads,
      },
    ])
    expect(listUnguardedAttachmentReaders()).toEqual([])
    registerAttachmentAccessResolvers([])
  })
})

describe('Step 11: error mappers, playgroundRunError, /agent-api 503, and aiAgentRunDispatcher', () => {
  it('maps all 12 agent_attachment_* codes in playgroundRunError and agentAttachmentErrorResponse', async () => {
    for (const code of AGENT_ATTACHMENT_ERROR_CODES) {
      expect(runErrorMessageKeyForCode(code)).toMatch(/^agent_orchestrator\.errors\.attachments\./)
      const err = new AgentAttachmentError(code, 'secret /path/file.pdf', { attachmentId: ATT_1 })
      expect(isAgentAttachmentError(err)).toBe(true)

      const staffResp = await agentAttachmentErrorResponse(err)
      const staffJson = await staffResp.json()
      expect(staffResp.status).toBe(err.httpStatus)
      expect(staffJson.code).toBe(code)
      expect(staffJson.error).not.toContain('secret /path/file.pdf')
      if (err.httpStatus === 403 || err.httpStatus === 404) {
        expect(staffJson.attachmentId).toBeUndefined()
      } else {
        expect(staffJson.attachmentId).toBe(ATT_1)
      }

      const tokenResp = await agentAttachmentErrorResponse(err, { exposeReason: false })
      const tokenJson = await tokenResp.json()
      expect(tokenJson.attachmentId).toBeUndefined()
    }

    // Serialized boundary object with httpStatus omitted resolves status from code map and suppresses attachmentId on 404
    const serializedNotFound = { code: 'agent_attachment_not_found' as const, attachmentId: ATT_1 }
    expect(isAgentAttachmentError(serializedNotFound)).toBe(true)
    const serializedResp = await agentAttachmentErrorResponse(serializedNotFound)
    expect(serializedResp.status).toBe(404)
    const serializedJson = await serializedResp.json()
    expect(serializedJson.code).toBe('agent_attachment_not_found')
    expect(serializedJson.attachmentId).toBeUndefined()
  })

  it('returns localized 503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID via agentRunErrorResponse (including /agent-api exposeReason:false)', async () => {
    const resp = await agentRunErrorResponse(
      new AttachmentStorageConfigurationError('partition_missing'),
      'test.agent',
      null,
      { exposeReason: false },
    )
    expect(resp.status).toBe(503)
    const body = await resp.json()
    expect(body.code).toBe('ATTACHMENT_STORAGE_CONFIGURATION_INVALID')
  })

  it('maps AgentAttachmentError and AttachmentStorageConfigurationError in aiAgentRunDispatcher', async () => {
    const runMock = jest
      .fn()
      .mockRejectedValueOnce(new AgentAttachmentError('agent_attachment_limit_exceeded', 'too big'))
      .mockRejectedValueOnce(new AttachmentStorageConfigurationError('partition_missing'))
      .mockRejectedValueOnce({ code: 'agent_attachment_not_found', message: 'missing' })
    const dispatcher = createAiAgentRunDispatcher({
      resolve: () => ({ run: runMock }),
    })

    const baseDispatch = {
      agentId: 'test.agent',
      input: { __files: { attachments: [{ attachmentId: ATT_1 }] } },
      caller: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        apiKeyId: null,
        features: ['attachments.view'],
        isSuperAdmin: false,
      },
      channel: 'run-object' as const,
      via: 'route' as const,
      correlationId: 'corr-1',
      timeoutMs: 10_000,
    }

    await expect(dispatcher.runObject(baseDispatch)).rejects.toMatchObject({
      name: 'AiAgentDispatchDeniedError',
      code: 'agent_attachment_error',
      httpStatus: 422,
      detailCode: 'agent_attachment_limit_exceeded',
    })

    const second = await dispatcher.runObject(baseDispatch).catch((err) => err)
    expect(second).toBeInstanceOf(AiAgentDispatchDeniedError)
    expect(second).toMatchObject({
      code: 'agent_attachment_error',
      httpStatus: 503,
      detailCode: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID',
    })

    const third = await dispatcher.runObject(baseDispatch).catch((err) => err)
    expect(third).toBeInstanceOf(AiAgentDispatchDeniedError)
    expect(third).toMatchObject({
      code: 'agent_attachment_error',
      httpStatus: 404,
      detailCode: 'agent_attachment_not_found',
    })
  })

  it('recognizes provider attachment refusal errors in isProviderAttachmentUnsupportedError', () => {
    expect(
      isProviderAttachmentUnsupportedError({
        name: 'AI_APICallError',
        statusCode: 400,
        message: 'This model does not support PDF document inputs',
      }),
    ).toBe(true)
    expect(
      isProviderAttachmentUnsupportedError({
        name: 'AI_APICallError',
        statusCode: 400,
        message: 'invalid_json_schema: additionalProperties missing',
      }),
    ).toBe(false)
    expect(
      isProviderAttachmentUnsupportedError({
        name: 'AI_APICallError',
        statusCode: 400,
        message: "Invalid schema for response_format 'document_analysis': root must be object",
      }),
    ).toBe(false)
  })
})
