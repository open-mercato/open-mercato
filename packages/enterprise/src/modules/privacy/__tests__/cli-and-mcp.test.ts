import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AwilixContainer } from 'awilix'
import type { McpToolContext } from '@open-mercato/shared/lib/ai/tool-types'
import { aiTools, recordPrivacyRequestTool } from '../ai-tools'
import { parseCliArgs, runPrivacyRequestsCli } from '../cli'
import { assertStaffSessionToken, PrivacyCliError } from '../lib/cliClient'

describe('privacy CLI and MCP intake contracts', () => {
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

    // Approved by a different authorized approver keeps originating requester idempotency key & records both actors
    const approvedCtx: McpToolContext = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationId: '00000000-0000-4000-8000-000000000002',
      userId: 'approver-2',
      container,
      userFeatures: ['privacy.requests.intake'],
      isSuperAdmin: false,
      channel: 'mcp',
      mutationMode: 'approval',
      auditCorrelation: {
        correlationId: 'corr-1',
        apiKeyId: null,
        pendingActionId: 'pa-1',
        requestedByUserId: 'requester-1',
      },
    }
    const output = await recordPrivacyRequestTool.handler(
      { requestedRight: 'removal', controllerReference: 'REF-9', idempotencyKey: 'k-9' },
      approvedCtx,
    )
    expect(output).toEqual({ id: 'req-mcp-1', receipt: 'PRV-MCP1-2222-3333', state: 'received' })
    expect(createStaffRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'mcp',
        recordedByUserId: 'requester-1',
        approvedByUserId: 'approver-2',
        idempotencyActorKey: 'mcp:requester-1',
        idempotencyKey: 'k-9',
      }),
    )
  })

  it('CLI rejects caller-supplied --actor-id, portal customer tokens, and routes all commands through HTTP staff APIs', async () => {
    expect(() => parseCliArgs(['--actor-id', 'spoof'])).toThrow(PrivacyCliError)

    const fakeCustomerJwt = [
      Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
      Buffer.from(JSON.stringify({ sub: 'c-1', type: 'customer', aud: 'customer' })).toString('base64url'),
      'sig',
    ].join('.')
    expect(() => assertStaffSessionToken(fakeCustomerJwt)).toThrow(/Portal customer credentials/i)

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-privacy-cli-'))
    const tokenFile = path.join(tmpDir, 'token')
    const inputFile = path.join(tmpDir, 'intake.json')
    await fs.writeFile(tokenFile, 'staff-session-token', 'utf8')
    await fs.writeFile(
      inputFile,
      JSON.stringify({ requestedRight: 'access_export', controllerReference: 'CLI-1', idempotencyKey: 'cli-k1' }),
      'utf8',
    )

    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    const fetchMock = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      return new Response(
        JSON.stringify({
          id: 'req-cli-1',
          receipt: 'PRV-CLI1-2222-3333',
          state: 'received',
          updatedAt: '2026-12-10T10:00:00.000Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const lines: string[] = []
    await runPrivacyRequestsCli(
      ['create', '--input', inputFile, '--token-file', tokenFile, '--url', 'https://api.example.com'],
      { fetchImpl: fetchMock, stdout: (l) => lines.push(l) },
    )
    expect(calls[0].url).toBe('https://api.example.com/api/privacy/requests')
    expect(calls[0].method).toBe('POST')
    expect(calls[0].headers['x-om-privacy-source']).toBe('cli')
    expect(calls[0].headers['Idempotency-Key']).toBe('cli-k1')
    expect(JSON.parse(lines[0]).receipt).toBe('PRV-CLI1-2222-3333')

    await fs.rm(tmpDir, { recursive: true, force: true })
  })
})
