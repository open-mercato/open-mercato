const mockAuth = jest.fn()
const mockCreateRunRecord = jest.fn()
const mockEnqueue = jest.fn(async () => undefined)
const mockEmit = jest.fn(async () => undefined)
const mockGuards: Array<Record<string, unknown>> = []
const mockRequestCancel = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: (...args: unknown[]) => mockAuth(...args) }))
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({ getAllMutationGuardInstances: () => mockGuards }))
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-registry', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/mutation-guard-registry')
  return { ...actual, bridgeLegacyGuard: () => null }
})
jest.mock('../lib/runService', () => ({ enqueueDataExitRun: (...args: unknown[]) => mockEnqueue(...(args as [])) }))
jest.mock('../lib/runHooks', () => ({ emitRunEvent: (...args: unknown[]) => mockEmit(...(args as [])) }))
jest.mock('../lib/sweepService', () => ({ runDispatchSweep: jest.fn(async () => undefined) }))
jest.mock('../lib/runStore', () => {
  const actual = jest.requireActual('../lib/runStore')
  return {
    ...actual,
    createRunRecord: (...args: unknown[]) => mockCreateRunRecord(...args),
    requestCancel: (...args: unknown[]) => mockRequestCancel(...args),
  }
})

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const USER = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'

type Acl = { isSuperAdmin: boolean; features: string[]; organizations: string[] | null }
let acl: Acl
let storedRun: Record<string, unknown> | null
let archivedOrganizationIds: string[]
let organizationFeatures: Record<string, string[]>
let parentGrant: boolean
let includeUnrelated: boolean

const em = {
  fork: () => em,
  getConnection: () => ({
    execute: async (_sql: string, params: unknown[]) => params[0] === TENANT
      ? (includeUnrelated ? [ORG_A, ORG_B, ORG_C] : [ORG_A, ORG_B]).map((id) => ({
          id, ancestorIds: id === ORG_B ? [ORG_A] : [], archived: archivedOrganizationIds.includes(id),
        }))
      : [],
  }),
  findOne: jest.fn(async () => storedRun),
  findAndCount: jest.fn(async () => [[], 0]),
  find: jest.fn(async () => []),
}

const rbacService = {
  loadAcl: async () => acl,
  getGrantedFeatures: async () => acl.features,
  userHasAllFeatures: async (_user: string, required: string[]) =>
    acl.isSuperAdmin || required.every((feature) => acl.features.includes(feature) || acl.features.includes('data_exit.*')),
  resolveFeatureOrganizationAccess: async (_user: string, required: readonly string[]) => ({
    unrestricted: acl.isSuperAdmin || (acl.organizations === null && required.every((feature) => acl.features.includes(feature))),
    filterOrganizationIds: (candidates: readonly { id: string; ancestorIds: string[] }[]) => candidates.filter(({ id, ancestorIds }) => {
      const allowed = acl.organizations
      if (!acl.isSuperAdmin && allowed !== null && !allowed.includes(id)
        && !(parentGrant && ancestorIds.some((ancestorId) => allowed.includes(ancestorId)))) return false
      const features = organizationFeatures[id] ?? acl.features
      return acl.isSuperAdmin || required.every((feature) => features.includes(feature) || features.includes('data_exit.*'))
    }).map(({ id }) => id),
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? rbacService : undefined),
    hasRegistration: () => true,
  }),
}))

import { POST as createRun, GET as listRuns } from '../api/runs/route'
import { POST as estimateRun } from '../api/estimate/route'
import { GET as getRun } from '../api/runs/[id]/route'
import { POST as cancelRun } from '../api/runs/[id]/cancel/route'
import { POST as resumeRun } from '../api/runs/[id]/resume/route'

