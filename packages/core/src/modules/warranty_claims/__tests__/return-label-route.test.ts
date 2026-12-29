import { randomUUID } from 'node:crypto'
import type { WarrantyClaim, WarrantyClaimLine } from '../data/entities'
import type { WarrantyReturnLabelProvider } from '../services/returnLabelProvider'

const mockReserve = jest.fn()
const mockNotConfigured = jest.fn()
const mockReconciling = jest.fn()
const mockCommandExecute = jest.fn()
const mockRunGuard = jest.fn()
const mockGetAuth = jest.fn()
const mockResolveScope = jest.fn()
const mockContainerResolve = jest.fn()
const mockCreateRequestContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveScope(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunGuard(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_k: string, fallback?: string) => fallback ?? _k }),
}))
jest.mock('../lib/returnLabelOperations', () => {
  const actual = jest.requireActual('../lib/returnLabelOperations')
  return {
    ...actual,
    reserveOrReplayReturnLabelOperation: (...args: unknown[]) => mockReserve(...args),
    recordReturnLabelNotConfigured: (...args: unknown[]) => mockNotConfigured(...args),
    recordReturnLabelReconciling: (...args: unknown[]) => mockReconciling(...args),
  }
})

import { POST } from '../api/return-label/route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CLAIM_ID = '33333333-3333-4333-8333-333333333333'
const OP_ID = '44444444-4444-4444-8444-444444444444'
const LEASE_TOKEN = '55555555-5555-4555-8555-555555555555'
const VERSION = '2026-07-01T00:00:00.000Z'

