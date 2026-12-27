import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AwilixContainer } from 'awilix'
import {
  parseLocalizedToolInput,
  parseToolInput,
  resolveLocalizedStagedToolInput,
  resolveStagedToolInput,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-input'
import { loadDictionary, resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import type { McpToolContext } from '@open-mercato/shared/lib/ai/tool-types'
import { aiTools, recordPrivacyRequestTool } from '../ai-tools'
import polish from '../i18n/pl.json'
import { parseCliArgs, runPrivacyRequestsCli } from '../cli'
import { assertStaffSessionToken, PrivacyCliError } from '../lib/cliClient'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/i18n/server'),
  loadDictionary: jest.fn(jest.requireActual('@open-mercato/shared/lib/i18n/server').loadDictionary),
  resolveTranslations: jest.fn(jest.requireActual('@open-mercato/shared/lib/i18n/server').resolveTranslations),
}))

describe('privacy CLI and MCP intake contracts', () => {
  it.each([
    ['execution', parseLocalizedToolInput],
    ['approval', resolveLocalizedStagedToolInput],
  ] as const)('localizes a missing intake identity before MCP %s', async (_label, parse) => {
    jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale: 'pl',
      dict: polish,
      translate: createFallbackTranslator(polish),
      t: createTranslator(polish),
    })

    await expect(parse(recordPrivacyRequestTool.inputSchema, {
      requestedRight: 'access_export',
      idempotencyKey: 'privacy-key',
    })).resolves.toEqual({
      success: false,
      error: `Invalid input: subjectRef: ${polish['privacy.errors.intake_identity_required']}`,
    })
  })

  it('keeps the existing tool input helpers synchronous', () => {
    const input = {
      requestedRight: 'access_export',
      controllerReference: 'REF-1',
      idempotencyKey: 'privacy-key',
    }
    const schema = recordPrivacyRequestTool.inputSchema
    expect(parseToolInput(schema, input)).toEqual({ success: true, data: input })
    expect(resolveStagedToolInput(schema, input)).toEqual({ success: true, input })
  })

  it('uses the language selected by the MCP HTTP transport', async () => {
    jest.mocked(loadDictionary).mockResolvedValueOnce(polish)

    await expect(parseLocalizedToolInput(recordPrivacyRequestTool.inputSchema, {
      requestedRight: 'access_export',
      idempotencyKey: 'privacy-key',
    }, 'pl')).resolves.toEqual({
      success: false,
      error: `Invalid input: subjectRef: ${polish['privacy.errors.intake_identity_required']}`,
    })
    expect(loadDictionary).toHaveBeenCalledWith('pl')
  })

  it('exposes ONLY intake tool privacy.record_request on MCP and enforces mutationMode & requester idempotency', async () => {
    expect(aiTools.map((tool) => tool.name)).toEqual(['privacy.record_request'])
    expect(recordPrivacyRequestTool.isMutation).toBe(true)
    expect(recordPrivacyRequestTool.mcp).toEqual({ expose: true, approvalMode: 'queue' })

    // Strict input schema rejects sourceIp / extra fields
    const badParse = recordPrivacyRequestTool.inputSchema.safeParse({
      requestedRight: 'access_export',
      controllerReference: 'REF-1',
      idempotencyKey: 'k-1',
      sourceIp: '1.2.3.4',
    })
    expect(badParse.success).toBe(false)

    const createStaffRequest = jest.fn(async () => ({
      created: true,
      request: { id: 'req-mcp-1', receipt: 'PRV-MCP1-2222-3333', state: 'received' },
    }))
    const rbacService = {
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['privacy.requests.intake'],
        organizations: ['00000000-0000-4000-8000-000000000002'],
      })),
    }
    const container = {
      hasRegistration: (k: string) => k === 'rbacService' || k === 'privacyRequestService',
      resolve: (k: string) => (k === 'rbacService' ? rbacService : { createStaffRequest }),
    } as unknown as AwilixContainer

    // deny mode rejected
    const denyCtx: McpToolContext = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationId: '00000000-0000-4000-8000-000000000002',
      userId: 'approver-2',
      container,
      userFeatures: ['privacy.requests.intake'],
      isSuperAdmin: false,
      mutationMode: 'deny',
    }
    await expect(
      recordPrivacyRequestTool.handler(
        { requestedRight: 'access_export', controllerReference: 'REF-1', idempotencyKey: 'k-1' },
        denyCtx,
      ),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    const approverId = '00000000-0000-4000-8000-000000000022'
    const requesterId = '00000000-0000-4000-8000-000000000011'

    // Approved by a different authorized approver keeps originating requester idempotency key & records both actors
    const approvedCtx: McpToolContext = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationId: '00000000-0000-4000-8000-000000000002',
      userId: approverId,
      container,
      userFeatures: ['privacy.requests.intake'],
      isSuperAdmin: false,
      channel: 'mcp',
      mutationMode: 'approval',
      auditCorrelation: {
        correlationId: 'corr-1',
        apiKeyId: null,
        pendingActionId: 'pa-1',
        requestedByUserId: requesterId,
      },
    }
    const output = await recordPrivacyRequestTool.handler(
      { requestedRight: 'removal', controllerReference: 'REF-9', idempotencyKey: 'k-9' },
      approvedCtx,
    )
    expect(output).toEqual({
      id: 'req-mcp-1',
      recordId: 'req-mcp-1',
      receipt: 'PRV-MCP1-2222-3333',
      state: 'received',
    })
    expect(createStaffRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'mcp',
        recordedByUserId: requesterId,
        approvedByUserId: approverId,
        idempotencyActorKey: `mcp:${requesterId}`,
        idempotencyKey: 'k-9',
        sourceIpAttribution: 'unavailable_mcp_unverified',
      }),
    )

    // Session-bound principalApiKeyId with synthetic api_key:* userId passes null UUID and treats actor as API key
    createStaffRequest.mockClear()
    await recordPrivacyRequestTool.handler(
      { requestedRight: 'access_export', controllerReference: 'REF-KEY', idempotencyKey: 'k-key' },
      {
        tenantId: '00000000-0000-4000-8000-000000000001',
        organizationId: '00000000-0000-4000-8000-000000000002',
        userId: 'api_key:00000000-0000-4000-8000-0000000000aa',
        principalApiKeyId: '00000000-0000-4000-8000-0000000000aa',
        container,
        userFeatures: ['privacy.requests.intake'],
        isSuperAdmin: true,
        channel: 'mcp',
        mutationMode: 'direct',
      },
    )
    expect(createStaffRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        recordedByUserId: null,
        approvedByUserId: null,
        actor: expect.objectContaining({ isApiKey: true, isSuperAdmin: false }),
      }),
    )

    // Cross-org escalation via input.organizationId is rejected (allowedOrganizationIds comes from RBAC, never input)
    await expect(
      recordPrivacyRequestTool.handler(
        {
          requestedRight: 'removal',
          controllerReference: 'REF-CROSS-ORG',
          organizationId: '00000000-0000-4000-8000-000000000999',
          idempotencyKey: 'k-cross-org',
        },
        approvedCtx,
      ),
    ).rejects.toMatchObject({ code: 'scope_forbidden', status: 403 })

    // Preview resolver supplies a concrete non-empty create preview for approval cards
    const preview = await recordPrivacyRequestTool.loadBeforeRecord!(
      {
        requestedRight: 'removal',
        controllerReference: 'REF-9',
        subjectRef: { kind: 'customer', id: 'cust-1', maskedLabel: 'j***@example.com' },
        idempotencyKey: 'k-9',
      },
      approvedCtx,
    )
    expect(preview).toMatchObject({
      recordId: 'REF-9',
      entityType: 'privacy.request',
      operation: 'create',
      before: {},
      after: {
        requestedRight: 'removal',
        subject: 'customer:j***@example.com',
        controllerReference: 'REF-9',
        scope: '00000000-0000-4000-8000-000000000002',
      },
    })
    await expect(
      recordPrivacyRequestTool.loadBeforeRecord!(
        { requestedRight: 'removal', controllerReference: 'REF-9', idempotencyKey: 'k-9' },
        { ...approvedCtx, tenantId: null },
      ),
    ).resolves.toBeNull()
  })

  it('CLI rejects caller-supplied actor/spoof flags, API keys, world-readable files, portal customer tokens, and routes commands through HTTP staff APIs', async () => {
    expect(() => parseCliArgs(['--actor-id', 'spoof'])).toThrow(PrivacyCliError)
    expect(() => parseCliArgs(['--as-root'])).toThrow(PrivacyCliError)
    expect(() => parseCliArgs(['--unknown-flag', 'x'])).toThrow(PrivacyCliError)
    expect(() => assertStaffSessionToken('omk_live_secret_key')).toThrow(/API keys are rejected/i)

    const fakeCustomerJwt = [
      Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
      Buffer.from(JSON.stringify({ sub: 'c-1', type: 'customer', aud: 'customer' })).toString('base64url'),
      'sig',
    ].join('.')
    expect(() => assertStaffSessionToken(fakeCustomerJwt)).toThrow(/Portal customer credentials/i)

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-privacy-cli-'))
    const tokenFile = path.join(tmpDir, 'token')
    const inputFile = path.join(tmpDir, 'intake.json')
    const worldReadableFile = path.join(tmpDir, 'open.json')
    await fs.writeFile(tokenFile, 'staff-session-token', { encoding: 'utf8', mode: 0o600 })
    await fs.chmod(tokenFile, 0o600)
    await fs.writeFile(
      inputFile,
      JSON.stringify({ requestedRight: 'access_export', controllerReference: 'CLI-1', idempotencyKey: 'cli-k1' }),
      { encoding: 'utf8', mode: 0o600 },
    )
    await fs.chmod(inputFile, 0o600)
    await fs.writeFile(worldReadableFile, JSON.stringify({ reviewToken: 'secret', confirmation: 'CONFIRM EXPORT' }), 'utf8')
    await fs.chmod(worldReadableFile, 0o644)

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = []
    const fetchMock = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      return new Response(
        JSON.stringify({
          id: 'req-cli-1',
          receipt: 'PRV-CLI1-2222-3333',
          state: 'received',
          updatedAt: '2026-12-10T10:00:00.000Z',
          attemptId: 'att-1',
          reviewToken: 'tok-1',
          phrase: 'CONFIRM EXPORT',
          expiresAt: '2026-12-10T10:15:00.000Z',
          requiresIndependentApproval: false,
          requestVersion: '2026-12-10T10:00:00.000Z',
          items: [],
          total: 0,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    // Rejects group/world-readable protected input file
    await expect(
      runPrivacyRequestsCli(
        ['schedule', 'req-cli-1', '--input', worldReadableFile, '--token-file', tokenFile, '--url', 'https://api.example.com'],
        { fetchImpl: fetchMock, stdout: () => {} },
      ),
    ).rejects.toThrow(/chmod 600/i)

    const lines: string[] = []
    await runPrivacyRequestsCli(
      ['create', '--input', inputFile, '--token-file', tokenFile, '--url', 'https://api.example.com'],
      { fetchImpl: fetchMock, stdout: (l) => lines.push(l) },
    )
    expect(calls[0].url).toBe('https://api.example.com/api/privacy/requests')
    expect(calls[0].method).toBe('POST')
    expect(calls[0].headers['Idempotency-Key']).toBe('cli-k1')
    expect(JSON.parse(lines[0]).receipt).toBe('PRV-CLI1-2222-3333')

    // review subcommand works with --plan alone (action derived from verified plan on server)
    await runPrivacyRequestsCli(
      ['review', 'req-cli-1', '--plan', 'signed-plan-ref-token', '--version', '2026-12-10T10:00:00.000Z', '--token-file', tokenFile, '--url', 'https://api.example.com'],
      { fetchImpl: fetchMock, stdout: (l) => lines.push(l) },
    )
    expect(calls[1].url).toBe('https://api.example.com/api/privacy/requests/req-cli-1/actions/review')
    expect(JSON.parse(calls[1].body ?? '{}')).toEqual({ planReference: 'signed-plan-ref-token' })

    // list, show, status, preview, close parity (including --organization-id filter forwarding)
    await runPrivacyRequestsCli(
      ['list', '--state', 'received', '--organization-id', '00000000-0000-4000-8000-000000000002', '--token-file', tokenFile, '--url', 'https://api.example.com'],
      { fetchImpl: fetchMock, stdout: () => {} },
    )
    await runPrivacyRequestsCli(['show', 'req-cli-1', '--token-file', tokenFile, '--url', 'https://api.example.com'], { fetchImpl: fetchMock, stdout: () => {} })
    await runPrivacyRequestsCli(['status', 'req-cli-1', '--token-file', tokenFile, '--url', 'https://api.example.com'], { fetchImpl: fetchMock, stdout: () => {} })
    await runPrivacyRequestsCli(['preview', 'req-cli-1', '--action', 'export', '--token-file', tokenFile, '--url', 'https://api.example.com'], { fetchImpl: fetchMock, stdout: () => {} })
    await runPrivacyRequestsCli(['close', 'req-cli-1', '--disposition', 'withdrawn', '--version', '2026-12-10T10:00:00.000Z', '--token-file', tokenFile, '--url', 'https://api.example.com'], { fetchImpl: fetchMock, stdout: () => {} })
    expect(calls.map((c) => c.url)).toEqual(
      expect.arrayContaining([
        'https://api.example.com/api/privacy/requests?state=received&organizationId=00000000-0000-4000-8000-000000000002',
        'https://api.example.com/api/privacy/requests/req-cli-1',
        'https://api.example.com/api/privacy/requests/req-cli-1/actions/preview',
        'https://api.example.com/api/privacy/requests/req-cli-1/close',
      ]),
    )

    await fs.rm(tmpDir, { recursive: true, force: true })
  })
})