function postRequest(url: string, body: unknown) {
  return new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

function makeRun(overrides: Record<string, unknown> = {}) {
  const now = new Date()
  return {
    id: RUN_ID,
    tenantId: TENANT,
    organizationId: ORG_A,
    kind: 'scope',
    mode: 'encrypted',
    includeFiles: true,
    partSizeBytes: String(1024 * 1024 * 1024),
    status: 'queued',
    resumable: false,
    cancelRequested: false,
    attempt: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

beforeEach(() => {
  mockAuth.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG_A })
  acl = { isSuperAdmin: false, features: ['data_exit.view', 'data_exit.export_organization'], organizations: [ORG_A] }
  storedRun = null
  archivedOrganizationIds = []
  organizationFeatures = {}
  parentGrant = false
  includeUnrelated = false
  mockGuards.length = 0
  mockCreateRunRecord.mockReset()
  mockEnqueue.mockClear()
  mockEmit.mockClear()
  mockRequestCancel.mockReset()
})

describe('POST /api/data_exit/runs', () => {
  it('queues an organization run, enqueues it and emits queued', async () => {
    mockCreateRunRecord.mockResolvedValue(makeRun())
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A }))
    expect(response.status).toBe(202)
    await expect(response.json()).resolves.toEqual({ runId: RUN_ID, status: 'queued', progressJobId: null })
    expect(mockCreateRunRecord).toHaveBeenCalledWith(
      em,
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG_A, mode: 'encrypted', requestedByUserId: USER }),
    )
    expect(mockEnqueue).toHaveBeenCalledWith(RUN_ID)
    expect(mockEmit).toHaveBeenCalledWith('data_exit.run.queued', expect.objectContaining({ runId: RUN_ID }))
  })

  it('does not enqueue a scheduled run', async () => {
    mockCreateRunRecord.mockResolvedValue(makeRun({ status: 'scheduled' }))
    const response = await createRun(
      postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A, scheduledFor: new Date(Date.now() + 86_400_000).toISOString() }),
    )
    expect(response.status).toBe(202)
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('requires export_plain for plain mode', async () => {
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A, mode: 'plain' }))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'plain_forbidden' }))
    expect(mockCreateRunRecord).not.toHaveBeenCalled()
  })

  it('checks export_plain when a mutation guard changes the mode', async () => {
    mockGuards.push({
      id: 'test.mode',
      targetEntity: 'data_exit.*',
      operations: ['create'],
      validate: async () => ({ ok: true, modifiedPayload: { mode: 'plain' } }),
    })
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A }))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'plain_forbidden' }))
    expect(mockCreateRunRecord).not.toHaveBeenCalled()
  })

  it('checks tenant export permission across every organization', async () => {
    acl = { isSuperAdmin: false, features: ['data_exit.*'], organizations: [ORG_A, ORG_B] }
    organizationFeatures[ORG_B] = ['data_exit.view']
    const response = await createRun(postRequest('http://x/api/data_exit/runs', {}))
    expect(response.status).toBe(403)
    expect(mockCreateRunRecord).not.toHaveBeenCalled()
  })

  it('refuses a tenant run to a caller without access to every organization', async () => {
    acl = { isSuperAdmin: false, features: ['data_exit.*'], organizations: [ORG_A] }
    const response = await createRun(postRequest('http://x/api/data_exit/runs', {}))
    expect(response.status).toBe(403)
  })

  it('honors inherited grants with the caller still authenticated in the parent', async () => {
    acl = { isSuperAdmin: false, features: ['data_exit.*'], organizations: [ORG_A] }
    parentGrant = true
    mockCreateRunRecord.mockResolvedValue(makeRun({ organizationId: ORG_B }))
    expect((await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_B }))).status).toBe(202)
    expect((await createRun(postRequest('http://x/api/data_exit/runs', {}))).status).toBe(202)

    includeUnrelated = true
    expect((await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_C }))).status).toBe(403)
    expect((await createRun(postRequest('http://x/api/data_exit/runs', {}))).status).toBe(403)
    acl.organizations = []
    expect((await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_B }))).status).toBe(403)
  })

  it('refuses an organization outside the caller access', async () => {
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_B }))
    expect(response.status).toBe(403)
  })

  it('returns 404 for an organization of another tenant', async () => {
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: '66666666-6666-4666-8666-666666666666' }))
    expect(response.status).toBe(404)
  })

  it('pins non-superadmins to their own tenant', async () => {
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { tenantId: OTHER_TENANT, organizationId: ORG_A }))
    expect(response.status).toBe(403)
  })

  it('returns 404 when a superadmin targets a tenant that does not exist', async () => {
    acl = { isSuperAdmin: true, features: [], organizations: null }
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { tenantId: '99999999-9999-4999-8999-999999999999' }))
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'tenant_not_found' }))
  })

  it('maps an active run for the scope to 409 run_limit', async () => {
    const { DataExitError } = jest.requireActual('../lib/tableJsonExporter')
    mockCreateRunRecord.mockRejectedValue(new DataExitError('run_limit'))
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A }))
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'run_limit' }))
  })

  it('resolves RBAC grants for a feature-gated guard without features on the auth context', async () => {
    mockGuards.push({
      id: 'test.block',
      features: ['data_exit.export_organization'],
      targetEntity: 'data_exit.*',
      operations: ['create'],
      validate: async () => ({ ok: false, status: 423, message: 'locked' }),
    })
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A }))
    expect(response.status).toBe(423)
    expect(mockCreateRunRecord).not.toHaveBeenCalled()
  })

  it('rejects a part size below the minimum', async () => {
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A, partSizeBytes: 1024 }))
    expect(response.status).toBe(400)
  })

  it('requires export_plain for gdpr_return profile on estimate and create, and defaults mode to plain', async () => {
    const deniedEstimate = await estimateRun(postRequest('http://x/api/data_exit/estimate', { organizationId: ORG_A, profile: 'gdpr_return' }))
    expect(deniedEstimate.status).toBe(403)
    await expect(deniedEstimate.json()).resolves.toEqual(expect.objectContaining({ code: 'plain_forbidden' }))

    const deniedCreate = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A, profile: 'gdpr_return' }))
    expect(deniedCreate.status).toBe(403)
    await expect(deniedCreate.json()).resolves.toEqual(expect.objectContaining({ code: 'plain_forbidden' }))
    expect(mockCreateRunRecord).not.toHaveBeenCalled()

    const invalidEncrypted = await createRun(
      postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A, profile: 'gdpr_return', mode: 'encrypted' }),
    )
    expect(invalidEncrypted.status).toBe(400)

    acl = { isSuperAdmin: false, features: ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_plain'], organizations: [ORG_A] }
    mockCreateRunRecord.mockResolvedValue(makeRun({ mode: 'plain', checkpoint: { failedFiles: [], profile: 'gdpr_return' } }))
    const missingPasswordCreate = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A, profile: 'gdpr_return' }))
    expect(missingPasswordCreate.status).toBe(400)

    const allowedCreate = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A, profile: 'gdpr_return', archivePassword: 'StrongPassword123!' }))
    expect(allowedCreate.status).toBe(202)
    expect(mockCreateRunRecord).toHaveBeenCalledWith(
      em,
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG_A, profile: 'gdpr_return', mode: 'plain' }),
    )
  })

  it('checks export_plain when a mutation guard changes the profile to gdpr_return', async () => {
    mockGuards.push({
      id: 'test.profile',
      targetEntity: 'data_exit.*',
      operations: ['create'],
      validate: async () => ({ ok: true, modifiedPayload: { profile: 'gdpr_return', mode: 'plain' } }),
    })
    const response = await createRun(postRequest('http://x/api/data_exit/runs', { organizationId: ORG_A }))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'plain_forbidden' }))
    expect(mockCreateRunRecord).not.toHaveBeenCalled()
  })
})

