import { Readable } from 'node:stream'

const mockAuth = jest.fn()
const mockOpen = jest.fn()
const mockLog = jest.fn(async () => undefined)
const mockEmit = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: (...args: unknown[]) => mockAuth(...args) }))
jest.mock('../lib/runService', () => ({ createContainerPartStorage: () => ({ open: (...args: unknown[]) => mockOpen(...args) }) }))
jest.mock('../events', () => ({ emitDataExitEvent: (...args: unknown[]) => mockEmit(...(args as [])) }))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const USER = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'

let run: Record<string, unknown> | null
let part: Record<string, unknown> | null
let grantedFeatures: string[]

const em = {
  fork: () => em,
  getConnection: () => ({ execute: async () => [{ id: ORG_A }] }),
  findOne: jest.fn(async (entity: { name: string }) => (entity.name === 'DataExitRun' ? run : part)),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') {
        return {
          loadAcl: async () => ({ isSuperAdmin: false, features: [], organizations: [ORG_A] }),
          resolveFeatureOrganizationAccess: async (_user: string, required: readonly string[]) => ({
            unrestricted: false,
            filterOrganizationIds: (candidates: readonly { id: string }[]) => required.every((feature) => grantedFeatures.includes(feature))
              ? candidates.map(({ id }) => id)
              : [],
          }),
        }
      }
      if (name === 'actionLogService') return { log: mockLog }
      return undefined
    },
    hasRegistration: (name: string) => name === 'actionLogService',
  }),
}))

import { GET, metadata } from '../api/runs/[id]/parts/[seq]/route'

function call(seq = '1') {
  return GET(new Request(`http://x/api/data_exit/runs/${RUN_ID}/parts/${seq}`), { params: Promise.resolve({ id: RUN_ID, seq }) })
}

beforeEach(() => {
  mockAuth.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG_A })
  grantedFeatures = ['data_exit.view', 'data_exit.download', 'data_exit.export_plain']
  run = { id: RUN_ID, tenantId: TENANT, organizationId: ORG_A, status: 'completed', mode: 'plain' }
  part = { runId: RUN_ID, seq: 1, storageKey: 'data_exit/key', sizeBytes: '5', deletedAt: null }
  mockOpen.mockReset().mockResolvedValue(Readable.from([Buffer.from('hello')]))
  mockLog.mockClear()
  mockEmit.mockClear()
})

describe('GET /api/data_exit/runs/:id/parts/:seq', () => {
  it('requires data_exit.download at download time', () => {
    expect(metadata.GET.requireFeatures).toContain('data_exit.download')
  })

  it('streams the part as an attachment and audits the download', async () => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('content-disposition')).toBe(`attachment; filename="data-exit-${RUN_ID}-part-0001.zip"`)
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(await response.text()).toBe('hello')
    expect(mockOpen).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: ORG_A }, 'data_exit/key')
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: 'data_exit.part.download', resourceId: RUN_ID, actorUserId: USER, context: expect.objectContaining({ seq: 1 }) }),
    )
    expect(mockEmit).toHaveBeenCalledWith('data_exit.part.downloaded', expect.objectContaining({ runId: RUN_ID, seq: 1 }), expect.anything())
  })

  it('refuses a plain part to a caller without export_plain', async () => {
    grantedFeatures = ['data_exit.view', 'data_exit.download']
    const response = await call()
    expect(response.status).toBe(403)
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it('serves an encrypted part without export_plain', async () => {
    grantedFeatures = ['data_exit.view', 'data_exit.download']
    run = { ...run, mode: 'encrypted' }
    expect((await call()).status).toBe(200)
  })

  it('returns 404 for a run outside the caller access without touching storage', async () => {
    run = { ...run, tenantId: '99999999-9999-4999-8999-999999999999' }
    const response = await call()
    expect(response.status).toBe(404)
    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockLog).not.toHaveBeenCalled()
  })

  it('returns 410 for an expired part', async () => {
    part = { ...part, deletedAt: new Date() }
    const response = await call()
    expect(response.status).toBe(410)
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it('returns 503 when storage cannot open the part', async () => {
    mockOpen.mockRejectedValue(new Error('down'))
    const response = await call()
    expect(response.status).toBe(503)
    expect(mockLog).not.toHaveBeenCalled()
  })

  it('rejects a malformed sequence', async () => {
    expect((await call('abc')).status).toBe(404)
  })

  it('requires export_plain and audits profile for gdpr_return downloads', async () => {
    run = { ...run, mode: 'plain', checkpoint: { failedFiles: [], profile: 'gdpr_return' } }
    grantedFeatures = ['data_exit.view', 'data_exit.download']
    expect((await call()).status).toBe(403)
    expect(mockOpen).not.toHaveBeenCalled()

    grantedFeatures = ['data_exit.view', 'data_exit.download', 'data_exit.export_plain']
    expect((await call()).status).toBe(200)
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: 'data_exit.part.download',
        resourceId: RUN_ID,
        context: expect.objectContaining({ seq: 1, mode: 'plain', profile: 'gdpr_return' }),
      }),
    )
  })
})
