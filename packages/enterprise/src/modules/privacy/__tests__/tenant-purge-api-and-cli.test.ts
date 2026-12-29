/** @jest-environment node */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runPrivacyOperationStatusCli, runPrivacyPurgeTenantCli } from '../cli'

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('privacy purge-tenant CLI parity', () => {
  const prevStaffToken = process.env.OM_STAFF_TOKEN
  const prevPrivacyToken = process.env.OM_PRIVACY_STAFF_TOKEN

  beforeEach(() => {
    process.env.OM_STAFF_TOKEN = 'staff-jwt-token-value'
    delete process.env.OM_PRIVACY_STAFF_TOKEN
  })

  afterEach(() => {
    if (prevStaffToken === undefined) delete process.env.OM_STAFF_TOKEN
    else process.env.OM_STAFF_TOKEN = prevStaffToken
    if (prevPrivacyToken === undefined) delete process.env.OM_PRIVACY_STAFF_TOKEN
    else process.env.OM_PRIVACY_STAFF_TOKEN = prevPrivacyToken
  })

  it('previews a tenant purge and writes a private --out report file without overwriting existing files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-purge-cli-'))
    const outFile = path.join(tmpDir, 'report.json')
    try {
      const calls: Array<{ url: string; method: string; body: string | undefined; headers: Record<string, string> }> = []
      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? init.body : undefined,
          headers: (init?.headers ?? {}) as Record<string, string>,
        })
        return new Response(
          JSON.stringify({
            tenantId: TENANT_ID,
            canApply: true,
            planHash: 'prv_plan_1234567890abcdef',
            confirmationPhrase: `PURGE TENANT ${TENANT_ID}`,
            counts: { tables: { tenants: 1 }, totalRows: 1, totalFiles: 0 },
            unresolvedStores: [],
            expiresAt: '2026-12-14T12:15:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }) as unknown as typeof fetch

      const lines: string[] = []
      await runPrivacyPurgeTenantCli(
        ['--tenant', TENANT_ID, '--out', outFile, '--url', 'http://localhost:3123'],
        { fetchImpl, stdout: (line) => lines.push(line) },
      )

      expect(calls).toHaveLength(1)
      expect(calls[0].url).toBe('http://localhost:3123/api/privacy/tenants/purge/preview')
      expect(calls[0].method).toBe('POST')
      expect(calls[0].headers['x-om-privacy-source']).toBe('cli')
      expect(JSON.parse(calls[0].body ?? '{}')).toEqual({ tenantId: TENANT_ID })
      expect(JSON.parse(lines[0]).planHash).toBe('prv_plan_1234567890abcdef')

      const written = JSON.parse(await fs.readFile(outFile, 'utf8')) as { tenantId: string; planHash: string }
      expect(written.tenantId).toBe(TENANT_ID)
      expect(written.planHash).toBe('prv_plan_1234567890abcdef')
      if (process.platform !== 'win32') {
        const stat = await fs.stat(outFile)
        expect(stat.mode & 0o077).toBe(0)
      }

      // Refuses to overwrite an existing --out path
      await expect(
        runPrivacyPurgeTenantCli(
          ['--tenant', TENANT_ID, '--out', outFile, '--url', 'http://localhost:3123'],
          { fetchImpl, stdout: () => {} },
        ),
      ).rejects.toThrow(/Refusing to overwrite/)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('applies a confirmed purge and reads scoped operation status via operation-status', async () => {
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/privacy/tenants/purge/apply')) {
        expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({
          tenantId: TENANT_ID,
          planHash: 'prv_plan_1234567890abcdef',
          confirmationText: `PURGE TENANT ${TENANT_ID}`,
        })
        return new Response(JSON.stringify({ operationId: OP_ID, status: 'queued' }), { status: 202 })
      }
      if (url.endsWith(`/api/privacy/operations/${OP_ID}`)) {
        return new Response(
          JSON.stringify({
            operationId: OP_ID,
            kind: 'tenant_purge',
            tenantId: TENANT_ID,
            status: 'completed',
            counts: { totals: { rowsDeleted: 5, filesDeleted: 2 } },
            unresolvedStores: [],
          }),
          { status: 200 },
        )
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as unknown as typeof fetch

    const applyOut: string[] = []
    await runPrivacyPurgeTenantCli(
      [
        '--tenant',
        TENANT_ID,
        '--apply',
        '--plan-hash',
        'prv_plan_1234567890abcdef',
        '--confirm',
        `PURGE TENANT ${TENANT_ID}`,
        '--url',
        'http://localhost:3123',
      ],
      { fetchImpl, stdout: (l) => applyOut.push(l) },
    )
    expect(JSON.parse(applyOut[0])).toEqual({ operationId: OP_ID, status: 'queued' })

    const statusOut: string[] = []
    await runPrivacyOperationStatusCli([OP_ID, '--url', 'http://localhost:3123'], {
      fetchImpl,
      stdout: (l) => statusOut.push(l),
    })
    expect(JSON.parse(statusOut[0])).toMatchObject({
      operationId: OP_ID,
      kind: 'tenant_purge',
      status: 'completed',
    })
  })

  it('rejects missing required flags, forbidden actor flags, and API keys', async () => {
    await expect(runPrivacyPurgeTenantCli(['--apply', '--tenant', TENANT_ID])).rejects.toThrow(/--plan-hash/)
    await expect(
      runPrivacyPurgeTenantCli(['--apply', '--tenant', TENANT_ID, '--plan-hash', 'tok12345678901234']),
    ).rejects.toThrow(/--confirm/)
    await expect(
      runPrivacyPurgeTenantCli(['--tenant', TENANT_ID, '--confirm', 'PURGE']),
    ).rejects.toThrow(/--confirm requires --apply/)
    await expect(
      runPrivacyPurgeTenantCli(['--tenant', TENANT_ID, '--as-root']),
    ).rejects.toThrow(/Caller-supplied --as-root is rejected/)

    process.env.OM_STAFF_TOKEN = 'omk_secret_api_key'
    await expect(runPrivacyPurgeTenantCli(['--tenant', TENANT_ID])).rejects.toThrow(/API keys are rejected/)
  })
})