function makeReq(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/warranty_claims/return-label', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

describe('POST /api/warranty_claims/return-label provider orchestration', () => {
  let provider: WarrantyReturnLabelProvider
  let runAfterSuccess: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    runAfterSuccess = jest.fn()
    provider = {
      supportsIdempotency: true,
      createReturnLabel: jest.fn(),
    }
    mockGetAuth.mockResolvedValue({ sub: randomUUID(), tenantId: TENANT_ID, orgId: ORG_ID })
    mockResolveScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    })
    mockRunGuard.mockResolvedValue({ ok: true, modifiedPayload: null, runAfterSuccess })
    mockContainerResolve.mockImplementation((token: string) => {
      if (token === 'em') return { fork: () => ({ fork: () => ({}) }) }
      if (token === 'commandBus') return { execute: mockCommandExecute }
      if (token === 'warrantyReturnLabelProvider') return provider
      return undefined
    })
    mockCreateRequestContainer.mockResolvedValue({ resolve: mockContainerResolve })
    mockNotConfigured.mockResolvedValue(true)
    mockReconciling.mockResolvedValue(true)
  })

  test('rejects mismatched Idempotency-Key header and body key with 400 before reserving', async () => {
    const res = await POST(makeReq(
      { claimId: CLAIM_ID, idempotencyKey: 'body-key' },
      { 'idempotency-key': 'header-key' },
    ))
    expect(res.status).toBe(400)
    expect(mockReserve).not.toHaveBeenCalled()
    expect(provider.createReturnLabel).not.toHaveBeenCalled()
  })

  test('reserves before calling provider, attaches via command with operation metadata, and runs afterSuccess only after persist', async () => {
    const order: string[] = []
    mockReserve.mockImplementation(async () => {
      order.push('reserve')
      return {
        kind: 'reserved',
        operationId: OP_ID,
        idempotencyKey: 'op-key-1',
        leaseToken: LEASE_TOKEN,
        expectedUpdatedAt: new Date(VERSION),
        claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
        lines: [] as WarrantyClaimLine[],
      }
    })
    ;(provider.createReturnLabel as jest.Mock).mockImplementation(async (input) => {
      order.push(`provider:${input.idempotencyKey}:${input.operationId}`)
      return {
        status: 'created',
        labelUrl: 'https://labels.example.test/ok.pdf',
        trackingNumber: 'TRK-OK-1',
        carrier: 'UPS',
        externalId: 'ext-1',
      }
    })
    mockCommandExecute.mockImplementation(async (_id, args) => {
      order.push('persist')
      expect(args.input).toMatchObject({
        id: CLAIM_ID,
        operationId: OP_ID,
        operationLeaseToken: LEASE_TOKEN,
        externalLabelId: 'ext-1',
        updatedAt: VERSION,
      })
      return {
        result: {
          claimId: CLAIM_ID,
          labelUrl: 'https://labels.example.test/ok.pdf',
          trackingNumber: 'TRK-OK-1',
          carrier: 'UPS',
        },
      }
    })
    runAfterSuccess.mockImplementation(async () => {
      order.push('afterSuccess')
    })

    const res = await POST(makeReq(
      { claimId: CLAIM_ID, updatedAt: VERSION },
      { 'idempotency-key': 'op-key-1' },
    ))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      status: 'created',
      labelUrl: 'https://labels.example.test/ok.pdf',
      trackingNumber: 'TRK-OK-1',
      carrier: 'UPS',
    })
    expect(order).toEqual(['reserve', `provider:op-key-1:${OP_ID}`, 'persist', 'afterSuccess'])
  })

  test('replay returns stored label without invoking provider or commandBus', async () => {
    mockReserve.mockResolvedValue({
      kind: 'replay',
      response: {
        status: 'created',
        labelUrl: 'https://labels.example.test/replayed.pdf',
        trackingNumber: 'TRK-R-1',
        carrier: 'DHL',
      },
    })

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'replay-key' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      status: 'created',
      labelUrl: 'https://labels.example.test/replayed.pdf',
      trackingNumber: 'TRK-R-1',
      carrier: 'DHL',
    })
    expect(provider.createReturnLabel).not.toHaveBeenCalled()
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  test('recover uses lookupReturnLabel first and avoids duplicate createReturnLabel when label already exists', async () => {
    provider.lookupReturnLabel = jest.fn(async () => ({
      status: 'created' as const,
      labelUrl: 'https://labels.example.test/found.pdf',
      trackingNumber: 'TRK-FOUND-1',
      carrier: 'FedEx',
    }))
    mockReserve.mockResolvedValue({
      kind: 'recover',
      operationId: OP_ID,
      idempotencyKey: 'recover-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    mockCommandExecute.mockResolvedValue({
      result: {
        claimId: CLAIM_ID,
        labelUrl: 'https://labels.example.test/found.pdf',
        trackingNumber: 'TRK-FOUND-1',
        carrier: 'FedEx',
      },
    })

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'recover-key', updatedAt: VERSION }))
    expect(res.status).toBe(200)
    expect(provider.lookupReturnLabel).toHaveBeenCalledTimes(1)
    expect(provider.createReturnLabel).not.toHaveBeenCalled()
    expect(mockCommandExecute).toHaveBeenCalledTimes(1)
  })

  test('provider error records reconciling with redacted code and skips command execution', async () => {
    mockReserve.mockResolvedValue({
      kind: 'reserved',
      operationId: OP_ID,
      idempotencyKey: 'fail-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    ;(provider.createReturnLabel as jest.Mock).mockRejectedValue(new Error('secret bearer token leaked'))

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'fail-key' }))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body).toMatchObject({
      code: 'warranty_claims.errors.returnLabelProviderError',
      operationId: OP_ID,
    })
    expect(JSON.stringify(body)).not.toContain('secret bearer token leaked')
    expect(mockReconciling).toHaveBeenCalledWith(expect.anything(), {
      operationId: OP_ID,
      leaseToken: LEASE_TOKEN,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      errorCode: 'provider_error',
    })
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  test('persist conflict saves returned label into reconciling and never calls runAfterSuccess', async () => {
    mockReserve.mockResolvedValue({
      kind: 'reserved',
      operationId: OP_ID,
      idempotencyKey: 'drift-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    ;(provider.createReturnLabel as jest.Mock).mockResolvedValue({
      status: 'created',
      labelUrl: 'https://labels.example.test/drift.pdf',
      trackingNumber: 'TRK-DRIFT',
      carrier: 'UPS',
      externalId: 'ext-drift',
    })
    mockCommandExecute.mockRejectedValue(new CrudHttpError(409, { error: 'Conflict', code: 'optimistic_lock_conflict' }))

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'drift-key', updatedAt: VERSION }))
    expect(res.status).toBe(409)
    expect(mockReconciling).toHaveBeenCalledWith(expect.anything(), {
      operationId: OP_ID,
      leaseToken: LEASE_TOKEN,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      errorCode: 'claim_changed_during_generation',
      label: {
        labelUrl: 'https://labels.example.test/drift.pdf',
        trackingNumber: 'TRK-DRIFT',
        carrier: 'UPS',
        externalId: 'ext-drift',
      },
    })
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  test('attachOnly skips provider completely and persists stored label', async () => {
    mockReserve.mockResolvedValue({
      kind: 'attachOnly',
      operationId: OP_ID,
      idempotencyKey: 'attach-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      storedLabel: {
        labelUrl: 'https://labels.example.test/stored.pdf',
        trackingNumber: 'TRK-STORED',
        carrier: 'UPS',
      },
    })
    mockCommandExecute.mockResolvedValue({
      result: {
        claimId: CLAIM_ID,
        labelUrl: 'https://labels.example.test/stored.pdf',
        trackingNumber: 'TRK-STORED',
        carrier: 'UPS',
      },
    })

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'attach-key', updatedAt: VERSION }))
    expect(res.status).toBe(200)
    expect(provider.createReturnLabel).not.toHaveBeenCalled()
    expect(mockCommandExecute).toHaveBeenCalledTimes(1)
  })

  test('invalid provider label URL marks reconciling and returns 502 without persisting', async () => {
    mockReserve.mockResolvedValue({
      kind: 'reserved',
      operationId: OP_ID,
      idempotencyKey: 'bad-url-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    ;(provider.createReturnLabel as jest.Mock).mockResolvedValue({
      status: 'created',
      labelUrl: 'javascript:alert(1)',
      trackingNumber: 'TRK-BAD',
      carrier: 'UPS',
    })

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'bad-url-key', updatedAt: VERSION }))
    expect(res.status).toBe(502)
    expect(mockReconciling).toHaveBeenCalledWith(expect.anything(), {
      operationId: OP_ID,
      leaseToken: LEASE_TOKEN,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      errorCode: 'invalid_provider_result',
    })
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  test('notConfigured marks operation not_configured and returns notConfigured', async () => {
    mockReserve.mockResolvedValue({
      kind: 'reserved',
      operationId: OP_ID,
      idempotencyKey: 'nc-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    ;(provider.createReturnLabel as jest.Mock).mockResolvedValue({ status: 'notConfigured' })

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'nc-key', updatedAt: VERSION }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'notConfigured' })
    expect(mockNotConfigured).toHaveBeenCalledTimes(1)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  test('rejects whitespace-only Idempotency-Key header, manual+key, and header/body version mismatch with 400', async () => {
    const wsRes = await POST(makeReq({ claimId: CLAIM_ID }, { 'idempotency-key': '   ' }))
    expect(wsRes.status).toBe(400)

    const manualKeyRes = await POST(makeReq(
      { claimId: CLAIM_ID, manual: true, trackingNumber: 'TRK-1' },
      { 'idempotency-key': 'manual-key' },
    ))
    expect(manualKeyRes.status).toBe(400)

    const verMismatchRes = await POST(makeReq(
      { claimId: CLAIM_ID, updatedAt: VERSION },
      { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-07-02T00:00:00.000Z' },
    ))
    expect(verMismatchRes.status).toBe(400)

    const invalidHeaderVerRes = await POST(makeReq(
      { claimId: CLAIM_ID, updatedAt: VERSION },
      { 'x-om-ext-optimistic-lock-expected-updated-at': 'not-a-timestamp' },
    ))
    expect(invalidHeaderVerRes.status).toBe(400)
    expect(mockReserve).not.toHaveBeenCalled()
  })

  test('passes header-only optimistic lock version into reserveOrReplayReturnLabelOperation', async () => {
    mockReserve.mockResolvedValue({ kind: 'replay', response: { status: 'notConfigured' } })
    const res = await POST(makeReq(
      { claimId: CLAIM_ID },
      {
        'idempotency-key': 'hdr-ver-key',
        'x-om-ext-optimistic-lock-expected-updated-at': VERSION,
      },
    ))
    expect(res.status).toBe(200)
    expect(mockReserve).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: 'hdr-ver-key',
      expectedUpdatedAt: VERSION,
    }))
  })

  test('recover falls back to createReturnLabel when lookupReturnLabel returns notFound and marks reconciling if lookup throws', async () => {
    mockReserve.mockResolvedValue({
      kind: 'recover',
      operationId: OP_ID,
      idempotencyKey: 'recover-nf-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    provider.lookupReturnLabel = jest.fn(async () => ({ status: 'notFound' as const }))
    ;(provider.createReturnLabel as jest.Mock).mockResolvedValue({
      status: 'created',
      labelUrl: 'https://labels.example.test/recovered.pdf',
      trackingNumber: 'TRK-REC',
      carrier: 'UPS',
    })
    mockCommandExecute.mockResolvedValue({
      result: {
        claimId: CLAIM_ID,
        labelUrl: 'https://labels.example.test/recovered.pdf',
        trackingNumber: 'TRK-REC',
        carrier: 'UPS',
      },
    })

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'recover-nf-key', updatedAt: VERSION }))
    expect(res.status).toBe(200)
    expect(provider.lookupReturnLabel).toHaveBeenCalledTimes(1)
    expect(provider.createReturnLabel).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'recover-nf-key', operationId: OP_ID }),
      expect.anything(),
      expect.anything(),
    )

    jest.clearAllMocks()
    mockReserve.mockResolvedValue({
      kind: 'recover',
      operationId: OP_ID,
      idempotencyKey: 'recover-throw-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    provider.lookupReturnLabel = jest.fn(async () => {
      throw new Error('lookup timeout with secret')
    })

    const errRes = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'recover-throw-key', updatedAt: VERSION }))
    expect(errRes.status).toBe(500)
    expect(provider.createReturnLabel).not.toHaveBeenCalled()
    expect(mockReconciling).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      operationId: OP_ID,
      errorCode: 'provider_error',
    }))
  })

  test('rejects provider label URL containing embedded credentials with 502 and reconciling', async () => {
    mockReserve.mockResolvedValue({
      kind: 'reserved',
      operationId: OP_ID,
      idempotencyKey: 'cred-url-key',
      leaseToken: LEASE_TOKEN,
      expectedUpdatedAt: new Date(VERSION),
      claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
      lines: [] as WarrantyClaimLine[],
    })
    ;(provider.createReturnLabel as jest.Mock).mockResolvedValue({
      status: 'created',
      labelUrl: 'https://user:pass@labels.example.test/label.pdf',
      trackingNumber: 'TRK-CRED',
      carrier: 'UPS',
    })

    const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'cred-url-key', updatedAt: VERSION }))
    expect(res.status).toBe(502)
    expect(mockReconciling).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      operationId: OP_ID,
      errorCode: 'invalid_provider_result',
    }))
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  test('reports provider and reconciliation-write failures through telemetry without breaking error handling', async () => {
    const reported: Array<{ err: unknown; meta: unknown }> = []
    const unregister = registerTelemetryErrorReporter((err, meta) => {
      reported.push({ err, meta })
      throw new Error('telemetry sink offline')
    })

    try {
      mockReserve.mockResolvedValue({
        kind: 'reserved',
        operationId: OP_ID,
        idempotencyKey: 'telemetry-fail-key',
        leaseToken: LEASE_TOKEN,
        expectedUpdatedAt: new Date(VERSION),
        claim: { id: CLAIM_ID, status: 'approved' } as WarrantyClaim,
        lines: [] as WarrantyClaimLine[],
      })
      ;(provider.createReturnLabel as jest.Mock).mockRejectedValue(new Error('carrier outage'))
      mockReconciling.mockRejectedValue(new Error('reconcile write failed'))

      const res = await POST(makeReq({ claimId: CLAIM_ID, idempotencyKey: 'telemetry-fail-key', updatedAt: VERSION }))
      expect(res.status).toBe(500)
      expect(reported.map((entry) => entry.meta)).toEqual([
        {
          module: 'warranty_claims',
          code: 'warranty_claims.return_label.reconcile_mark_failed',
          attributes: { operationId: OP_ID },
        },
        {
          module: 'warranty_claims',
          code: 'warranty_claims.return_label.provider_failed',
          attributes: { operationId: OP_ID },
        },
      ])
    } finally {
      unregister()
    }
  })
})