describe('run record access', () => {
  it('returns 404 for a run of another tenant', async () => {
    storedRun = makeRun({ tenantId: OTHER_TENANT })
    const response = await getRun(new Request(`http://x/api/data_exit/runs/${RUN_ID}`), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(404)
  })

  it('returns 404 for a run of an organization outside the caller access', async () => {
    storedRun = makeRun({ organizationId: ORG_B })
    const response = await getRun(new Request(`http://x/api/data_exit/runs/${RUN_ID}`), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(404)
  })

  it('returns the run without storage keys', async () => {
    storedRun = makeRun()
    em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { seq: 1, storageKey: 'secret/key', sizeBytes: '10', sha256: 'abc', entries: 2, oversize: false, sealedAt: new Date(), deletedAt: null },
    ] as never)
    const response = await getRun(new Request(`http://x/api/data_exit/runs/${RUN_ID}`), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.run.id).toBe(RUN_ID)
    expect(body.parts).toEqual([expect.objectContaining({ seq: 1, sizeBytes: 10, available: true })])
    expect(JSON.stringify(body)).not.toContain('secret/key')
  })

  it('hides tenant-scope runs from callers restricted to some organizations', async () => {
    const response = await listRuns(new Request('http://x/api/data_exit/runs'))
    expect(response.status).toBe(200)
    expect(em.findAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT, organizationId: { $in: [ORG_A] } }),
      expect.anything(),
    )
  })

  it('counts archived organizations when checking access to a tenant-scope run', async () => {
    archivedOrganizationIds = [ORG_B]
    storedRun = makeRun({ organizationId: null })
    const response = await getRun(new Request(`http://x/api/data_exit/runs/${RUN_ID}`), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(404)
  })
})

describe('POST /api/data_exit/runs/:id/cancel', () => {
  it('requires the scope feature of the run', async () => {
    acl = { isSuperAdmin: false, features: ['data_exit.view'], organizations: [ORG_A] }
    storedRun = makeRun()
    const response = await cancelRun(postRequest(`http://x/api/data_exit/runs/${RUN_ID}/cancel`, {}), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(403)
  })

  it('emits cancelled when a queued run is cancelled at once', async () => {
    storedRun = makeRun()
    mockRequestCancel.mockResolvedValue({ ok: true, run: makeRun({ status: 'cancelled', cancelRequested: true }), enqueue: false })
    const response = await cancelRun(postRequest(`http://x/api/data_exit/runs/${RUN_ID}/cancel`, {}), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ id: RUN_ID, status: 'cancelled', cancelRequested: true })
    expect(mockEmit).toHaveBeenCalledWith('data_exit.run.cancelled', expect.objectContaining({ runId: RUN_ID }))
  })

  it('returns 409 for a finished run', async () => {
    storedRun = makeRun({ status: 'completed' })
    mockRequestCancel.mockResolvedValue({ ok: false, code: 'not_cancellable' })
    const response = await cancelRun(postRequest(`http://x/api/data_exit/runs/${RUN_ID}/cancel`, {}), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(409)
  })
})

describe('POST /api/data_exit/runs/:id/resume', () => {
  it('refuses to resume a plain run without export_plain', async () => {
    storedRun = makeRun({ status: 'failed', resumable: true, mode: 'plain' })
    const response = await resumeRun(postRequest(`http://x/api/data_exit/runs/${RUN_ID}/resume`, {}), { params: Promise.resolve({ id: RUN_ID }) })
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'plain_forbidden' }))
  })
})
