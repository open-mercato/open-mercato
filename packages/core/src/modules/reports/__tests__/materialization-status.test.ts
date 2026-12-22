/**
 * DELIV-03: `GET /api/reports/reports/:id/materialization` must return the
 * decrypted `last_error` (encrypted at rest), never the raw ciphertext.
 */
const findWithDecryptionMock = jest.fn()
const emFind = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))
jest.mock('../lib/access', () => ({
  resolveReportsRequestAccess: jest.fn(async () => ({
    ok: true,
    auth: {},
    container: {},
    em: { find: (...args: unknown[]) => emFind(...args) },
    access: { tenantId: 'tenant_1', organizationId: 'org_1', userId: 'user_1', userFeatures: new Set(['*']) },
  })),
}))
jest.mock('../lib/report-access', () => ({
  canRunReport: jest.fn(async () => true),
  loadScopedReport: jest.fn(async () => ({ id: '0b5e8f0e-1d1c-4f7a-9f55-0d7f2f0c8b11', datasetId: 'customers.deals', materializationJson: null, cacheTtlSeconds: null })),
}))
jest.mock('../lib/datasets-registry', () => ({ loadDataset: jest.fn(async () => undefined) }))
jest.mock('../lib/mutation', () => ({ runGuardedReportsCommand: jest.fn() }))
jest.mock('../data/entities', () => ({ ReportMaterialization: class ReportMaterialization {} }))

import { GET } from '../api/reports/[id]/materialization/route'

const CIPHERTEXT = 'aziIE+1TaeHtDf1J:KJ47ZJ34JA1ElxFEQ0bC8SYjMoA=:dkRugtd5tT8PqnvkDJ9JtQ==:v1'
const row = (lastError: string) => ({
  id: 'b1f2c3d4-0000-4000-8000-000000000001',
  paramsJson: {},
  status: 'failed',
  asOf: null,
  nextRefreshAt: new Date('2026-12-04T10:00:00Z'),
  lastError,
  rowCount: null,
  visibilityFingerprint: 'fp',
})

test('reads materialisation rows with decryption, scoped to the tenant and organization', async () => {
  findWithDecryptionMock.mockResolvedValue([row('execution_failed')])
  emFind.mockResolvedValue([row(CIPHERTEXT)])
  const res = await GET(new Request('http://localhost/api/reports/reports/x/materialization'), {
    params: { id: '0b5e8f0e-1d1c-4f7a-9f55-0d7f2f0c8b11' },
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { entries: Array<{ lastError: string | null }> }
  expect(body.entries.map((entry) => entry.lastError)).toEqual(['execution_failed'])
  expect(emFind).not.toHaveBeenCalled()
  const [, , where, , scope] = findWithDecryptionMock.mock.calls[0]
  expect(where).toMatchObject({ tenantId: 'tenant_1', organizationId: 'org_1', deletedAt: null })
  expect(scope).toEqual({ tenantId: 'tenant_1', organizationId: 'org_1' })
})
